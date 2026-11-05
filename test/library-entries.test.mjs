import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPortal } from '../server/app.mjs';

// 2026-11-04: 등록일순으로 정렬하면 링크와 파일이 섞여 한 목록으로 정렬된다(예전에는 링크가 항상 파일보다 위).
test('library lists links and files together in one sorted, paged list', async () => {
  const origin = 'http://localhost:3100', dataDir = mkdtempSync(join(tmpdir(), 'portal-entries-'));
  const portal = createPortal({ dataDir, backupDir: join(dataDir, 'backups'), origin, selfCheck: false, draftMailPollMs: 0, nasMeasureCheckMs: 0, holidayFetch: null });
  const server = portal.app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (path, cookie = '') => (await fetch(base + '/api' + path, { headers: { Origin: origin, 'X-Portal-Request': '1', Cookie: cookie } })).json();
  try {
    const setup = await fetch(base + '/api/auth/setup', { method: 'POST', headers: { Origin: origin, 'X-Portal-Request': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ token: readFileSync(portal.tokenPath, 'utf8'), name: '관리자', username: 'admin', email: 'admin@example.test', password: 'test-password-1234' }) });
    const cookie = setup.headers.get('set-cookie').split(';')[0];
    const db = portal.db, adminId = db.prepare("SELECT id FROM users WHERE username='admin'").get().id;
    const folder = Number(db.prepare("INSERT INTO folders(name,created_at) VALUES('운영자',?)").run('2026-10-01T00:00:00Z').lastInsertRowid);
    const link = (name, at) => db.prepare('INSERT INTO library_links(folder_id,name,url,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?)').run(folder, name, 'https://claude.ai/x', adminId, at, at);
    const file = (name, at, size = 10) => db.prepare('INSERT INTO manuals(folder_id,name,size,bytes,uploaded_by,created_at) VALUES(?,?,?,?,?,?)').run(folder, name, size, Buffer.alloc(0), adminId, at);
    link('261027 가이드', '2026-10-27T00:20:00Z'); link('261021 가이드', '2026-10-21T05:57:00Z');
    file('261104_메뉴얼.pptx', '2026-11-04T08:42:00Z', 5800); file('웹소켓.txt', '2026-10-21T05:58:00Z', 6);

    const names = async query => (await call(`/library?folder=${folder}&${query}`, cookie)).entries.map(e => `${e.kind}:${e.name}`);
    assert.deepEqual(await names('sort=created_at&direction=desc'), ['file:261104_메뉴얼.pptx', 'link:261027 가이드', 'file:웹소켓.txt', 'link:261021 가이드']);
    assert.deepEqual(await names('sort=created_at&direction=asc'), ['link:261021 가이드', 'file:웹소켓.txt', 'link:261027 가이드', 'file:261104_메뉴얼.pptx']);
    assert.deepEqual(await names('sort=name&direction=asc'), ['link:261021 가이드', 'link:261027 가이드', 'file:261104_메뉴얼.pptx', 'file:웹소켓.txt']);
    assert.deepEqual((await names('sort=size&direction=desc')).slice(0, 2), ['file:261104_메뉴얼.pptx', 'file:웹소켓.txt'], '크기가 없는 링크는 가장 작게');

    const all = await call(`/library?folder=${folder}&sort=created_at&direction=desc`, cookie);
    assert.equal(all.entries_total, 4); assert.equal(all.links_total, 2); assert.equal(all.total, 2);
    assert.equal(all.entries[0].by_name, '관리자'); assert.equal(all.entries[1].url, 'https://claude.ai/x');
    // 검색은 링크 주소도 찾는다
    assert.deepEqual((await call(`/library?folder=${folder}&q=claude.ai`, cookie)).entries.map(e => e.kind), ['link', 'link']);
    // 페이지는 링크·파일을 합친 목록 기준
    for (let i = 0; i < 30; i++) file(`추가${String(i).padStart(2, '0')}.txt`, `2026-09-${String(i % 28 + 1).padStart(2, '0')}T00:00:00Z`);
    const page1 = await call(`/library?folder=${folder}&sort=created_at&direction=desc&page_size=25`, cookie);
    const page2 = await call(`/library?folder=${folder}&sort=created_at&direction=desc&page_size=25&page=2`, cookie);
    assert.equal(page1.entries.length, 25); assert.equal(page2.entries.length, 9); assert.equal(page1.entries_total, 34);
    assert.equal(page1.entries[0].name, '261104_메뉴얼.pptx');
  } finally { await new Promise(r => server.close(r)); portal.db.close(); rmSync(dataDir, { recursive: true, force: true }); }
});

