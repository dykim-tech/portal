import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPortal } from '../server/app.mjs';
import { koreaDate } from '../server/db.mjs';
import { moveNotesToTodos } from '../server/notes.mjs';
import { eventsAround, readCalendar, CALENDAR_STALE_MS } from '../server/notices.mjs';
import { noticeWhen, noticeCountHtml, portalNoticesHtml } from '../public/portal-layout.js';

const day = (date, days) => new Date(Date.parse(date + 'T00:00:00Z') + days * 86400000).toISOString().slice(0, 10);

test('Outlook events: yesterday to seven days ahead, exclusive end, same day and title merged', () => {
  const e = (start, end, title, all_day = false) => ({ start, end, title, all_day });
  const picked = eventsAround([
    e('2026-12-28T00:00', '2026-12-31T00:00', '[기타] 사흘', true), e('2026-12-25T00:00', '2026-12-26T00:00', '내일 종일', true),
    e('2026-12-24T14:00', '2026-12-24T15:00', '[방문] 오후'), e('2026-12-24T09:00', '2026-12-24T10:00', '[원격]동희산업 작업'), e('2026-12-24T16:00', '2026-12-24T17:00', '[원격]동희산업  작업 '),
    e('2026-12-22T00:00', '2026-12-23T00:00', '그제 종일', true), e('2026-12-23T00:00', '2026-12-24T00:00', '어제 종일', true), e('2026-12-23T00:00', '2026-12-24T00:00', '어제 종일', true),
    e('2026-12-23T22:00', '2026-12-24T02:00', '밤샘 작업'), e('2026-12-24T00:00', '2026-12-24T00:00', '0분 일정'),
    e('2026-12-31T23:00', '2027-01-01T01:00', '7일 뒤'), e('2027-01-01T00:00', '2027-01-02T00:00', '8일 뒤', true),
    e('bad', 'bad', '형식 오류'), e('2026-12-24T11:00', '2026-12-24T12:00', '  '), null
  ], '2026-12-24');
  assert.deepEqual(picked.map(n => [n.title, noticeWhen(n, '2026-12-24')]), [['어제 종일', '어제'], ['밤샘 작업', '12.23 ~ 12.24'], ['0분 일정', '오늘 00:00'], ['[원격]동희산업 작업', '오늘 09:00'], ['[방문] 오후', '오늘 14:00'],
    ['내일 종일', '내일'], ['[기타] 사흘', '12.28 ~ 12.30'], ['7일 뒤', '12.31 ~ 01.01']]);
  assert.equal(noticeWhen({ date: '2026-12-26', until: '2026-12-26', time: '' }, '2026-12-24'), '12.26 (토)');
});

