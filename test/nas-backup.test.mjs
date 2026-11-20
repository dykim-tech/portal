import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPortal } from '../server/app.mjs';
import { validateRemoteDir, parseRemoteList } from '../server/nas-backup.mjs';
import { expiredBackupNames } from '../server/backups.mjs';

test('NAS backup helpers: folder validation, list parsing, retention across both places', () => {
  assert.equal(validateRemoteDir(''), '');
  assert.equal(validateRemoteDir(" /srv/disk/1.DYKIM/DYKIM'S PORTAL/ "), "/srv/disk/1.DYKIM/DYKIM'S PORTAL");
  assert.throws(() => validateRemoteDir('DYKIM/backup'), /전체 경로/);
  assert.throws(() => validateRemoteDir('/srv/../etc'), /전체 경로/);
  assert.deepEqual(parseRemoteList('portal-2026-11-20T02-19-33-850Z-7d08ea.sqlite\t12\n.x.partial\t3\nnotes.txt\t1\n'), [{ name: 'portal-2026-11-20T02-19-33-850Z-7d08ea.sqlite', size: 12 }]);
  const day = d => Date.parse(`2026-11-${d}T03:00:00Z`);
  const names = expiredBackupNames([{ name: 'a', time: day(20) }, { name: 'b', time: day(19) }, { name: 'c', time: day(18) }, { name: 'd', time: day(10) }], day(20));
  assert.deepEqual(names, ['d']);
});

// 가짜 ssh: 마지막 인자(원격 명령)를 이 컴퓨터의 sh로 실행한다(NAS 폴더 대신 임시 폴더). sh·sha256sum이 없으면(Windows) 건너뛴다.
const shellReady = process.platform !== 'win32' && spawnSync('sh', ['-c', 'command -v sha256sum && command -v find']).status === 0;

