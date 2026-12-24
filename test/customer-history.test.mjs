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

test('step-by-step work logs keep product names, issue notes and the values of older records', async () => {
  const origin = 'http://localhost:3000';
  const portal = createPortal({ dataDir: mkdtempSync(join(tmpdir(), 'portal-work-steps-')), origin });
  const server = portal.app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  let admin = '';
  const request = async (path, method = 'GET', body, cookie = admin) => {
    const response = await fetch(base + '/api' + path, { method, headers: { Origin: origin, 'X-Portal-Request': '1', 'Content-Type': 'application/json', Cookie: cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const type = response.headers.get('content-type') ?? '';
    return { status: response.status, data: type.includes('json') ? await response.json() : await response.text(), cookie: response.headers.get('set-cookie')?.split(';')[0] };
  };
  try {
    admin = (await request('/auth/setup', 'POST', { token: readFileSync(portal.tokenPath, 'utf8'), name: '관리자', username: 'admin', email: 'admin@example.test', password: 'test-password-1234' })).cookie;
    const customer = (await request('/customers', 'POST', { name: '고객' })).data.customer;
    const product = await request('/work-products', 'POST', { name: 'GysMONi' });
    assert.equal(product.status, 201);
    const same = await request('/work-products', 'POST', { name: 'GYSMONI' });
    assert.deepEqual([same.status, same.data.product.name], [200, 'GysMONi']);
    assert.equal((await request('/work-products', 'POST', { name: ' ' })).status, 400);

    const fields = { customer_id: customer.id, work_date: '2026-12-24', title: '요약', content: '기록', issue_content: '' };
    assert.equal((await request('/work-logs', 'POST', { ...fields, product: '없는 이름' })).status, 400);
    const plain = (await request('/work-logs', 'POST', { ...fields, product: 'gysmoni' })).data.log;
    assert.deepEqual([plain.product, plain.issue, plain.status, plain.owner, plain.work_type, plain.work_mode], ['GysMONi', 0, 'done', '', null, null]);
    assert.equal((await request('/work-logs', 'POST', { ...fields, product: '제품 없음' })).data.log.product, '제품 없음');

    // 이슈 기록을 적으면 이슈가 되고, 지우면 일반 기록이 된다.
    const noted = (await request('/work-logs/' + plain.id, 'PUT', { ...fields, product: 'GysMONi', issue_content: '증상과 조치', version: plain.version })).data.log;
    assert.equal(noted.issue, 1);
    assert.equal((await request('/work-logs?issue=1')).data.total, 1);
    assert.equal((await request('/work-logs?q=' + encodeURIComponent('증상과'))).data.total, 1);
    assert.equal((await request('/work-logs?product=GysMONi')).data.total, 1);
    assert.equal((await request(`/customers/${customer.id}/history?q=${encodeURIComponent('증상과')}`)).data.entries[0].issue_content, '증상과 조치');
    assert.match((await request('/reports/work-logs.csv')).data, /"GysMONi","요약","기록","이슈","증상과 조치"/);
    const emptied = (await request('/work-logs/' + plain.id, 'PUT', { ...fields, product: 'GysMONi', version: noted.version })).data.log;
    assert.equal(emptied.issue, 0);

    // 예전 기록의 담당자·상태·유형·타입과 장애지원 이슈 표시는 새 화면으로 고쳐도 남는다.
    const old = (await request('/work-logs', 'POST', { customer_id: customer.id, work_date: '2026-10-01', title: '예전', work_type: 'incident', work_mode: 'visit', owner: 'admin', status: 'progress' })).data.log;
    const kept = (await request('/work-logs/' + old.id, 'PUT', { ...fields, title: '예전 수정', product: '', version: old.version })).data.log;
    assert.deepEqual([kept.work_type, kept.work_mode, kept.owner, kept.status, kept.issue, kept.product], ['incident', 'visit', 'admin', 'progress', 1, '']);
    assert.equal((await request('/work-logs?product=none')).data.total, 1);

    // 제품 이름을 목록에서 지워도 기록의 제품은 남고 계속 수정할 수 있다.
    await request('/users', 'POST', { name: '조회자', username: 'viewer', email: 'viewer@example.test', password: 'test-password-1234', role: 'viewer' });
    const viewer = (await request('/auth/login', 'POST', { username: 'viewer', password: 'test-password-1234' })).cookie;
    assert.equal((await request('/work-products/' + product.data.product.id, 'DELETE', undefined, viewer)).status, 403);
    assert.equal((await request('/work-products/' + product.data.product.id, 'DELETE')).status, 200);
    assert.equal((await request('/work-logs/' + plain.id, 'PUT', { ...fields, product: 'GysMONi', version: emptied.version })).data.log.product, 'GysMONi');
  } finally { await new Promise(resolve => server.close(resolve)); portal.db.close(); }
});
