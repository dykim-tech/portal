import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPortal } from '../server/app.mjs';

test('customers are grouped one level deep and their history is merged by date', async () => {
  const origin = 'http://localhost:3000';
  const portal = createPortal({ dataDir: mkdtempSync(join(tmpdir(), 'portal-customer-history-')), origin });
  const server = portal.app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  let admin = '';
  const request = async (path, method = 'GET', body, cookie = admin) => {
    const response = await fetch(base + '/api' + path, { method, headers: { Origin: origin, 'X-Portal-Request': '1', 'Content-Type': 'application/json', Cookie: cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, data: await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0] };
  };
  const add = async (name, parent_id) => (await request('/customers', 'POST', { name, parent_id })).data.customer;
  const log = async (customer_id, work_date, title, extra = {}) => (await request('/work-logs', 'POST', { customer_id, work_date, title, work_type: 'other', work_mode: 'remote', status: 'done', ...extra })).data.log;
  const titles = result => result.data.entries.map(row => row.title);
  try {
    admin = (await request('/auth/setup', 'POST', { token: readFileSync(portal.tokenPath, 'utf8'), name: '관리자', username: 'admin', email: 'admin@example.test', password: 'test-password-1234' })).cookie;
    const parent = await add('권역'), child = await add('권역 서버', parent.id), other = await add('다른 고객');
    assert.equal(child.parent_id, parent.id);
    // 한 단계만 묶고, 자기 자신·하위 고객 아래로는 묶지 않는다.
    assert.equal((await request('/customers', 'POST', { name: '손자', parent_id: child.id })).status, 400);
    const put = (row, body) => request('/customers/' + row.id, 'PUT', { name: row.name, active: true, ...body });
    assert.equal((await put(other, { parent_id: other.id })).status, 400);
    assert.equal((await put(parent, { parent_id: other.id })).status, 400);
    assert.equal((await put(child, {})).data.customer.parent_id, parent.id);
    assert.equal((await put(parent, { active: false })).status, 409);
    assert.equal((await request('/customers/' + parent.id, 'DELETE')).status, 409);

    await log(parent.id, '2026-10-01', '점검');
    const incident = await log(child.id, '2026-10-03', '장애 조치', { work_type: 'incident', content: '원인 100% 확인' });
    const flagged = await log(child.id, '2026-10-02', '문의 대응', { is_issue: true });
    await log(other.id, '2026-10-04', '다른 고객 업무');
    assert.equal((await request('/installations', 'POST', { name: '제품', customer: '권역 서버', installed_on: '2026-10-02', status: 'installed', notes: '설치 비고' })).status, 201);
    assert.equal(incident.issue, 1);
    assert.equal(flagged.issue, 1);

    const all = await request(`/customers/${parent.id}/history`);
    assert.deepEqual(titles(all), ['장애 조치', '문의 대응', '제품', '점검']);
    assert.deepEqual(all.data.counts, { all: 4, issue: 2, work: 3, installation: 1 });
    assert.equal(all.data.entries[2].customer_name, '권역 서버');
    assert.deepEqual(titles(await request(`/customers/${child.id}/history?kind=issue`)), ['장애 조치', '문의 대응']);
    assert.deepEqual(titles(await request(`/customers/${parent.id}/history?kind=installation`)), ['제품']);
    assert.deepEqual(titles(await request(`/customers/${parent.id}/history?q=${encodeURIComponent('100%')}`)), ['장애 조치']);
    const limited = await request(`/customers/${parent.id}/history?limit=1`);
    assert.equal(limited.data.entries.length, 1);
    assert.equal(limited.data.total, 4);
    assert.equal((await request(`/customers/${parent.id}/history?kind=wrong`)).status, 400);
    assert.equal((await request(`/customers/${parent.id}/history?limit=0`)).status, 400);

    // 장애지원도 이슈 표시를 해제할 수 있고, 일반 수정은 표시를 유지한다.
    assert.equal((await request(`/work-logs/${incident.id}/issue`, 'PUT', { is_issue: false, version: 99 })).status, 409);
    const cleared = (await request(`/work-logs/${incident.id}/issue`, 'PUT', { is_issue: false, version: incident.version })).data.log;
    assert.equal(cleared.issue, 0);
    const edited = await request('/work-logs/' + incident.id, 'PUT', { ...cleared, is_issue: undefined, title: '장애 조치 완료' });
    assert.equal(edited.data.log.issue, 0);
    assert.equal((await request('/work-logs', 'POST', { customer_id: other.id, work_date: '2026-10-01', title: 'x', work_type: 'other', work_mode: 'remote', status: 'done', is_issue: 'yes' })).status, 400);

    // 하위 고객을 삭제(숨김)해도 상위 고객 히스토리에는 기록이 남는다.
    assert.equal((await request('/customers/' + child.id, 'DELETE')).data.archived, true);
    assert.equal((await request(`/customers/${parent.id}/history`)).data.counts.all, 4);

    await request('/users', 'POST', { name: '조회자', username: 'viewer', email: 'viewer@example.test', password: 'test-password-1234', role: 'viewer' });
    const viewer = (await request('/auth/login', 'POST', { username: 'viewer', password: 'test-password-1234' })).cookie;
    assert.equal((await request(`/customers/${parent.id}/history`, 'GET', undefined, viewer)).status, 200);
    assert.equal((await request(`/work-logs/${flagged.id}/issue`, 'PUT', { is_issue: false, version: flagged.version }, viewer)).status, 403);
  } finally { await new Promise(resolve => server.close(resolve)); portal.db.close(); }
});
