import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createPortal } from '../server/app.mjs';
import { createOfficePreview, findSoffice, OFFICE_PREVIEW_EXT } from '../server/office-preview.mjs';
import { textPreviewBody } from '../server/features.mjs';

const fakePdf = '%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n';

test('office preview converts once with LibreOffice, caches the PDF and reports failures', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'portal-office-'));
  try {
    const calls = [];
    const runner = async (exe, args) => { calls.push(args); const source = args.at(-1); writeFileSync(join(dirname(source), 'source.pdf'), fakePdf); return { stdout: '', stderr: '' }; };
    const preview = createOfficePreview({ dataDir, sofficePath: '/fake/soffice', runner });
    const file = { id: 7, name: '전체_Manual.pptx', size: 3, created_at: '2026-11-06T07:03:00Z' };
    const [a, b] = await Promise.all([preview.convert({ scope: 'manuals', file, readSource: () => Buffer.from('ppt') }), preview.convert({ scope: 'manuals', file, readSource: () => Buffer.from('ppt') })]);
    assert.equal(a, b); assert.equal(readFileSync(a, 'utf8'), fakePdf); assert.equal(calls.length, 1, '같은 파일은 한 번만 변환');
    assert.ok(calls[0].includes('--headless') && calls[0].includes('pdf'));
    assert.ok(calls[0][0].startsWith('-env:UserInstallation=file:'), '전용 프로필');
    await preview.convert({ scope: 'manuals', file, readSource: () => Buffer.from('ppt') });
    assert.equal(calls.length, 1, '저장된 PDF를 다시 씀');
    assert.equal(readdirSync(preview.cacheDir).some(n => n.startsWith('work-')), false, '작업 폴더 정리');
    preview.forget('manuals', 7);
    assert.equal(existsSync(a), false);

    const broken = createOfficePreview({ dataDir, sofficePath: '/fake/soffice', runner: async () => ({ stdout: '', stderr: 'Error: source file could not be loaded' }) });
    await assert.rejects(broken.convert({ scope: 'manuals', file: { ...file, id: 8 }, readSource: () => Buffer.from('x') }), /PDF로 바꾸지 못했습니다: Error: source file could not be loaded/);
    const missing = createOfficePreview({ dataDir, sofficePath: null });
    assert.equal(missing.available(), false);
    await assert.rejects(missing.convert({ scope: 'manuals', file: { ...file, id: 9 }, readSource: () => Buffer.from('x') }), /LibreOffice/);
    assert.equal(findSoffice({ PORTAL_SOFFICE: '/definitely/not/here' }, 'linux') === '/definitely/not/here', false);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('library preview API: pptx shows as PDF when LibreOffice is available, explains when it is not', async () => {
  const origin = 'http://localhost:3100';
  const start = async options => {
    const dataDir = mkdtempSync(join(tmpdir(), 'portal-office-api-'));
    const portal = createPortal({ dataDir, backupDir: join(dataDir, 'backups'), origin, selfCheck: false, draftMailPollMs: 0, nasMeasureCheckMs: 0, holidayFetch: null, ...options });
    const server = portal.app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
    const base = 'http://127.0.0.1:' + server.address().port;
    const setup = await fetch(base + '/api/auth/setup', { method: 'POST', headers: { Origin: origin, 'X-Portal-Request': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ token: readFileSync(portal.tokenPath, 'utf8'), name: '관리자', username: 'admin', email: 'admin@example.test', password: 'test-password-1234' }) });
    const cookie = setup.headers.get('set-cookie').split(';')[0];
    const get = path => fetch(base + '/api' + path, { headers: { Origin: origin, Cookie: cookie } });
    const adminId = portal.db.prepare("SELECT id FROM users WHERE username='admin'").get().id;
    const add = name => Number(portal.db.prepare('INSERT INTO manuals(folder_id,name,size,bytes,uploaded_by,created_at) VALUES(NULL,?,?,?,?,?)').run(name, 3, Buffer.from('ppt'), adminId, '2026-11-06T07:03:00Z').lastInsertRowid);
    const stop = async () => { await new Promise(r => server.close(r)); portal.db.close(); rmSync(dataDir, { recursive: true, force: true }); };
    return { get, add, stop, portal, dataDir };
  };
  let runs = 0;
  const ok = await start({ sofficePath: '/fake/soffice', sofficeRunner: async (exe, args) => { runs++; writeFileSync(join(dirname(args.at(-1)), 'source.pdf'), fakePdf); return { stdout: '', stderr: '' }; } });
  try {
    const ppt = ok.add('1.261106_GysMONi_0.17.4_전체_Manual.pptx'), txt = ok.add('메모.txt');
    assert.equal((await (await ok.get('/manuals/' + ppt)).json()).file.office_preview, 'ready');
    assert.equal((await (await ok.get('/manuals/' + txt)).json()).file.office_preview, null);
    const res = await ok.get(`/manuals/${ppt}/office-preview`);
    assert.equal(res.status, 200); assert.equal(res.headers.get('content-type'), 'application/pdf'); assert.match(res.headers.get('content-security-policy'), /sandbox/);
    assert.equal(await res.text(), fakePdf);
    await (await ok.get(`/manuals/${ppt}/office-preview`)).text();
    assert.equal(runs, 1);
    assert.equal((await ok.get(`/manuals/${txt}/office-preview`)).status, 415);
    // Word·Excel도 같은 방식, 한글(hwpx)은 LibreOffice가 열지 못해 제외
    for (const name of ['보고서.docx', '옛문서.doc', '서식.rtf', '견적.xlsx', '목록.xls', '표.ods']) assert.equal((await (await ok.get('/manuals/' + ok.add(name))).json()).file.office_preview, 'ready', name);
    assert.equal((await (await ok.get('/manuals/' + ok.add('공문.hwpx'))).json()).file.office_preview, null);
    // EUC-KR(ANSI)로 저장한 텍스트 미리보기는 UTF-8로 바꿔 보낸다
    const adminId = ok.portal.db.prepare("SELECT id FROM users WHERE username='admin'").get().id;
    const euc = Buffer.from([0xc7, 0xd1, 0xb1, 0xdb]);
    const t = Number(ok.portal.db.prepare("INSERT INTO manuals(folder_id,name,size,bytes,preview_type,uploaded_by,created_at) VALUES(NULL,'메모.txt',?,?,'text/plain; charset=utf-8',?,?)").run(euc.length, euc, adminId, '2026-11-06T07:03:00Z').lastInsertRowid);
    const text = await ok.get(`/manuals/${t}/preview`);
    assert.equal(text.status, 200); assert.equal(await text.text(), '한글');
  } finally { await ok.stop(); }
  const none = await start({ sofficePath: null });
  try {
    const ppt = none.add('발표.pptx');
    assert.equal((await (await none.get('/manuals/' + ppt)).json()).file.office_preview, 'missing');
    const res = await none.get(`/manuals/${ppt}/office-preview`);
    assert.equal(res.status, 501); assert.match((await res.json()).error, /LibreOffice/);
  } finally { await none.stop(); }
});

test('text preview body: UTF-8 kept, BOM removed, EUC-KR and UTF-16 converted to UTF-8', () => {
  const utf8 = Buffer.from('한글 abc');
  assert.deepEqual(textPreviewBody(utf8), utf8);
  assert.equal(textPreviewBody(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), utf8])).toString(), '한글 abc');
  assert.equal(textPreviewBody(Buffer.from([0xc7, 0xd1, 0xb1, 0xdb, 0x20, 0x61])).toString(), '한글 a');
  assert.equal(textPreviewBody(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('한글', 'utf16le')])).toString(), '한글');
  assert.equal(textPreviewBody(Buffer.from([0xfe, 0xff, 0xd5, 0x5c])).toString(), '한');
  assert.ok(OFFICE_PREVIEW_EXT.test('a.DOCX') && OFFICE_PREVIEW_EXT.test('a.xlsx') && !OFFICE_PREVIEW_EXT.test('a.hwp') && !OFFICE_PREVIEW_EXT.test('a.docm'));
});
