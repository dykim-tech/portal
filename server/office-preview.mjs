import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

// Office 문서 미리보기(2026-11-06 PowerPoint, 2026-11-06 Word·Excel 추가): 브라우저는 Office 문서를 직접 보여 주지 못하므로, 이 PC에 설치한 LibreOffice로
// PDF를 만들어 기존 PDF 미리보기(pdf.js)로 보여 준다. 만든 PDF는 데이터 폴더 preview-cache/에 저장해 두고
// 다음부터는 바로 보여 준다(원본을 지우면 함께 지움). 변환은 한 번에 하나씩, 3분이 넘으면 중단한다.
// LibreOffice 전용 사용자 프로필(data/lo-profile)을 써서 PC에서 따로 연 LibreOffice와 섞이지 않게 한다.
// 한글(hwp·hwpx)은 LibreOffice가 열지 못해(실제 hwpx로 시험: source file could not be loaded) 넣지 않았다.
export const OFFICE_PREVIEW_EXT = /\.(pptx?|ppsx?|potx?|docx?|rtf|odt|xlsx?|ods)$/i;
export const OFFICE_PREVIEW_MAX = 300 * 1024 * 1024;
const CONVERT_TIMEOUT_MS = 3 * 60_000;

export function findSoffice(env = process.env, platform = process.platform) {
  const candidates = [env.PORTAL_SOFFICE];
  if (platform === 'win32') {
    for (const base of [env.ProgramFiles, env['ProgramFiles(x86)'], 'C:\\Program Files', 'C:\\Program Files (x86)']) if (base) candidates.push(join(base, 'LibreOffice', 'program', 'soffice.exe'));
  } else candidates.push('/usr/bin/soffice', '/usr/bin/libreoffice', '/usr/lib/libreoffice/program/soffice', '/opt/libreoffice/program/soffice');
  return candidates.find(path => path && existsSync(path)) ?? null;
}

const run = (file, args, options) => new Promise(resolve => {
  execFile(file, args, { windowsHide: true, maxBuffer: 4 * 1024 * 1024, ...options }, (error, stdout, stderr) => resolve({ error, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }));
});

export function createOfficePreview({ dataDir, sofficePath, runner = run }) {
  const cacheDir = join(dataDir, 'preview-cache'), profileDir = join(dataDir, 'lo-profile');
  const soffice = () => sofficePath === undefined ? findSoffice() : sofficePath;
  let queue = Promise.resolve();
  const pending = new Map();
  const cacheName = (scope, file) => `${scope}-${file.id}-${createHash('sha256').update(`${file.size}|${file.created_at}|${file.name}`).digest('hex').slice(0, 16)}.pdf`;

  async function convert({ scope, file, readSource }) {
    const name = cacheName(scope, file), target = join(cacheDir, name);
    if (existsSync(target)) return target;
    if (pending.has(name)) return pending.get(name);
    const job = (queue = queue.catch(() => {}).then(async () => {
      if (existsSync(target)) return target;
      const exe = soffice();
      if (!exe) throw Object.assign(new Error('Office 문서 미리보기를 쓰려면 이 PC에 LibreOffice를 설치해야 합니다.'), { status: 501, expose: true });
      mkdirSync(cacheDir, { recursive: true });
      const work = mkdtempSync(join(cacheDir, 'work-'));
      try {
        const ext = (file.name.match(/\.[a-z0-9]+$/i)?.[0] ?? '.pptx').toLowerCase();
        writeFileSync(join(work, 'source' + ext), readSource());
        const result = await runner(exe, [`-env:UserInstallation=${pathToFileURL(profileDir).href}`, '--headless', '--norestore', '--nologo', '--nodefault', '--nolockcheck', '--convert-to', 'pdf', '--outdir', work, join(work, 'source' + ext)], { timeout: CONVERT_TIMEOUT_MS });
        const pdf = join(work, 'source.pdf');
        if (!existsSync(pdf) || statSync(pdf).size === 0) {
          const reason = result.error?.killed ? '시간이 너무 오래 걸려 중단했습니다' : (result.stderr || result.stdout || result.error?.message || '알 수 없는 오류').trim().slice(0, 200);
          throw Object.assign(new Error('PDF로 바꾸지 못했습니다: ' + reason), { status: 502, expose: true });
        }
        renameSync(pdf, target);
        return target;
      } finally { rmSync(work, { recursive: true, force: true }); }
    })).finally(() => pending.delete(name));
    pending.set(name, job);
    return job;
  }

  // 원본을 지우면 그 파일로 만든 PDF도 지운다.
  function forget(scope, fileId) {
    if (!existsSync(cacheDir)) return;
    for (const entry of readdirSync(cacheDir)) if (entry.startsWith(`${scope}-${fileId}-`)) rmSync(join(cacheDir, entry), { force: true });
  }
  // 이전 실행에서 남은 작업 폴더 정리
  function cleanup() {
    if (!existsSync(cacheDir)) return;
    for (const entry of readdirSync(cacheDir)) if (entry.startsWith('work-')) rmSync(join(cacheDir, entry), { recursive: true, force: true });
  }
  return { available: () => Boolean(soffice()), convert, forget, cleanup, cacheDir };
}
