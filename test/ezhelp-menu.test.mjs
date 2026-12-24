import test from 'node:test';
import assert from 'node:assert/strict';
import { portalNavHtml } from '../public/portal-layout.js';

const names = new Map([['tools', '외부 연계'], ['ezhelp', '원격 지원'], ['gracecns', 'GRACECNS'], ['settings', '설정']]);
const nav = shown => portalNavHtml({ shown, names, nasLinks: [], admin: false });

test('원격 지원 버튼은 묶음 밖 GRACECNS 왼쪽에 한 번만 나온다', () => {
  const html = nav(['dashboard', 'tools', 'gracecns', 'ezhelp', 'settings']);
  assert.equal(html.split('data-view="ezhelp"').length - 1, 1);
  assert.match(html, /<\/div><button type="button" class="ph-nav-link" data-view="ezhelp"[^>]*>원격 지원 <small>↗<\/small><\/button><button type="button" class="ph-nav-link" data-view="gracecns"/);
});

test('메뉴 표시 설정에서 숨기면 원격 지원 버튼이 나오지 않는다', () => {
  assert.doesNotMatch(nav(['dashboard', 'tools', 'gracecns', 'settings']), /ezhelp/);
});