test('notices: today events, open issues, yesterday logs; closing an issue keeps the record', async () => {
  const origin = 'http://localhost:3100', dataDir = mkdtempSync(join(tmpdir(), 'portal-notice-'));
  const portal = createPortal({ dataDir, backupDir: join(dataDir, 'backups'), origin, selfCheck: false, draftMailPollMs: 0, nasMeasureCheckMs: 0, holidayFetch: null });
  const server = portal.app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (path, method = 'GET', body, cookie = '') => {
    const response = await fetch(base + '/api' + path, { method, headers: { Origin: origin, 'X-Portal-Request': '1', Cookie: cookie, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, data: await response.json().catch(() => null), cookie: response.headers.get('set-cookie')?.split(';')[0] };
  };
  try {
    const admin = (await call('/auth/setup', 'POST', { token: readFileSync(portal.tokenPath, 'utf8'), name: '관리자', username: 'admin', email: 'admin@example.test', password: 'test-password-1234' })).cookie;
    await call('/users', 'POST', { name: '조회자', username: 'viewer', email: 'viewer@example.test', role: 'viewer', password: 'test-password-1234' }, admin);
    const viewer = (await call('/auth/login', 'POST', { username: 'viewer', password: 'test-password-1234' })).cookie;
    assert.equal((await call('/notices')).status, 401);
    const today = koreaDate(), customer = (await call('/customers', 'POST', { name: '동희산업' }, admin)).data.customer;
    const log = async (days, title, extra = {}) => (await call('/work-logs', 'POST', { customer_id: customer.id, work_date: day(today, days), title, ...extra }, admin)).data.log;
    await log(0, '오늘 기록'); await log(-1, '어제 기록'); await log(-2, '그제 기록');
    const issue = await log(-40, '오래된 이슈', { issue_content: '확인 중' });
    await log(-1, '어제 이슈', { issue_content: '원인 확인' });
    const list = async (cookie = admin) => (await call('/notices', 'GET', undefined, cookie)).data;
    // 도우미 파일이 없으면 일정 없이 나머지를 보여 주고, 읽지 못했다고 알린다
    let data = await list();
    assert.deepEqual(data.notices.map(n => [n.kind, n.title]), [['issue', '어제 이슈'], ['issue', '오래된 이슈'], ['log', '어제 기록']]);
    assert.deepEqual(data.outlook, { at: null, stale: true });
    mkdirSync(join(dataDir, 'mailer'), { recursive: true });
    const write = at => writeFileSync(join(dataDir, 'mailer', 'calendar.json'), JSON.stringify({ at, events: [{ start: today + 'T10:00', end: today + 'T11:00', all_day: false, title: '[원격]동희산업 작업' }] }));
    write(new Date().toISOString());
    data = await list();
    assert.deepEqual([data.notices[0].kind, data.notices[0].title, data.notices[0].time, data.outlook.stale], ['event', '[원격]동희산업 작업', '10:00', false]);
    // 이슈는 오늘 일정 다음, 다가올 일정과 어제 일정보다 앞에 온다
    const allDay = (from, days, title) => ({ start: day(today, from) + 'T00:00', end: day(today, from + days) + 'T00:00', all_day: true, title });
    writeFileSync(join(dataDir, 'mailer', 'calendar.json'), JSON.stringify({ at: new Date().toISOString(), events: [allDay(-1, 1, '어제 일정'), allDay(1, 1, '내일 일정'), allDay(0, 1, '오늘 일정'), allDay(4, 3, '여러 날')] }));
    assert.deepEqual((await list()).notices.map(n => n.title), ['오늘 일정', '어제 이슈', '오래된 이슈', '내일 일정', '여러 날', '어제 일정', '어제 기록']);
    // Outlook 일정은 관리자에게만 보낸다
    const seen = await list(viewer);
    assert.equal(seen.outlook, null); assert.equal(seen.notices.some(n => n.kind === 'event'), false);
    write(new Date(Date.now() - CALENDAR_STALE_MS - 1000).toISOString());
    assert.equal(readCalendar(dataDir).stale, true);

    // 이슈 종료: 공지에서만 내려가고 이슈 표시와 기록은 남는다
    const close = (closed, version, cookie = admin) => call(`/work-logs/${issue.id}/issue-closed`, 'PUT', { closed, version }, cookie);
    assert.equal((await close(true, issue.version, viewer)).status, 403);
    assert.equal((await close(true, 99)).status, 409);
    assert.equal((await close('yes', issue.version)).status, 400);
    const done = (await close(true, issue.version)).data.log;
    assert.equal(done.issue, 1); assert.ok(done.issue_closed_at); assert.equal(done.issue_content, '확인 중');
    assert.equal((await list()).notices.some(n => n.id === issue.id), false);
    const history = (await call(`/customers/${customer.id}/history?kind=issue`, 'GET', undefined, admin)).data;
    assert.equal(history.counts.issue, 2); assert.ok(history.entries.find(e => e.id === issue.id).issue_closed_at);
    // 종료한 이슈의 내용을 고쳐도 종료 상태는 유지되고, 다시 열거나 이슈로 새로 표시하면 공지에 다시 올라온다
    const edited = (await call('/work-logs/' + issue.id, 'PUT', { ...done, issue_content: '조치 완료', is_issue: undefined, work_type: undefined, work_mode: undefined }, admin)).data.log;
    assert.ok(edited.issue_closed_at);
    const reopened = (await close(false, edited.version)).data.log;
    assert.equal(reopened.issue_closed_at, null); assert.ok((await list()).notices.some(n => n.id === issue.id));
    const again = (await close(true, reopened.version)).data.log;
    const plain = (await call(`/work-logs/${issue.id}/issue`, 'PUT', { is_issue: false, version: again.version }, admin)).data.log;
    assert.equal((await close(true, plain.version)).status, 400);
    const marked = (await call(`/work-logs/${issue.id}/issue`, 'PUT', { is_issue: true, version: plain.version }, admin)).data.log;
    assert.equal(marked.issue_closed_at, null);

    // 첫 화면 메모장 글은 TO-DO List로 한 번만 옮기고 원래 메모는 남긴다
    const note = (await call('/dashboard-notes', 'GET', undefined, admin)).data.notes[0];
    await call('/dashboard-notes/' + note.id, 'PUT', { body: '▣ 고객\n   > 진행 중', version: note.version }, admin);
    assert.equal(moveNotesToTodos(portal.db), 1); assert.equal(moveNotesToTodos(portal.db), 0);
    const todos = (await call('/todos', 'GET', undefined, admin)).data.todos;
    assert.deepEqual(todos.map(t => [t.body, t.target_date, t.done]), [['▣ 고객\n   > 진행 중', today, 0]]);
    assert.equal((await call('/dashboard-notes', 'GET', undefined, admin)).data.notes[0].body, '▣ 고객\n   > 진행 중');
  } finally { await new Promise(r => server.close(r)); portal.db.close(); rmSync(dataDir, { recursive: true, force: true }); }
});

test('notice panel: ten lines, more button, escaping and edit rights', () => {
  const notices = Array.from({ length: 12 }, (_, i) => ({ kind: i ? 'log' : 'issue', id: i + 1, version: 1, date: '2026-12-01', customer: '고객', title: i ? '기록 ' + i : '<b>이슈</b>' }));
  const count = html => html.split('<li>').length - 1;
  const html = portalNoticesHtml({ notices, canEdit: true });
  assert.equal(count(html), 10); assert.match(html, /나머지 2건 더 보기/); assert.match(html, /&lt;b&gt;이슈/); assert.match(html, /12\.01/); assert.match(html, /이슈 종료/);
  assert.equal(count(portalNoticesHtml({ notices, open: true })), 12);
  assert.doesNotMatch(portalNoticesHtml({ notices }), /이슈 종료/);
  // 연차 정보는 다른 공지가 많아도 맨 위에 남고 10줄에 포함된다
  const leave = { configured: true, year: 2026, annual_days: 15, used_days: 4.5, remaining_days: 10.5, saved_at: '2026-12-24T00:00:00Z' };
  const pinned = portalNoticesHtml({ notices, leave });
  assert.equal(count(pinned), 10); assert.match(pinned, /나머지 3건 더 보기/); assert.match(pinned, /13건/);
  assert.match(pinned, /<ul><li><span class="ph-notice-kind leave">연차<\/span><span class="ph-notice-text">잔여 <b>10\.5일<\/b> · 사용 4\.5일 · 연간 15일 \(2026년도\)/); assert.match(pinned, /엑셀 저장 12\.24/);
  assert.equal(noticeCountHtml({ notices, leave }), '공지 사항 <b>13건</b>이 있습니다.'); assert.equal(noticeCountHtml({ notices: [] }), '공지 사항이 없습니다.');
  assert.match(portalNoticesHtml({ notices: [], leave: { configured: true, error: '<파일 없음>' } }), /연차 정보를 읽지 못했습니다: &lt;파일 없음/);
  assert.doesNotMatch(portalNoticesHtml({ notices, leave: { configured: false } }), /연차/);
  assert.match(portalNoticesHtml({ notices: [], outlook: { at: null, stale: true } }), /Outlook 일정을 읽지 못하고 있습니다/);
});
