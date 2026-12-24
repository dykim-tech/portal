import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPortal } from '../server/app.mjs';

test('one-sheet TO-DO: merges open memos once, keeps originals, locks, completed memos and files', async () => {
  const origin = 'http://localhost:3000';
  const portal = createPortal({ dataDir: mkdtempSync(join(tmpdir(), 'portal-sheet-')), origin });
  const server = portal.app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = cookie => ({ Origin: origin, 'X-Portal-Request': '1', Cookie: cookie });
  const call = async (path, method = 'GET', body, cookie = '') => {
    const response = await fetch(base + '/api' + path, { method, headers: { ...headers(cookie), 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, data: await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0] };
  };
  const attach = async (id, name, cookie) => { const form = new FormData(); form.append('file', new Blob([name]), name); return fetch(`${base}/api/todos/${id}/files`, { method: 'POST', headers: headers(cookie), body: form }); };
  try {
    const admin = (await call('/auth/setup', 'POST', { token: readFileSync(portal.tokenPath, 'utf8'), name: '관리자', username: 'admin', email: 'admin@example.test', password: 'test-password-1234' })).cookie;
    await call('/users', 'POST', { name: '조회자', username: 'viewer', email: 'viewer@example.test', password: 'test-password-1234', role: 'viewer' }, admin);
    const viewer = (await call('/auth/login', 'POST', { username: 'viewer', password: 'test-password-1234' })).cookie;
    const add = async (body, target_date) => (await call('/todos', 'POST', { title: '', body, target_date }, admin)).data.todo.id;
    const late = await add('▣ 고객\n  > 진행', '2026-12-24'), early = await add('SAFEDB 테스트', '2026-10-30'), secret = await add('비밀 내용', '2026-10-30'), done = await add('끝난 일', '2026-10-13');
    assert.equal((await attach(early, 'early.txt', admin)).status, 201);
    await call(`/todos/${secret}/lock`, 'POST', { password: 'abcd', lock_title: '고객 정보' }, admin);
    await call(`/todos/${done}`, 'PATCH', { done: true }, admin);

    let state = (await call('/todo-sheet', 'GET', undefined, admin)).data;
    assert.equal(state.sheet.body, 'SAFEDB 테스트\n\n▣ 고객\n  > 진행');
    assert.deepEqual(state.sheet.files.map(f => f.name), ['early.txt']);
    assert.deepEqual(state.notes.map(n => [n.id, n.locked, n.body, n.lock_title]), [[secret, true, '', '고객 정보']]);
    assert.deepEqual(state.done.map(n => n.body), ['끝난 일']);
    assert.equal(JSON.stringify(state).includes('비밀 내용'), false);
    assert.equal(portal.db.prepare('SELECT body FROM todos WHERE id=?').get(late).body, '▣ 고객\n  > 진행', '원래 메모는 DB에 남는다');
    assert.equal((await call('/todo-sheet', 'GET', undefined, admin)).data.sheet.body, state.sheet.body, '두 번 합치지 않는다');

    for (const [path, method, body] of [[`/todos/${late}`, 'PUT', { title: '', body: '옛 화면', target_date: '2026-12-24' }], [`/todos/${late}`, 'DELETE'], [`/todos/${state.sheet.id}`, 'DELETE'], [`/todos/${state.sheet.id}`, 'PATCH', { done: true }], [`/todos/${state.sheet.id}/lock`, 'POST', { password: 'abcd' }]])
      assert.equal((await call(path, method, body, admin)).status, 409, `${method} ${path}`);

    const long = '가'.repeat(30000);
    assert.equal((await call('/todo-sheet', 'PUT', { body: long, version: 1 }, admin)).data.version, 2);
    assert.equal((await call('/todo-sheet', 'PUT', { body: long + '가', version: 2 }, admin)).status, 400);
    assert.equal((await call('/todo-sheet', 'PUT', { body: '늦은 저장', version: 1 }, admin)).status, 409);
    assert.equal((await call(`/todos/${done}/merge`, 'POST', undefined, admin)).status, 400, '넘치면 붙이지 않는다');
    assert.equal((await call('/todo-sheet', 'PUT', { body: '새 할 일\n\n둘째', version: 2 }, admin)).status, 200);

    assert.equal((await call(`/todos/${secret}/merge`, 'POST', undefined, admin)).status, 423);
    assert.equal((await call(`/todos/${done}/merge`, 'POST', undefined, viewer)).status, 404);
    assert.equal((await call(`/todos/${done}/merge`, 'POST', undefined, admin)).status, 200);
    assert.equal((await attach(state.sheet.id, 'sheet.txt', admin)).status, 201);
    state = (await call('/todo-sheet', 'GET', undefined, admin)).data;
    assert.equal(state.sheet.body, '새 할 일\n\n둘째\n\n끝난 일');
    assert.equal(state.sheet.version, 4);
    assert.deepEqual(state.done, []);
    assert.deepEqual(state.sheet.files.map(f => f.name), ['early.txt', 'sheet.txt']);

    const dashboard = (await call('/dashboard', 'GET', undefined, admin)).data;
    assert.deepEqual(dashboard.todoSheet, { lines: ['새 할 일', '둘째', '끝난 일'], more: 0 });
    assert.deepEqual(dashboard.openTodos.map(t => t.id), [secret]);
    const month = (await call('/calendar-events?from=2026-10-01&to=2026-12-31', 'GET', undefined, admin)).data.todos;
    assert.deepEqual(month.map(t => t.id), [secret]);
    const found = q => call('/search?q=' + encodeURIComponent(q), 'GET', undefined, admin).then(r => r.data.groups.find(g => g.id === 'todos'));
    assert.deepEqual((await found('둘째')).rows.map(r => [r.id, r.title]), [[state.sheet.id, 'TO-DO List']]);
    assert.equal(await found('SAFEDB'), undefined, '합친 원본은 검색에 나오지 않는다');
    const other = (await call('/todo-sheet', 'GET', undefined, viewer)).data;
    assert.deepEqual([other.sheet.body, other.notes, other.done, other.sheet.files], ['', [], [], []]);
  } finally { await new Promise(resolve => server.close(resolve)); portal.db.close(); }
});
