import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync, renameSync, rmSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

// 백업 NAS 저장(2026-11-20): 백업을 이 PC에 만든 뒤 NAS로 보내고, 크기와 SHA-256이 같은지 확인한 다음 이 PC의 파일을 지운다.
// 포털은 작업 스케줄러(S4U, 네트워크 로그인 없음)로 돌기 때문에 Windows 공유 폴더(SMB)에는 쓸 수 없어,
// 공유 볼륨 크기 재기에 쓰는 포털 전용 SSH 키(데이터 폴더 nas-ssh/)로 보낸다(ssh "cat > 파일", 비밀번호 없음).
// NAS에는 먼저 ".<이름>.partial"로 받고 확인이 끝나면 원래 이름으로 바꾸므로, 목록에는 다 받은 백업만 보인다.
// 저장 위치는 app_settings 'nas_backup'.dir(NAS의 절대 경로). 비우면 예전처럼 이 PC의 backups 폴더에만 둔다.

const fail = (status, message) => Object.assign(new Error(message), { status, expose: true });
export const BACKUP_NAME = /^portal-[A-Za-z0-9-]+\.sqlite$/;
const quote = value => `'${String(value).replace(/'/g, `'\\''`)}'`;

export function validateRemoteDir(value) {
  const dir = String(value ?? '').trim().replace(/\/+$/, '');
  if (!dir) return '';
  if (!dir.startsWith('/') || dir.length > 500 || /[\0\r\n]/.test(dir) || /(^|\/)\.\.(\/|$)/.test(dir)) throw fail(400, 'NAS 백업 폴더는 /로 시작하는 NAS의 전체 경로로 입력해 주세요(500자 이내).');
  return dir;
}

export function parseRemoteList(stdout) {
  const rows = [];
  for (const line of String(stdout).split(/\r?\n/)) {
    const match = /^([^\t]+)\t(\d+)$/.exec(line.trim());
    if (match && BACKUP_NAME.test(match[1])) rows.push({ name: match[1], size: Number(match[2]) });
  }
  return rows;
}

export function createNasBackupStore({ db, dataDir, sshPath, spawnImpl = spawn, platform = process.platform }) {
  const keyDir = join(dataDir, 'nas-ssh'), keyPath = join(keyDir, 'id_ed25519');
  const windowsSsh = 'C:\\Windows\\System32\\OpenSSH\\ssh.exe';
  const ssh = () => sshPath ?? (platform === 'win32' && existsSync(windowsSsh) ? windowsSsh : 'ssh');
  const read = key => { try { return JSON.parse(db.prepare('SELECT value FROM app_settings WHERE key=?').get(key)?.value ?? '{}'); } catch { return {}; } };
  const write = value => db.prepare("INSERT INTO app_settings(key,value) VALUES('nas_backup',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(value));
  const state = () => read('nas_backup');
  const update = patch => { const next = { ...state(), ...patch }; write(next); return next; };

  // 백업을 보낼 곳. 폴더·NAS 주소·SSH 사용자·키 중 하나라도 없으면 null(이 PC에만 저장).
  function target() {
    const dir = state().dir, nas = read('nas');
    if (!dir || !nas.url || !nas.ssh?.user || !existsSync(keyPath)) return null;
    let host; try { host = new URL(nas.url).hostname; } catch { return null; }
    return { dir, host, user: nas.ssh.user, port: nas.ssh.port ?? 22 };
  }
  const args = (t, command) => ['-i', keyPath, '-p', String(t.port), '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=30', '-o', 'StrictHostKeyChecking=accept-new', '-o', `UserKnownHostsFile=${join(keyDir, 'known_hosts')}`, `${t.user}@${t.host}`, command];
  const reason = (stderr, code) => (String(stderr).split(/\r?\n/).map(line => line.trim()).filter(line => line && !/^Warning: Permanently added/.test(line)).at(-1) ?? `종료 코드 ${code}`).slice(0, 300);

  // 짧은 명령(목록·확인·삭제): 출력을 모아서 돌려준다.
  function run(t, command, { timeout = 60_000 } = {}) {
    return new Promise((resolve, reject) => {
      const child = spawnImpl(ssh(), args(t, command), { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      const timer = setTimeout(() => child.kill(), timeout);
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', error => { clearTimeout(timer); reject(fail(502, 'NAS에 SSH로 접속하지 못했습니다: ' + error.message)); });
      child.on('close', code => { clearTimeout(timer); code === 0 ? resolve(stdout) : reject(fail(502, 'NAS 작업에 실패했습니다: ' + reason(stderr, code))); });
    });
  }

  async function list(t = target()) {
    if (!t) return [];
    const dir = quote(t.dir);
    return parseRemoteList(await run(t, `[ -d ${dir} ] || exit 0; find ${dir} -maxdepth 1 -type f -name 'portal-*.sqlite' -printf '%f\\t%s\\n'`));
  }

  // 이 PC의 백업 파일을 NAS로 보낸다. 보내면서 SHA-256을 계산하고, NAS에서 다시 계산한 값·크기와 같을 때만 이름을 바꾼다.
  async function upload(localPath, name, size, t = target()) {
    if (!t) throw fail(409, 'NAS 백업 저장 위치가 설정되지 않았습니다.');
    if (!BACKUP_NAME.test(name)) throw fail(400, '백업 파일 이름을 확인해 주세요.');
    const partial = `${t.dir}/.${name}.partial`, final = `${t.dir}/${name}`;
    const hash = createHash('sha256');
    await new Promise((resolve, reject) => {
      const child = spawnImpl(ssh(), args(t, `mkdir -p -- ${quote(t.dir)} && cat > ${quote(partial)}`), { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
      let stderr = '', settled = false;
      const done = error => { if (settled) return; settled = true; error ? reject(error) : resolve(); };
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', error => done(fail(502, 'NAS에 SSH로 접속하지 못했습니다: ' + error.message)));
      child.on('close', code => done(code === 0 ? null : fail(502, 'NAS로 백업을 보내지 못했습니다: ' + reason(stderr, code))));
      child.stdin.on('error', () => {}); // 접속이 끊기면 close에서 원인을 알린다.
      const source = createReadStream(localPath, { highWaterMark: 4 * 1024 * 1024 });
      source.on('data', chunk => hash.update(chunk));
      source.on('error', error => { child.kill(); done(error); });
      source.pipe(child.stdin);
    });
    const local = hash.digest('hex');
    const [remoteSize, remoteLine = ''] = (await run(t, `stat -c %s -- ${quote(partial)} && sha256sum -- ${quote(partial)}`, { timeout: 60 * 60_000 })).trim().split(/\r?\n/);
    if (Number(remoteSize) !== size || remoteLine.split(/\s+/)[0] !== local) {
      await run(t, `rm -f -- ${quote(partial)}`).catch(() => {});
      throw fail(502, `NAS에 받은 백업이 원본과 다릅니다(크기 ${remoteSize}/${size}). 다음에 다시 보냅니다.`);
    }
    await run(t, `mv -f -- ${quote(partial)} ${quote(final)}`);
    return { name, size, sha256: local };
  }

  // NAS의 백업을 이 PC의 임시 파일로 받는다(다운로드·복구용). 크기가 다르면 지우고 실패로 알린다.
  async function download(name, localPath, t = target()) {
    if (!t) throw fail(409, 'NAS 백업 저장 위치가 설정되지 않았습니다.');
    const remote = (await list(t)).find(row => row.name === name);
    if (!remote) throw fail(404, '백업 파일을 찾을 수 없습니다.');
    const temp = localPath + '.partial';
    try {
      await new Promise((resolve, reject) => {
        const child = spawnImpl(ssh(), args(t, `cat -- ${quote(`${t.dir}/${name}`)}`), { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        const out = createWriteStream(temp);
        let stderr = '', code = null, written = false;
        const finish = () => { if (code === null || !written) return; code === 0 ? resolve() : reject(fail(502, 'NAS에서 백업을 받지 못했습니다: ' + reason(stderr, code))); };
        child.stderr.on('data', chunk => { stderr += chunk; });
        child.on('error', error => reject(fail(502, 'NAS에 SSH로 접속하지 못했습니다: ' + error.message)));
        child.on('close', value => { code = value; finish(); });
        out.on('error', reject);
        out.on('finish', () => { written = true; finish(); });
        child.stdout.pipe(out);
      });
      const { size } = statSync(temp);
      if (size !== remote.size) throw fail(502, `NAS에서 받은 백업 크기가 다릅니다(${size}/${remote.size}).`);
      renameSync(temp, localPath);
      return { name, size };
    } finally { rmSync(temp, { force: true }); }
  }

  async function remove(names, t = target()) {
    const safe = names.filter(name => BACKUP_NAME.test(name));
    if (!t || !safe.length) return;
    await run(t, `rm -f -- ${safe.map(name => quote(`${t.dir}/${name}`)).join(' ')}`);
  }

  // 저장 위치를 바꾸기 전에 그 폴더를 만들고 쓸 수 있는지 확인한다.
  async function check(dir) {
    const t = target() ?? (() => { const nas = read('nas'); try { return { host: new URL(nas.url).hostname, user: nas.ssh?.user, port: nas.ssh?.port ?? 22 }; } catch { return {}; } })();
    if (!t.host || !t.user || !existsSync(keyPath)) throw fail(409, '먼저 설정 > NAS 연동에서 NAS 주소와 SSH(사용자·키)를 설정해 주세요.');
    const free = Number((await run({ ...t, dir }, `mkdir -p -- ${quote(dir)} && test -w ${quote(dir)} && df -B1 --output=avail -- ${quote(dir)} | tail -n 1`)).trim());
    return { free: Number.isFinite(free) ? free : null };
  }

  return { target, list, upload, download, remove, check, state, update };
}
