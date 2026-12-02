import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createPortal } from '../server/app.mjs';
import { createLicenseMailer, initializeLicenseMail, licenseMailHtml, LICENSE_MAIL_RECIPIENT } from '../server/license-mail.mjs';

test('license reminders queue once at 30, 15, 7 and 3 days and track Outlook results',async()=>{
 const origin='http://localhost:3197',dataDir=mkdtempSync(join(tmpdir(),'portal-license-mail-'));
 const portal=createPortal({dataDir,origin});
 const server=portal.app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
 const base='http://127.0.0.1:'+server.address().port;let cookie='';
 async function request(path,method='GET',body){const response=await fetch(base+'/api'+path,{method,headers:{Origin:origin,'X-Portal-Request':'1',Cookie:cookie,'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});return {status:response.status,data:await response.json(),headers:response.headers};}
 try{
  const setup=await request('/auth/setup','POST',{token:readFileSync(portal.tokenPath,'utf8'),name:'관리자',username:'admin',email:'admin@example.test',password:'test-password-1234'});
  assert.equal(setup.status,201);cookie=setup.headers.get('set-cookie').split(';')[0];
  const body={customer:'고객 <A>',name:'방화벽',model:'FG-100',product_version:'7.4',serial:'SN-001',license_start:'2029-01-01',license_end:'2030-01-31',notes:'계약 확인'};
  const created=await request('/products','POST',body);assert.equal(created.status,201,JSON.stringify(created.data));
  const product=created.data.product;
  const ended=await request('/products','POST',{...body,name:'종료된 제품',license_status:'ended'});
  assert.equal(ended.status,201);
  const mailer=portal.licenseMailer;
  mailer.tick(new Date('2030-01-01T03:00:00Z'));
  mailer.tick(new Date('2030-01-01T04:00:00Z'));
  let rows=portal.db.prepare('SELECT * FROM license_reminders ORDER BY id').all();
  assert.equal(rows.length,1);assert.equal(rows[0].days_before,30);
  const firstDir=join(mailer.paths.outbox,`license-${rows[0].id}`);
  const job=JSON.parse(readFileSync(join(firstDir,'job.json'),'utf8'));
  assert.deepEqual(job.to,[{email:LICENSE_MAIL_RECIPIENT,name:'김동엽'}]);
  assert.match(job.html,/라이선스 종료일이 30일 남았습니다/);
  assert.match(job.html,/고객 &lt;A&gt;/);
  assert.doesNotMatch(job.html,/<A>/);
  writeFileSync(join(firstDir,'result.json'),JSON.stringify({ok:true,sent_at:'2030-01-01T03:01:00Z'}));
  mailer.poll();
  assert.equal(portal.db.prepare('SELECT status FROM license_reminders WHERE id=?').get(rows[0].id).status,'sent');
  assert.equal(existsSync(firstDir),false);
  mailer.tick(new Date('2030-01-16T03:00:00Z'));
  mailer.tick(new Date('2030-01-24T03:00:00Z'));
  mailer.tick(new Date('2030-01-28T03:00:00Z'));
  mailer.tick(new Date('2030-01-31T03:00:00Z'));
  rows=portal.db.prepare('SELECT * FROM license_reminders ORDER BY days_before DESC').all();
  assert.deepEqual(rows.map(row=>row.days_before),[30,15,7,3]);
  const lastJob=JSON.parse(readFileSync(join(mailer.paths.outbox,`license-${rows[3].id}`,'job.json'),'utf8'));
  assert.match(lastJob.html,/라이선스 종료일이 3일 남았습니다/);
  assert.match(licenseMailHtml(product,3),/3일 남았습니다/);
  const changed=await request('/products/'+product.id,'PUT',{...body,license_end:'2030-02-01',version:product.version});
  assert.equal(changed.status,200,JSON.stringify(changed.data));
  assert.deepEqual(portal.db.prepare('SELECT status FROM license_reminders ORDER BY days_before DESC').all().map(row=>row.status),['sent','canceled','canceled','canceled']);
  assert.equal((await request('/products/'+product.id)).data.reminders.length,0);
 }finally{await new Promise(resolve=>server.close(resolve));portal.db.close();}
});

test('old reminder table keeps history, permits new offsets, and cancels queued day-of mail',()=>{
 const db=new DatabaseSync(':memory:');
 const dataDir=mkdtempSync(join(tmpdir(),'portal-license-migration-'));
 try{
  db.exec(`PRAGMA foreign_keys=ON;
   CREATE TABLE products(id INTEGER PRIMARY KEY);
   INSERT INTO products(id) VALUES(1);
   CREATE TABLE license_reminders (
    id INTEGER PRIMARY KEY,
    product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    license_end TEXT NOT NULL,
    days_before INTEGER NOT NULL CHECK(days_before IN (7,3,0)),
    send_on TEXT NOT NULL,recipient TEXT NOT NULL,subject TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','sent','failed','canceled')),
    error TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL,sent_at TEXT,
    UNIQUE(product_id,license_end,days_before)
   );
   INSERT INTO license_reminders(id,product_id,license_end,days_before,send_on,recipient,subject,status,created_at)
   VALUES(1,1,'2030-01-31',7,'2030-01-24','dykim@gracecns.com','기존 발송','sent','2030-01-24T00:00:00Z'),
         (2,1,'2030-01-31',0,'2030-01-31','dykim@gracecns.com','기존 당일','queued','2030-01-31T00:00:00Z');`);
  initializeLicenseMail(db);
  db.prepare("INSERT INTO license_reminders(product_id,license_end,days_before,send_on,recipient,subject,created_at) VALUES(1,'2030-01-31',30,'2030-01-01','dykim@gracecns.com','신규 30일','2030-01-01T00:00:00Z')").run();
  db.prepare("INSERT INTO license_reminders(product_id,license_end,days_before,send_on,recipient,subject,created_at) VALUES(1,'2030-01-31',15,'2030-01-16','dykim@gracecns.com','신규 15일','2030-01-16T00:00:00Z')").run();
  const oldJob=join(dataDir,'mailer','outbox','license-2');mkdirSync(oldJob,{recursive:true});writeFileSync(join(oldJob,'job.json'),'{}');
  createLicenseMailer({db,dataDir});
  assert.equal(existsSync(oldJob),false);
  assert.deepEqual(db.prepare('SELECT days_before,status FROM license_reminders ORDER BY days_before DESC').all().map(row=>({...row})),[
   {days_before:30,status:'queued'},{days_before:15,status:'queued'},
   {days_before:7,status:'sent'},{days_before:0,status:'canceled'}
  ]);
  initializeLicenseMail(db);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM license_reminders').get().n,4);
 }finally{db.close();}
});
