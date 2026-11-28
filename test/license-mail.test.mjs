import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPortal } from '../server/app.mjs';
import { licenseMailHtml, LICENSE_MAIL_RECIPIENT } from '../server/license-mail.mjs';

test('license reminders queue once at 7, 3 and 0 days and track Outlook results',async()=>{
 const origin='http://localhost:3197',dataDir=mkdtempSync(join(tmpdir(),'portal-license-mail-'));
 const portal=createPortal({dataDir,origin});
 const server=portal.app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
 const base='http://127.0.0.1:'+server.address().port;let cookie='';
 async function request(path,method='GET',body){const response=await fetch(base+'/api'+path,{method,headers:{Origin:origin,'X-Portal-Request':'1',Cookie:cookie,'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});return {status:response.status,data:await response.json(),headers:response.headers};}
 try{
  const setup=await request('/auth/setup','POST',{token:readFileSync(portal.tokenPath,'utf8'),name:'관리자',username:'admin',email:'admin@example.test',password:'test-password-1234'});
  assert.equal(setup.status,201);cookie=setup.headers.get('set-cookie').split(';')[0];
  const body={customer:'고객 <A>',name:'방화벽',model:'FG-100',product_version:'7.4',serial:'SN-001',license_start:'2029-01-01',license_end:'2030-01-08',notes:'계약 확인'};
  const created=await request('/products','POST',body);assert.equal(created.status,201,JSON.stringify(created.data));
  const product=created.data.product;
  const ended=await request('/products','POST',{...body,name:'종료된 제품',license_status:'ended'});
  assert.equal(ended.status,201);
  const mailer=portal.licenseMailer;
  mailer.tick(new Date('2030-01-01T03:00:00Z'));
  mailer.tick(new Date('2030-01-01T04:00:00Z'));
  let rows=portal.db.prepare('SELECT * FROM license_reminders ORDER BY id').all();
  assert.equal(rows.length,1);assert.equal(rows[0].days_before,7);
  const firstDir=join(mailer.paths.outbox,`license-${rows[0].id}`);
  const job=JSON.parse(readFileSync(join(firstDir,'job.json'),'utf8'));
  assert.deepEqual(job.to,[{email:LICENSE_MAIL_RECIPIENT,name:'김동엽'}]);
  assert.match(job.html,/라이선스 종료일이 7일 남았습니다/);
  assert.match(job.html,/고객 &lt;A&gt;/);
  assert.doesNotMatch(job.html,/<A>/);
  writeFileSync(join(firstDir,'result.json'),JSON.stringify({ok:true,sent_at:'2030-01-01T03:01:00Z'}));
  mailer.poll();
  assert.equal(portal.db.prepare('SELECT status FROM license_reminders WHERE id=?').get(rows[0].id).status,'sent');
  assert.equal(existsSync(firstDir),false);
  mailer.tick(new Date('2030-01-05T03:00:00Z'));
  mailer.tick(new Date('2030-01-08T03:00:00Z'));
  rows=portal.db.prepare('SELECT * FROM license_reminders ORDER BY days_before DESC').all();
  assert.deepEqual(rows.map(row=>row.days_before),[7,3,0]);
  const dayJob=JSON.parse(readFileSync(join(mailer.paths.outbox,`license-${rows[2].id}`,'job.json'),'utf8'));
  assert.match(dayJob.html,/라이선스 종료일입니다\. 유지보수 계약을 확인해 주시기 바랍니다/);
  assert.match(licenseMailHtml(product,3),/3일 남았습니다/);
  const changed=await request('/products/'+product.id,'PUT',{...body,license_end:'2030-02-01',version:product.version});
  assert.equal(changed.status,200,JSON.stringify(changed.data));
  assert.deepEqual(portal.db.prepare('SELECT status FROM license_reminders ORDER BY days_before DESC').all().map(row=>row.status),['sent','canceled','canceled']);
  assert.equal((await request('/products/'+product.id)).data.reminders.length,0);
 }finally{await new Promise(resolve=>server.close(resolve));portal.db.close();}
});