test('link bookmarks are personal: page address and note per user, shown in the library list', async () => {
  const origin = 'http://localhost:3100', dataDir = mkdtempSync(join(tmpdir(), 'portal-bookmark-'));
  const portal = createPortal({ dataDir, backupDir: join(dataDir, 'backups'), origin, selfCheck: false, draftMailPollMs: 0, nasMeasureCheckMs: 0, holidayFetch: null });
  const server = portal.app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (path, method = 'GET', body, cookie = '') => {
    const response = await fetch(base + '/api' + path, { method, headers: { Origin: origin, 'X-Portal-Request': '1', Cookie: cookie, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, data: await response.json().catch(() => null), cookie: response.headers.get('set-cookie')?.split(';')[0] };
  };
  try {
    await call('/auth/setup', 'POST', { token: readFileSync(portal.tokenPath, 'utf8'), name: '관리자', username: 'admin', email: 'admin@example.test', password: 'test-password-1234' });
    const admin = (await call('/auth/login', 'POST', { username: 'admin', password: 'test-password-1234' })).cookie;
    await call('/users', 'POST', { name: '조회자', username: 'viewer', email: 'viewer@example.test', role: 'viewer', password: 'test-password-1234' }, admin);
    const viewer = (await call('/auth/login', 'POST', { username: 'viewer', password: 'test-password-1234' })).cookie;
    const link = (await call('/library-links', 'POST', { url: 'https://wikidocs.net/book/1', name: 'Claude 기초부터 고급까지 100', folder_id: null }, admin)).data.link;

    assert.equal((await call(`/library-links/${link.id}/bookmark`, 'PUT', { url: '', note: '' }, admin)).status, 400);
    assert.equal((await call(`/library-links/${link.id}/bookmark`, 'PUT', { url: 'javascript:alert(1)', note: 'x' }, admin)).status, 400);
    assert.equal((await call(`/library-links/${link.id}/bookmark`, 'PUT', { url: '', note: 'x'.repeat(201) }, admin)).status, 400);
    assert.equal((await call('/library-links/999/bookmark', 'PUT', { note: 'x' }, admin)).status, 404);
    const saved = (await call(`/library-links/${link.id}/bookmark`, 'PUT', { url: 'wikidocs.net/301234', note: '015까지 읽음' }, admin)).data.bookmark;
    assert.equal(saved.url, 'https://wikidocs.net/301234'); assert.equal(saved.note, '015까지 읽음');
    // 조회자도 자기 책갈피를 저장할 수 있고 서로 보이지 않는다
    assert.equal((await call(`/library-links/${link.id}/bookmark`, 'PUT', { note: '처음부터' }, viewer)).status, 200);
    const mine = (await call('/library?folder=', 'GET', undefined, admin)).data.entries.find(e => e.kind === 'link');
    assert.deepEqual([mine.bookmark.url, mine.bookmark.note], ['https://wikidocs.net/301234', '015까지 읽음']);
    const theirs = (await call('/library?folder=', 'GET', undefined, viewer)).data.entries.find(e => e.kind === 'link');
    assert.deepEqual([theirs.bookmark.url, theirs.bookmark.note], ['', '처음부터']);
    // 덮어쓰기와 삭제
    assert.equal((await call(`/library-links/${link.id}/bookmark`, 'PUT', { url: 'https://wikidocs.net/301240', note: '021까지' }, admin)).data.bookmark.note, '021까지');
    assert.equal((await call(`/library-links/${link.id}/bookmark`, 'DELETE', undefined, admin)).status, 200);
    assert.equal((await call('/library?folder=', 'GET', undefined, admin)).data.entries.find(e => e.kind === 'link').bookmark, undefined);
    // 링크를 지우면 책갈피도 함께 지워진다
    await call(`/library-links/${link.id}`, 'DELETE', undefined, admin);
    assert.equal(portal.db.prepare('SELECT count(*) n FROM library_link_bookmarks').get().n, 0);
  } finally { await new Promise(r => server.close(r)); portal.db.close(); rmSync(dataDir, { recursive: true, force: true }); }
});
