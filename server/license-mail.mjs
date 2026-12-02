import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { transaction } from './db.mjs';

export const LICENSE_MAIL_RECIPIENT='dykim@gracecns.com';
export const LICENSE_MAIL_OFFSETS=[30,15,7,3];
const esc=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const seoulDate=now=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Seoul',year:'numeric',month:'2-digit',day:'2-digit'}).format(now);
const addDays=(day,days)=>new Date(Date.parse(day+'T00:00:00Z')+days*86400000).toISOString().slice(0,10);

export function licenseMailHtml(product,days){
 const notice=days===0?'라이선스 종료일입니다. 유지보수 계약을 확인해 주시기 바랍니다.':`라이선스 종료일이 ${days}일 남았습니다. 유지보수 계약을 진행해 주시기 바랍니다.`;
 const rows=[['고객명',product.customer],['제품명',product.name],['모델',product.model],['버전',product.product_version],['시리얼',product.serial],['라이선스 종료날짜',product.license_end]];
 return `<div style="font-family:'Malgun Gothic',sans-serif;font-size:14px;line-height:1.7;color:#172b29"><p>${notice}</p><table style="border-collapse:collapse">${rows.map(([label,value])=>`<tr><th style="text-align:left;padding:6px 12px;border:1px solid #dce4e1;background:#eef4f1">${esc(label)}</th><td style="padding:6px 12px;border:1px solid #dce4e1">${esc(value||'—')}</td></tr>`).join('')}</table><p style="color:#657573;font-size:12px">DYKIM'S PORTAL 자동 알림</p></div>`;
}

export function initializeLicenseMail(db){
 db.exec(`CREATE TABLE IF NOT EXISTS license_reminders (
  id INTEGER PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  license_end TEXT NOT NULL,
  days_before INTEGER NOT NULL CHECK(days_before BETWEEN 0 AND 365),
  send_on TEXT NOT NULL,
  recipient TEXT NOT NULL,
  subject TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','sent','failed','canceled')),
  error TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, sent_at TEXT,
  UNIQUE(product_id,license_end,days_before)
 );
 CREATE INDEX IF NOT EXISTS license_reminders_status ON license_reminders(status,id);`);
 const schema=db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='license_reminders'").get()?.sql??'';
 if(/CHECK\s*\(\s*days_before\s+IN\s*\(\s*7\s*,\s*3\s*,\s*0\s*\)\s*\)/i.test(schema))transaction(db,()=>{
  db.exec(`CREATE TABLE license_reminders_next (
   id INTEGER PRIMARY KEY,
   product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
   license_end TEXT NOT NULL,
   days_before INTEGER NOT NULL CHECK(days_before BETWEEN 0 AND 365),
   send_on TEXT NOT NULL,
   recipient TEXT NOT NULL,
   subject TEXT NOT NULL,
   status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','sent','failed','canceled')),
   error TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, sent_at TEXT,
   UNIQUE(product_id,license_end,days_before)
  );
  INSERT INTO license_reminders_next SELECT * FROM license_reminders;
  DROP TABLE license_reminders;
  ALTER TABLE license_reminders_next RENAME TO license_reminders;
  CREATE INDEX license_reminders_status ON license_reminders(status,id);`);
 });
}