test('backups go to the NAS folder, are verified, removed locally, listed, downloaded and restored from there', { skip: !shellReady && 'sh/sha256sum not available' }, async () => {
  const origin = 'http://localhost:3100', root = mkdtempSync(join(tmpdir(), 'portal-nasbak-'));
  const dataDir = join(root, 'data'), backupDir = join(root, 'backups'), nasDir = join(root, "nas/1.DYKIM/DYKIM'S PORTAL");
  const fakeSsh = join(root, 'fake-ssh.sh'), downFlag = join(root, 'nas-down');
  writeFileSync(fakeSsh, `#!/bin/sh\nif [ -e '${downFlag}' ]; then echo 'ssh: connect to host nas.test port 22: Connection refused' >&2; exit 255; fi\nfor last; do :; done\nexec sh -c "$last"\n`);
  chmodSync(fakeSsh, 0o755);
  const restored = [];
  const portal = createPortal({ dataDir, backupDir, origin, selfCheck: false, draftMailPollMs: 0, nasMeasureCheckMs: 0, holidayFetch: null, nasBackupSsh: fakeSsh,
    onRestore: async ({ path }) => { restored.push({ path, existed: existsSync(path), bytes: readFileSync(path).length }); } });
  const server = portal.app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (path, method = 'GET', body, cookie = '') => {
    const response = await fetch(base + '/api' + path, { method, headers: { Origin: origin, 'X-Portal-Request': '1', Cookie: cookie, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, data: await response.json().catch(() => null), cookie: response.headers.get('set-cookie')?.split(';')[0] };
  };
  const waitIdle = async () => { await portal.syncBackups(true); };
  const localBackups = () => (existsSync(backupDir) ? readdirSync(backupDir) : []).filter(n => /^portal-.*\.sqlite$/.test(n));
  const nasBackups = () => (existsSync(nasDir) ? readdirSync(nasDir) : []).filter(n => /^portal-.*\.sqlite$/.test(n));
  try {
    const admin = (await call('/auth/setup', 'POST', { token: readFileSync(portal.tokenPath, 'utf8'), name: '관리자', username: 'admin', email: 'admin@example.test', password: 'test-password-1234' })).cookie;
    // NAS 주소·SSH 사용자·키가 없으면 저장 위치를 정할 수 없다.
    assert.equal((await call('/backup-storage', 'PUT', { dir: nasDir }, admin)).status, 409);
    portal.db.prepare("INSERT INTO app_settings(key,value) VALUES('nas',?)").run(JSON.stringify({ url: 'http://nas.test:8088', ssh: { user: 'dykim', port: 22 } }));
    mkdirSync(join(dataDir, 'nas-ssh'), { recursive: true }); writeFileSync(join(dataDir, 'nas-ssh', 'id_ed25519'), 'test-key');
    assert.equal((await call('/backup-storage', 'PUT', { dir: 'relative/path' }, admin)).status, 400);
    const saved = await call('/backup-storage', 'PUT', { dir: nasDir }, admin);
    assert.equal(saved.status, 200); assert.equal(saved.data.nas, true); assert.ok(saved.data.free > 0);
    await waitIdle();

    // 오래된 NAS 백업은 보관 규칙에 따라 지워진다.
    writeFileSync(join(nasDir, 'portal-2026-01-01T00-00-00-000Z-aaaaaa.sqlite'), 'old');
    const made = await call('/backups', 'POST', {}, admin);
    assert.equal(made.status, 201); assert.equal(made.data.nas, true);
    await waitIdle(); await waitIdle();
    assert.deepEqual(localBackups(), [], '이 PC에는 남지 않는다');
    assert.deepEqual(nasBackups(), [made.data.backup.name], 'NAS에 새 백업만 남고 오래된 백업은 지워진다');
    assert.equal(readdirSync(nasDir).some(n => n.endsWith('.partial')), false);
    const listed = (await call('/backups', 'GET', undefined, admin)).data;
    assert.deepEqual(listed.backups.map(b => [b.name, b.location]), [[made.data.backup.name, 'nas']]);
    assert.equal(listed.storage.dir, nasDir); assert.ok(listed.storage.last_upload_at); assert.equal(listed.storage.error, '');

    // 다운로드: NAS에서 받아 그대로 보내고, 임시 파일은 남기지 않는다.
    const response = await fetch(`${base}/api/backups/${made.data.backup.name}/download`, { headers: { Origin: origin, Cookie: admin } });
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), readFileSync(join(nasDir, made.data.backup.name)));
    await new Promise(r => setTimeout(r, 100));
    assert.deepEqual(readdirSync(backupDir).filter(n => n.includes('from-nas')), []);

    // 복구: NAS에서 받은 임시 파일로 복구하고, 끝나면 지운다.
    const restore = await call(`/backups/${made.data.backup.name}/restore`, 'POST', { confirm: made.data.backup.name }, admin);
    assert.equal(restore.status, 200);
    await new Promise(r => setTimeout(r, 200));
    assert.equal(restored.length, 1); assert.equal(restored[0].existed, true); assert.equal(restored[0].bytes, made.data.backup.size);
    assert.equal(existsSync(restored[0].path), false, '복구용 임시 파일 정리');
    portal.maintenance.restoring = false;

    // NAS에 닿지 않으면 이 PC에 남기고 오류를 보여 준다. 다시 닿으면 옮긴다.
    writeFileSync(downFlag, '');
    const offline = await call('/backups', 'POST', {}, admin);
    assert.equal(offline.status, 201);
    await waitIdle();
    assert.deepEqual(localBackups(), [offline.data.backup.name]);
    const failing = (await call('/backups', 'GET', undefined, admin)).data;
    assert.match(failing.storage.error, /Connection refused/);
    assert.deepEqual(failing.backups.map(b => b.location), ['local']);
    assert.ok(portal.latestBackupTime() >= Date.parse(made.data.backup.created_at) - 1000);
    rmSync(downFlag);
    await waitIdle();
    assert.deepEqual(localBackups(), []);
    assert.ok(nasBackups().includes(offline.data.backup.name));
    assert.equal((await call('/backup-storage', 'GET', undefined, admin)).data.error, '');

    // 저장 위치를 비우면 다시 이 PC에만 저장한다.
    assert.equal((await call('/backup-storage', 'PUT', { dir: '' }, admin)).data.nas, false);
    const localOnly = await call('/backups', 'POST', {}, admin);
    await waitIdle();
    assert.deepEqual(localBackups(), [localOnly.data.backup.name]);
  } finally { await new Promise(r => server.close(r)); portal.db.close(); rmSync(root, { recursive: true, force: true }); }
});
