import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite';
import { closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, readdirSync, renameSync, rmSync, statSync, utimesSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { validateRemoteDir } from './nas-backup.mjs';
import { randomBytes } from 'node:crypto';
import { Worker } from 'node:worker_threads';

const fail = (status, message) => Object.assign(new Error(message), { status });
const backupName = /^portal-[A-Za-z0-9-]+\.sqlite$/;
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
// 백업 보관 규칙(한국 날짜 기준): 오늘·어제·그제 3일치만 보관하고, 하루에는 최근 3건까지만 남긴다(최대 9건).
// 가장 최근 백업 1건은 기간이 지나도 지우지 않는다(PC를 며칠 끈 뒤 켰을 때 새 백업이 생기기 전까지 백업이 하나도 없게 되지 않도록).
export const BACKUP_KEEP_DAYS = 3, BACKUP_KEEP_PER_DAY = 3;
const koreaDay = time => new Date(time + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
const coreTables = ['users', 'items', 'installations', 'folders', 'manuals', 'work_logs'];
const legacyTables = ['users', 'sessions', 'login_attempts', 'items', 'files', 'history', 'notifications', 'installations', 'folders', 'manuals'];
const preservedTables = ['users', 'items', 'files', 'history', 'installations', 'folders', 'manuals'];
const legacyColumns = {
  users: ['id', 'name', 'email', 'password', 'role', 'active', 'created_at'],
  items: ['id', 'asset_code', 'created_by', 'updated_by'],
  installations: ['id', 'customer', 'created_by', 'updated_by'],
  folders: ['id', 'parent_id', 'name'],
  manuals: ['id', 'folder_id', 'name', 'size', 'bytes', 'uploaded_by']
};

const SIDECARS = ['-wal', '-shm', '-journal'];
const removeSidecars = path => { for (const suffix of SIDECARS) rmSync(path + suffix, { force: true }); };
// 수 GB 백업 파일을 바로 지우면(rmSync) 그동안 서버 전체가 1초 가까이 멈춘다. 이름을 바꿔 목록에서 즉시 빼고
// 실제 삭제는 백그라운드에서 한다. 서버가 그 사이 꺼져 남은 파일은 다음 시작 때 cleanBackupFiles가 지운다.
const deletingName = /^portal-[A-Za-z0-9-]+\.sqlite\.deleting-[a-f0-9]+$/;
// NAS에서 다운로드·복구용으로 잠시 받아 둔 파일(.from-nas-*). 서버가 도중에 꺼져 남으면 다음 시작 때 지운다.
const nasCopyName = /^portal-[A-Za-z0-9-]+\.sqlite\.from-nas-[a-f0-9]+(\.partial)?$/;
function removeInBackground(path) {
  const doomed = `${path}.deleting-${randomBytes(4).toString('hex')}`;
  renameSync(path, doomed);
  rm(doomed, { force: true }).catch(error => console.warn(`Backup file removal failed: ${doomed}`, error));
}

// 백업 파일을 단일 파일(DELETE 저널 방식)로 바꾼다. 이렇게 하면 백업을 읽기 전용으로 열거나 검사해도
// 옆에 -wal/-shm 보조 파일이 생기지 않고, 파일 하나만 복사해도 완전한 백업이 된다.
function makeStandalone(path) {
  const { atime, mtime } = statSync(path);
  const db = new DatabaseSync(path);
  try { db.exec('PRAGMA journal_mode=DELETE'); } finally { db.close(); }
  removeSidecars(path);
  // 이름에 날짜가 없는 예전 백업은 수정 시각으로 생성 시점을 판단하므로 원래 시각을 유지한다.
  utimesSync(path, atime, mtime);
}

// 예전 방식 백업 옆에 남은 보조 파일(-wal/-shm, .partial-wal/-shm)을 정리한다.
// 내용이 남은 -wal 파일이 붙은 백업은 건드리지 않는다.
// 백업 도중 포털이 다시 시작되면(절전·재시작) 만들던 .partial 파일이 남는다(2026-10-27에 0.7GB가 남아 있었음).
// 마지막으로 쓴 지 STALE_PARTIAL_MS가 지난 .partial과 그 보조 파일은 끝나지 못한 백업이므로 지운다.
export const STALE_PARTIAL_MS = 6 * 60 * 60 * 1000; // 12GB 백업도 35분 안팎이므로 6시간이면 충분히 끝난 뒤다.
export function removeStalePartials(backupDir, now = Date.now()) {
  if (!existsSync(backupDir)) return 0;
  let removed = 0;
  for (const name of readdirSync(backupDir)) {
    if (!/^portal-[A-Za-z0-9-]+\.sqlite\.partial$/.test(name)) continue;
    const path = join(backupDir, name);
    try {
      if (now - statSync(path).mtimeMs < STALE_PARTIAL_MS) continue;
      rmSync(path, { force: true }); removed++;
      for (const suffix of SIDECARS) if (existsSync(path + suffix)) { rmSync(path + suffix, { force: true }); removed++; }
    } catch (error) { console.warn(`Stale partial backup cleanup failed: ${name}`, error); }
  }
  return removed;
}

export function cleanBackupFiles(backupDir, now = Date.now()) {
  if (!existsSync(backupDir)) return { removed: 0, converted: 0 };
  let removed = removeStalePartials(backupDir, now), converted = 0;
  const names = new Set(readdirSync(backupDir));
  const mains = new Set();
  for (const name of names) {
    if (deletingName.test(name) || nasCopyName.test(name)) { rm(join(backupDir, name), { force: true }).catch(error => console.warn(`Backup file removal failed: ${name}`, error)); removed++; continue; }
    const match = /^(portal-[A-Za-z0-9-]+\.sqlite(?:\.partial)?)(-wal|-shm|-journal)$/.exec(name);
    if (!match) continue;
    const main = match[1];
    if (!names.has(main) || main.endsWith('.partial')) {
      // 원본이 없거나(삭제·이름 변경됨) 중간 파일의 보조 파일이면 필요 없다. 진행 중인 백업의 .partial은 남겨 둔다.
      if (main.endsWith('.partial') && names.has(main)) continue;
      try { rmSync(join(backupDir, name), { force: true }); removed++; } catch (error) { console.warn(`Backup sidecar cleanup failed: ${name}`, error); }
    } else mains.add(main);
  }
  // 보조 파일이 없어도 WAL 방식으로 저장된 예전 백업(헤더 18번째 바이트가 2)은 단일 파일로 바꾼다.
  for (const name of names) {
    if (!backupName.test(name) || mains.has(name)) continue;
    try {
      const fd = openSync(join(backupDir, name), 'r'), header = Buffer.alloc(20);
      try { readSync(fd, header, 0, 20, 0); } finally { closeSync(fd); }
      if (header.toString('latin1', 0, 15) === 'SQLite format 3' && header[18] === 2) mains.add(name);
    } catch { /* 읽을 수 없는 파일은 건너뛴다. */ }
  }
  for (const main of mains) {
    const path = join(backupDir, main);
    try {
      if (existsSync(path + '-wal') && statSync(path + '-wal').size > 0) { console.warn(`Backup has pending WAL data; left unchanged: ${main}`); continue; }
      const before = SIDECARS.filter(suffix => existsSync(path + suffix)).length;
      makeStandalone(path);
      converted++; removed += before;
    } catch (error) { console.warn(`Backup conversion failed: ${main}`, error); }
  }
  return { removed, converted };
}

export function backupPath(backupDir, name) {
  if (typeof name !== 'string' || !backupName.test(name)) throw fail(400, '백업 파일 이름을 확인해 주세요.');
  const path = join(resolve(backupDir), name);
  if (!existsSync(path) || !lstatSync(path).isFile()) throw fail(404, '백업 파일을 찾을 수 없습니다.');
  return path;
}

function backupCreatedAt(name, info) {
  // portal-날짜, portal-pre-restore-날짜, portal-pre-login-fix-날짜처럼 이름에 기록된 UTC 생성 시각을 쓴다.
  const match = /^portal-(?:[a-z]+(?:-[a-z]+)*-)?(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z(?:-[a-f0-9]{6})?\.sqlite$/.exec(name);
  if (!match) return info.mtimeMs;
  const parsed = Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`);
  return Number.isFinite(parsed) ? parsed : info.mtimeMs;
}

// 보관 규칙에 따라 지울 백업 이름(entries: {name, time}). 이 PC·NAS 백업을 함께 넘기면 둘을 합쳐 규칙을 적용한다.
export function expiredBackupNames(entries, now = Date.now(), protectedNames = new Set()) {
  const sorted = [...entries].sort((left, right) => right.time - left.time || right.name.localeCompare(left.name));
  const oldestDay = koreaDay(now - (BACKUP_KEEP_DAYS - 1) * 24 * 60 * 60 * 1000);
  const perDay = new Map(), expired = [];
  sorted.forEach((entry, index) => {
    const day = koreaDay(entry.time), count = (perDay.get(day) ?? 0) + 1;
    perDay.set(day, count);
    // 다운로드·복구 중인 파일은 지우지 않는다(그날 건수에는 포함).
    if (protectedNames.has(entry.name) || index === 0) return;
    if (day >= oldestDay && count <= BACKUP_KEEP_PER_DAY) return;
    expired.push(entry.name);
  });
  return expired;
}

export function pruneExpiredBackups(backupDir, now = Date.now(), protectedNames = new Set()) {
  mkdirSync(backupDir, { recursive: true });
  const removed = [], entries = [];
  for (const name of readdirSync(backupDir)) {
    if (!backupName.test(name)) continue;
    const path = join(backupDir, name), info = lstatSync(path);
    if (info.isFile()) entries.push({ name, path, time: backupCreatedAt(name, info) });
  }
  const expired = new Set(expiredBackupNames(entries, now, protectedNames));
  entries.forEach(entry => {
    if (!expired.has(entry.name)) return;
    try {
      removeInBackground(entry.path);
      removed.push(entry.name);
      removeSidecars(entry.path); removeSidecars(entry.path + '.partial');
    } catch (error) { console.warn(`Expired backup cleanup failed: ${entry.name}`, error); }
  });
  return removed;
}
export const backupTimeFromName = name => backupCreatedAt(name, { mtimeMs: 0 });

// 가장 최근 일반 백업의 생성 시각(복구 직전 백업 제외). 없으면 null.
export function latestBackupTime(backupDir) {
  if (!existsSync(backupDir)) return null;
  let latest = null;
  for (const name of readdirSync(backupDir)) {
    if (!/^portal-\d{4}-.+\.sqlite$/.test(name)) continue;
    let time; try { time = backupCreatedAt(name, statSync(join(backupDir, name))); } catch { continue; }
    if (Number.isFinite(time) && (latest === null || time > latest)) latest = time;
  }
  return latest;
}
export function listBackups(backupDir) {
  mkdirSync(backupDir, { recursive: true });
  return readdirSync(backupDir)
    .filter(name => backupName.test(name))
    .flatMap(name => {
      const path = join(backupDir, name), info = lstatSync(path);
      return info.isFile() ? [{ name, size: info.size, created_at: new Date(backupCreatedAt(name, info)).toISOString() }] : [];
    })
    .sort((left, right) => right.created_at.localeCompare(left.created_at) || right.name.localeCompare(left.name));
}

function inspectBackup(path, allowLegacy = false) {
  let db;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw fail(400, '백업 파일의 무결성 검사에 실패했습니다.');
    if (db.prepare('PRAGMA foreign_key_check').all().length) throw fail(400, '백업 파일의 연결 정보가 올바르지 않습니다.');
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
    const current = coreTables.every(name => tables.has(name)) && legacyTables.every(name => tables.has(name)) && tables.has('customers');
    const legacy = allowLegacy && !tables.has('work_logs') && !tables.has('customers') && legacyTables.every(name => tables.has(name))
      && Object.entries(legacyColumns).every(([table, columns]) => {
        const available = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));
        return columns.every(column => available.has(column));
      });
    if (!current && !legacy) throw fail(400, '지원되지 않는 백업 형식입니다. 핵심 테이블 또는 열을 확인해 주세요.');
    if (!db.prepare('SELECT id FROM users LIMIT 1').get()) throw fail(400, '관리자 계정이 없는 백업은 복구할 수 없습니다.');
    return { legacy: !current, counts: Object.fromEntries(preservedTables.map(table => [table, db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n])) };
  } catch (error) {
    if (error.status) throw error;
    throw fail(400, '백업 파일을 열 수 없습니다.');
  } finally { db?.close(); }
}

export function verifyBackup(path) { return inspectBackup(path); }

export function verifyRestoreCandidate(path) { return inspectBackup(path, true); }

// Migrate a disposable copy. The selected backup is never opened for writing.
export function prepareRestoreSource(sourcePath, dataDir, migrate) {
  const source = verifyRestoreCandidate(sourcePath);
  if (!source.legacy) return { path: sourcePath, cleanup() {} };
  const stagingDir = mkdtempSync(join(dataDir, 'portal-restore-check-'));
  const stagedPath = join(stagingDir, 'portal.sqlite');
  try {
    copyFileSync(sourcePath, stagedPath);
    migrate(stagingDir);
    const migrated = verifyBackup(stagedPath);
    for (const table of preservedTables) {
      if (migrated.counts[table] !== source.counts[table]) throw fail(400, `이전 백업의 ${table} 데이터가 보존되지 않아 복구를 중단했습니다.`);
    }
    return { path: stagedPath, cleanup: () => rmSync(stagingDir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(stagingDir, { recursive: true, force: true });
    throw error;
  }
}

function verifyBackupInWorker(path) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./backup-verify-worker.mjs', import.meta.url), { workerData: { path } });
    worker.once('message', message => message.ok ? resolve() : reject(Object.assign(new Error(message.message), { status: message.status })));
    worker.once('error', reject);
    worker.once('exit', code => { if (code !== 0) reject(new Error(`Backup verification worker exited with code ${code}`)); });
  });
}

export async function createBackup(db, backupDir, prefix = 'portal') {
  mkdirSync(backupDir, { recursive: true });
  const name = `${prefix}-${stamp()}-${randomBytes(3).toString('hex')}.sqlite`;
  const path = join(backupDir, name), partial = path + '.partial';
  try {
    // 백업은 별도의 읽기 전용 연결에서 한 번에(rate 최대값) 복사한다. 운영 연결로 조금씩 복사하면 복사 단계마다
    // 그 연결이 잠겨 다른 요청이 최대 1초 가까이 기다렸다. 별도 연결은 WAL 덕분에 쓰기와 동시에 진행된다.
    const source = new DatabaseSync(db.prepare('PRAGMA database_list').get().file, { readOnly: true });
    try { await sqliteBackup(source, partial, { rate: 2147483647 }); } finally { source.close(); }
    makeStandalone(partial);
    await verifyBackupInWorker(partial);
    removeSidecars(partial);
    renameSync(partial, path);
    return { name, size: statSync(path).size, created_at: statSync(path).mtime.toISOString() };
  } catch (error) {
    rmSync(partial, { force: true });
    removeSidecars(partial);
    throw error;
  }
}

export function recoverInterruptedRestore(dataDir) {
  const live = join(dataDir, 'portal.sqlite');
  if (!existsSync(dataDir)) return;
  // 복구 검사용 임시 파일의 보조 파일(-wal/-shm)이 원본 없이 남아 있으면 지운다.
  const names = new Set(readdirSync(dataDir));
  for (const name of names) {
    const match = /^(portal\.sqlite\.restore-[a-f0-9]+)(-wal|-shm|-journal)$/.exec(name);
    if (match && !names.has(match[1])) rmSync(join(dataDir, name), { force: true });
  }
  if (existsSync(live)) return;
  const previous = readdirSync(dataDir).filter(name => /^portal\.sqlite\.previous-[a-f0-9]+$/.test(name)).sort().at(-1);
  if (previous) renameSync(join(dataDir, previous), live);
}

// The caller must stop HTTP traffic and close the live SQLite connection first.
export function restoreDatabaseFile(dataDir, sourcePath) {
  verifyBackup(sourcePath);
  const live = join(dataDir, 'portal.sqlite');
  const suffix = randomBytes(6).toString('hex');
  const staged = join(dataDir, `portal.sqlite.restore-${suffix}`);
  const previous = join(dataDir, `portal.sqlite.previous-${suffix}`);
  copyFileSync(sourcePath, staged);
  try {
    verifyBackup(staged);
    for (const extension of ['-wal', '-shm']) rmSync(live + extension, { force: true });
    renameSync(live, previous);
    try { renameSync(staged, live); }
    catch (error) { renameSync(previous, live); throw error; }
    return previous;
  } finally { rmSync(staged, { force: true }); removeSidecars(staged); }
}

// remote: NAS 백업 저장소(nas-backup.mjs). 저장 위치가 설정되어 있으면 백업은 이 PC에 만든 뒤 NAS로 옮기고(sync),
// 목록·다운로드·복구·보관 규칙은 NAS와 이 PC(아직 옮기지 못한 백업)를 합쳐서 다룬다.
export const NAS_SYNC_EVERY_MS = 10 * 60_000;
export function registerBackups(app, { db, backupDir, requireRole, maintenance, onRestore, remote }) {
  const admin = requireRole(['admin']);
  let busy = false, syncing = null, lastSync = 0, uploading = null, cache = null;
  const downloading = new Set();
  const prune = () => { if (!busy && !maintenance.restoring) { pruneExpiredBackups(backupDir, Date.now(), downloading); removeStalePartials(backupDir); } };
  const nasOn = () => Boolean(remote?.target());
  // NAS 목록(1분 캐시). 받으면 가장 최근 백업 시각을 저장해 두어, NAS에 닿지 않을 때도 자동 백업 주기를 지킨다.
  async function remoteRows(force = false) {
    if (!nasOn()) return null;
    if (!force && cache && Date.now() - cache.at < 60_000) return cache.rows;
    const rows = (await remote.list()).map(row => ({ ...row, created_at: new Date(backupTimeFromName(row.name)).toISOString(), location: 'nas' }));
    cache = { at: Date.now(), rows };
    const latest = rows.filter(row => /^portal-\d{4}-/.test(row.name)).map(row => Date.parse(row.created_at)).reduce((max, time) => Math.max(max, time), 0);
    if (latest && latest > (Date.parse(remote.state().latest_at ?? 0) || 0)) remote.update({ latest_at: new Date(latest).toISOString() });
    return rows;
  }
  async function allBackups() {
    const local = listBackups(backupDir).map(row => ({ ...row, location: 'local' }));
    let rows = null, error = '';
    try { rows = await remoteRows(); } catch (err) { error = err.message; }
    const names = new Set((rows ?? []).map(row => row.name));
    const merged = [...(rows ?? []), ...local.filter(row => !names.has(row.name))]
      .sort((left, right) => right.created_at.localeCompare(left.created_at) || right.name.localeCompare(left.name));
    return { backups: merged, error };
  }
  function storage(error = '') {
    const t = remote?.target(), st = remote?.state() ?? {};
    return { nas: Boolean(t), dir: st.dir ?? '', host: t?.host ?? '', uploading, error: error || st.last_error || '', error_at: st.last_error ? st.last_error_at ?? null : null,
      last_upload_at: st.last_upload_at ?? null, last_upload_name: st.last_upload_name ?? '' };
  }

  // 이 PC에 있는 백업을 NAS로 옮긴다(최신부터). NAS에 같은 이름·크기가 이미 있으면 이 PC 파일만 지운다.
  // 끝나면 두 곳을 합쳐 보관 규칙을 적용해 NAS의 오래된 백업을 지운다. 실패하면 이 PC 파일은 그대로 두고 다음에 다시 한다.
  async function sync() {
    if (!nasOn() || busy || maintenance.restoring) return;
    try {
      let rows = await remoteRows(true);
      for (const row of listBackups(backupDir)) {
        if (downloading.has(row.name) || maintenance.restoring) continue;
        const path = join(backupDir, row.name), same = rows.find(item => item.name === row.name);
        if (!same || same.size !== row.size) {
          uploading = row.name; downloading.add(row.name);
          try { await remote.upload(path, row.name, row.size); }
          finally { uploading = null; downloading.delete(row.name); }
          remote.update({ last_upload_at: new Date().toISOString(), last_upload_name: row.name, last_error: '', last_error_at: null });
          console.log('Backup moved to NAS:', row.name);
        }
        try { removeInBackground(path); } catch (error) { console.warn(`Local backup removal failed: ${row.name}`, error); }
      }
      rows = await remoteRows(true);
      const local = listBackups(backupDir);
      const expired = new Set(expiredBackupNames([...rows, ...local].map(row => ({ name: row.name, time: Date.parse(row.created_at) })), Date.now(), downloading));
      const doomed = rows.filter(row => expired.has(row.name)).map(row => row.name);
      if (doomed.length) { await remote.remove(doomed); cache = null; console.log('Expired NAS backups removed:', doomed.join(', ')); }
      if (remote.state().last_error) remote.update({ last_error: '', last_error_at: null });
    } catch (error) {
      cache = null; // 닿지 않는 동안 목록에 예전 NAS 목록을 보여 주지 않는다.
      remote.update({ last_error: String(error.message).slice(0, 300), last_error_at: new Date().toISOString() });
      console.warn('NAS backup sync failed:', error.message);
    }
  }
  const syncNow = (force = false) => {
    if (syncing || (!force && Date.now() - lastSync < NAS_SYNC_EVERY_MS)) return syncing ?? Promise.resolve();
    lastSync = Date.now();
    syncing = sync().finally(() => { syncing = null; });
    return syncing;
  };
  // NAS에 있는 백업을 이 PC의 임시 파일로 받는다(이름 뒤 .from-nas-*: 목록·보관 규칙에 잡히지 않음).
  async function localCopy(name) {
    if (typeof name !== 'string' || !backupName.test(name)) throw fail(400, '백업 파일 이름을 확인해 주세요.');
    const local = join(resolve(backupDir), name);
    if (existsSync(local)) return { path: backupPath(backupDir, name), cleanup() {} };
    if (!nasOn()) throw fail(404, '백업 파일을 찾을 수 없습니다.');
    mkdirSync(backupDir, { recursive: true });
    const temp = `${local}.from-nas-${randomBytes(4).toString('hex')}`;
    await remote.download(name, temp);
    return { path: temp, cleanup: () => rm(temp, { force: true }).catch(error => console.warn(`Temporary backup removal failed: ${temp}`, error)) };
  }

  app.get('/api/backups', admin, async (_req, res) => { prune(); const { backups, error } = await allBackups(); res.json({ backups, storage: storage(error) }); });
  app.post('/api/backups', admin, async (_req, res) => {
    if (busy) throw fail(409, '백업 작업이 진행 중입니다.');
    busy = true;
    let backup;
    try { backup = await createBackup(db, backupDir); }
    finally { busy = false; prune(); }
    res.status(201).json({ backup, nas: nasOn() });
    if (nasOn()) syncNow(true);
  });
  app.get('/api/backups/:name/download', admin, async (req, res) => {
    prune();
    downloading.add(req.params.name);
    let copy;
    try { copy = await localCopy(req.params.name); }
    catch (error) { downloading.delete(req.params.name); throw error; }
    res.once('close', () => { downloading.delete(req.params.name); copy.cleanup(); });
    res.download(copy.path, req.params.name);
  });
  app.post('/api/backups/:name/restore', admin, async (req, res) => {
    if (!onRestore) throw fail(501, '이 실행 방식에서는 화면 복구를 사용할 수 없습니다.');
    if (busy || maintenance.restoring || uploading === req.params.name) throw fail(409, '백업 또는 복구 작업이 진행 중입니다.');
    if (req.body?.confirm !== req.params.name) throw fail(400, '선택한 백업 파일을 다시 확인해 주세요.');
    prune();
    downloading.add(req.params.name);
    let copy;
    try { copy = await localCopy(req.params.name); verifyRestoreCandidate(copy.path); }
    catch (error) { downloading.delete(req.params.name); copy?.cleanup(); throw error; }
    const restoreId = randomBytes(12).toString('hex');
    maintenance.restoring = true;
    const release = () => { downloading.delete(req.params.name); copy.cleanup(); };
    res.once('close', () => { if (!res.writableFinished) { maintenance.restoring = false; release(); } });
    res.once('finish', () => setImmediate(() => Promise.resolve(onRestore({ path: copy.path, restoreId })).catch(error => console.error('Restore failed', error)).finally(release)));
    res.json({ ok: true, restore_id: restoreId });
  });
  // 백업 저장 위치(NAS 폴더). 저장 전에 NAS에 그 폴더를 만들고 쓸 수 있는지 확인한다. 비우면 이 PC에만 저장.
  app.get('/api/backup-storage', admin, (_req, res) => res.json(storage()));
  app.put('/api/backup-storage', admin, async (req, res) => {
    if (!remote) throw fail(501, '이 실행 방식에서는 NAS 백업을 사용할 수 없습니다.');
    const dir = validateRemoteDir(req.body?.dir);
    let free = null;
    if (dir) {
      try { ({ free } = await remote.check(dir)); }
      catch (error) { throw Object.assign(fail(error.status ?? 502, `NAS 폴더를 쓸 수 없습니다: ${error.message}`), { expose: true }); }
    }
    remote.update({ dir, last_error: '', last_error_at: null });
    cache = null;
    if (dir) syncNow(true);
    res.json({ ...storage(), free });
  });
  prune.sync = syncNow;
  // 자동 백업 주기 판단용: 이 PC와 NAS(마지막으로 확인한 목록) 중 가장 최근 백업 시각.
  prune.latestTime = () => {
    const local = latestBackupTime(backupDir), saved = nasOn() ? Date.parse(remote.state().latest_at ?? 0) || null : null;
    return local && saved ? Math.max(local, saved) : local ?? saved;
  };
  return prune;
}