export function createLicenseMailer({db,dataDir}){
 const outbox=join(dataDir,'mailer','outbox');
 const folder=id=>join(outbox,`license-${id}`);
 const rows=db.prepare('SELECT * FROM license_reminders WHERE product_id=? AND license_end=? ORDER BY days_before DESC');
 for(const reminder of db.prepare("SELECT id FROM license_reminders WHERE status='queued' AND days_before NOT IN (30,15,7,3)").all()){
  const dir=folder(reminder.id),job=join(dir,'job.json');
  if(existsSync(join(dir,'job.sending')))continue;
  if(existsSync(job))try{renameSync(job,join(dir,'job.canceled'));}catch{continue;}
  db.prepare("UPDATE license_reminders SET status='canceled' WHERE id=?").run(reminder.id);
  rmSync(dir,{recursive:true,force:true});
 }
 function remindersFor(product){return product.license_end?rows.all(product.id,product.license_end):[];}
 function writeJob(reminder,product){
  const final=folder(reminder.id);
  if(existsSync(final))return;
  const temp=final+'.tmp';
  mkdirSync(outbox,{recursive:true});rmSync(temp,{recursive:true,force:true});mkdirSync(temp);
  try{
   const job={id:reminder.id,subject:reminder.subject,to:[{email:LICENSE_MAIL_RECIPIENT,name:'김동엽'}],cc:[],html:licenseMailHtml(product,reminder.days_before),attachments:[],read_receipt:false,created_at:new Date().toISOString()};
   writeFileSync(join(temp,'job.json'),JSON.stringify(job));
   renameSync(temp,final);
  }catch(error){rmSync(temp,{recursive:true,force:true});throw error;}
 }
 function poll(){
  if(!db.isOpen)return;
  for(const reminder of db.prepare("SELECT * FROM license_reminders WHERE status='queued'").all()){
   const dir=folder(reminder.id),resultPath=join(dir,'result.json');
   if(!existsSync(resultPath))continue;
   let result;try{result=JSON.parse(readFileSync(resultPath,'utf8').replace(/^\uFEFF/,''));}catch{continue;}
   if(result.ok)db.prepare("UPDATE license_reminders SET status='sent',sent_at=?,error='' WHERE id=?").run(Number.isFinite(Date.parse(result.sent_at))?new Date(result.sent_at).toISOString():new Date().toISOString(),reminder.id);
   else db.prepare("UPDATE license_reminders SET status='failed',error=? WHERE id=?").run(String(result.error??'발송 오류').slice(0,1000),reminder.id);
   rmSync(dir,{recursive:true,force:true});
  }
 }
 function queueDue(now=new Date()){
  if(!db.isOpen)return;
  const today=seoulDate(now),stamp=now.toISOString();
  const candidates=LICENSE_MAIL_OFFSETS.flatMap(days=>db.prepare("SELECT * FROM products WHERE license_end=? AND license_status!='ended'").all(addDays(today,days)).map(product=>({product,days})));
  for(const {product,days} of candidates){
   const subject=`[라이선스 종료 안내] ${product.customer} · ${product.name} (${days}일 전)`.slice(0,240);
   db.prepare('INSERT OR IGNORE INTO license_reminders(product_id,license_end,days_before,send_on,recipient,subject,created_at) VALUES(?,?,?,?,?,?,?)').run(product.id,product.license_end,days,today,LICENSE_MAIL_RECIPIENT,subject,stamp);
   db.prepare("UPDATE license_reminders SET status='queued',error='' WHERE product_id=? AND license_end=? AND days_before=? AND status='canceled'").run(product.id,product.license_end,days);
   const reminder=db.prepare('SELECT * FROM license_reminders WHERE product_id=? AND license_end=? AND days_before=?').get(product.id,product.license_end,days);
   if(reminder.status!=='queued')continue;
   try{writeJob(reminder,product);}catch(error){db.prepare("UPDATE license_reminders SET status='failed',error=? WHERE id=?").run('발송 요청 생성 실패: '+String(error.message).slice(0,900),reminder.id);}
  }
 }
 function productChanged(previous,current){
  if(previous.license_end!==current.license_end||current.license_status==='ended'){
   for(const reminder of db.prepare("SELECT * FROM license_reminders WHERE product_id=? AND status='queued'").all(current.id)){
    const dir=folder(reminder.id),job=join(dir,'job.json');
    if(existsSync(join(dir,'job.sending')))continue;
    if(existsSync(job))try{renameSync(job,join(dir,'job.canceled'));}catch{continue;}
    db.prepare("UPDATE license_reminders SET status='canceled' WHERE id=?").run(reminder.id);
    rmSync(dir,{recursive:true,force:true});
   }
  }
  queueDue();
 }
 function tick(now=new Date()){poll();queueDue(now);}
 return {tick,poll,queueDue,productChanged,remindersFor,paths:{outbox}};
}
