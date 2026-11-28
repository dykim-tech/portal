import { transaction } from './db.mjs';

const fail=(status,message)=>Object.assign(new Error(message),{status});
const id=value=>{if(!/^[1-9]\d*$/.test(String(value))||!Number.isSafeInteger(Number(value)))throw fail(400,'제품 번호를 확인해 주세요.');return Number(value);};
const field=(value,label,max,required=false)=>{if(value!=null&&typeof value!=='string')throw fail(400,`${label} 형식을 확인해 주세요.`);const result=(value??'').trim();if((required&&!result)||result.length>max)throw fail(400,`${label}을 확인해 주세요.`);return result;};
const date=(value,label)=>{if(value==null||value==='')return null;if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value)||!Number.isFinite(Date.parse(value))||new Date(value).toISOString().slice(0,10)!==value)throw fail(400,`${label}을 확인해 주세요.`);return value;};
const columns=['customer','name','model','product_version','serial','license_start','license_end','notes','license_status'];
const statuses=['new','ended','renewed'];
const licenseStatus=value=>{if(!statuses.includes(value))throw fail(400,'라이선스 상태를 확인해 주세요.');return value;};

export function initializeProducts(db){
 db.exec(`CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY,
  customer TEXT NOT NULL, name TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '', product_version TEXT NOT NULL DEFAULT '', serial TEXT NOT NULL DEFAULT '',
  license_start TEXT, license_end TEXT, notes TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER NOT NULL REFERENCES users(id), updated_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
 );
 CREATE INDEX IF NOT EXISTS products_customer_name ON products(customer,name);
 CREATE INDEX IF NOT EXISTS products_license_end ON products(license_end);`);
 const productColumns=new Set(db.prepare('PRAGMA table_info(products)').all().map(row=>row.name));
 if(!productColumns.has('management_no'))db.exec('ALTER TABLE products ADD COLUMN management_no TEXT');
 if(!productColumns.has('license_status'))db.exec("ALTER TABLE products ADD COLUMN license_status TEXT NOT NULL DEFAULT 'new' CHECK(license_status IN ('new','ended','renewed'))");
 db.exec(`CREATE TABLE IF NOT EXISTS product_counters (key TEXT PRIMARY KEY,last INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS product_licenses (
  id INTEGER PRIMARY KEY,product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  period_no INTEGER NOT NULL,entry_kind TEXT NOT NULL CHECK(entry_kind IN ('new','renewed')),
  customer TEXT NOT NULL,name TEXT NOT NULL,model TEXT NOT NULL,product_version TEXT NOT NULL,serial TEXT NOT NULL,
  license_start TEXT,license_end TEXT,notes TEXT NOT NULL DEFAULT '',license_status TEXT NOT NULL,
  created_by INTEGER NOT NULL REFERENCES users(id),created_at TEXT NOT NULL,
  UNIQUE(product_id,period_no)
 );`);
 transaction(db,()=>{
  const all=db.prepare('SELECT * FROM products ORDER BY id').all();
  let last=db.prepare("SELECT last FROM product_counters WHERE key='management'").get()?.last??0;
  for(const product of all){const match=/^GCNS-MA-(\d+)$/.exec(product.management_no??'');if(match)last=Math.max(last,Number(match[1]));}
  for(const product of all)if(!product.management_no){last++;db.prepare('UPDATE products SET management_no=? WHERE id=?').run(`GCNS-MA-${String(last).padStart(3,'0')}`,product.id);}
  db.prepare("INSERT INTO product_counters(key,last) VALUES('management',?) ON CONFLICT(key) DO UPDATE SET last=excluded.last").run(last);
  const insert=db.prepare('INSERT OR IGNORE INTO product_licenses(product_id,period_no,entry_kind,customer,name,model,product_version,serial,license_start,license_end,notes,license_status,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  for(const product of all)insert.run(product.id,1,'new',product.customer,product.name,product.model,product.product_version,product.serial,product.license_start,product.license_end,product.notes,product.license_status,product.created_by,product.created_at);
 });
 db.exec('CREATE UNIQUE INDEX IF NOT EXISTS products_management_no ON products(management_no)');
}

export function registerProducts(app,{db,requireRole,licenseMailer}){
 const edit=requireRole(['admin','editor']);
 const get=value=>{const product=db.prepare('SELECT * FROM products WHERE id=?').get(id(value));if(!product)throw fail(404,'제품을 찾을 수 없습니다.');return product;};
 const input=body=>{
  const values={customer:field(body.customer,'고객명',150,true),name:field(body.name,'제품명',150,true),model:field(body.model,'모델',150),product_version:field(body.product_version,'버전',100),serial:field(body.serial,'시리얼',200),license_start:date(body.license_start,'라이선스 시작날짜'),license_end:date(body.license_end,'라이선스 종료날짜'),notes:field(body.notes,'비고',10000),license_status:licenseStatus(body.license_status??'new')};
  if(values.license_start&&values.license_end&&values.license_end<values.license_start)throw fail(400,'라이선스 종료날짜는 시작날짜 이후여야 합니다.');
  return values;
 };
 const addPeriod=(product,kind,number,userId,stamp)=>db.prepare('INSERT INTO product_licenses(product_id,period_no,entry_kind,customer,name,model,product_version,serial,license_start,license_end,notes,license_status,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(product.id,number,kind,product.customer,product.name,product.model,product.product_version,product.serial,product.license_start,product.license_end,product.notes,product.license_status,userId,stamp);
 const filtered=query=>{
  const clauses=[],params=[];
  const q=field(query.q,'검색어',200),customer=field(query.customer,'고객명',150),status=field(query.status,'기간 상태',20),selectedStatus=field(query.license_status,'라이선스 상태',20);
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Seoul'}).format(new Date());
  if(q){const term='%'+q.replace(/[\\%_]/g,'\\$&')+'%';clauses.push("(management_no LIKE ? ESCAPE '\\' OR customer LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\' OR model LIKE ? ESCAPE '\\' OR product_version LIKE ? ESCAPE '\\' OR serial LIKE ? ESCAPE '\\' OR notes LIKE ? ESCAPE '\\')");params.push(...Array(7).fill(term));}
  if(customer){clauses.push('customer=?');params.push(customer);}
  if(selectedStatus){clauses.push('license_status=?');params.push(licenseStatus(selectedStatus));}
  if(status){if(!['active','expired','upcoming','undated'].includes(status))throw fail(400,'라이선스 상태를 확인해 주세요.');clauses.push(status==='active'?'license_start<=? AND license_end>=?':status==='expired'?'license_end<?':status==='upcoming'?'license_start>?':'license_start IS NULL AND license_end IS NULL');if(status==='active')params.push(today,today);else if(status!=='undated')params.push(today);}
  const endFrom=date(query.end_from,'종료날짜 시작'),endTo=date(query.end_to,'종료날짜 끝');
  if(endFrom&&endTo&&endTo<endFrom)throw fail(400,'종료날짜 범위를 확인해 주세요.');
  if(endFrom){clauses.push('license_end>=?');params.push(endFrom);}
  if(endTo){clauses.push('license_end<=?');params.push(endTo);}
  const where=clauses.length?'WHERE '+clauses.map(c=>'('+c+')').join(' AND '):'';
  return {where,params,today};
 };
 app.get('/api/products',(req,res)=>{
  const {where,params,today}=filtered(req.query),page=req.query.page==null?1:id(req.query.page);
  const total=db.prepare(`SELECT COUNT(*) n FROM products ${where}`).get(...params).n;
  const products=db.prepare(`SELECT * FROM products ${where} ORDER BY updated_at DESC,id DESC LIMIT 50 OFFSET ?`).all(...params,(page-1)*50);
  const customers=db.prepare('SELECT DISTINCT customer FROM products ORDER BY customer COLLATE NOCASE').all().map(row=>row.customer);
  res.json({products,total,page,page_size:50,customers,today});
 });
 const csvCell=value=>{let text=String(value??'');if(/^[\s]*[=+\-@]/.test(text))text="'"+text;return '"'+text.replace(/"/g,'""')+'"';};
 app.get('/api/products/export.csv',(req,res)=>{
  const {where,params,today}=filtered(req.query);
  const products=db.prepare(`SELECT management_no,customer,name,model,product_version,serial,license_start,license_end,license_status,notes FROM products ${where} ORDER BY updated_at DESC,id DESC`).all(...params);
  const labels={new:'신규',ended:'종료',renewed:'유지보수 연장'};
  const headings=['관리번호','만료 상태','고객명','제품명','모델','버전','시리얼','라이선스 시작날짜','라이선스 종료날짜','라이선스 상태','비고'];
  const body=[headings,...products.map(row=>[row.management_no,row.license_end&&row.license_end<=today?'종료':row.license_end?'활성화':'날짜 없음',row.customer,row.name,row.model,row.product_version,row.serial,row.license_start,row.license_end,labels[row.license_status],row.notes])].map(cells=>cells.map(csvCell).join(',')).join('\r\n')+'\r\n';
  res.set({'Content-Type':'text/csv; charset=utf-8','Content-Disposition':`attachment; filename="products-${today}.csv"`});
  res.send('\uFEFF'+body);
 });
 app.get('/api/products/options',(_req,res)=>res.json({products:db.prepare('SELECT id,management_no,customer,name,model,product_version,serial,license_end,version FROM products ORDER BY id').all()}));
 app.get('/api/products/:id',(req,res)=>{const product=get(req.params.id);res.json({product,reminders:licenseMailer.remindersFor(product),history:db.prepare('SELECT * FROM product_licenses WHERE product_id=? ORDER BY period_no DESC').all(product.id)});});
 app.post('/api/products',edit,(req,res)=>{
  const values=input(req.body??{}),stamp=new Date().toISOString();
  if(values.license_status==='renewed')throw fail(400,'유지보수 연장은 기존 관리번호를 선택해 등록해 주세요.');
  const product=transaction(db,()=>{
   const {last}=db.prepare("UPDATE product_counters SET last=last+1 WHERE key='management' RETURNING last").get();
   const managementNo=`GCNS-MA-${String(last).padStart(3,'0')}`;
   const result=db.prepare(`INSERT INTO products(management_no,${columns.join(',')},created_by,updated_by,created_at,updated_at) VALUES(${Array(columns.length+5).fill('?').join(',')})`).run(managementNo,...columns.map(key=>values[key]),req.user.id,req.user.id,stamp,stamp);
   const saved=get(result.lastInsertRowid);addPeriod(saved,'new',1,req.user.id,stamp);return saved;
  });
  licenseMailer.productChanged({license_end:null},product);
  res.status(201).json({product});
 });
 app.post('/api/products/renewals',edit,(req,res)=>{
  const original=get(req.body?.product_id),values=input(req.body??{});
  if(values.license_status!=='renewed')throw fail(400,'유지보수 연장을 선택해 주세요.');
  if(!values.license_start||!values.license_end)throw fail(400,'연장된 라이선스의 시작날짜와 종료날짜를 입력해 주세요.');
  if(original.license_end&&values.license_end<=original.license_end)throw fail(400,'연장 종료날짜는 현재 종료날짜보다 뒤여야 합니다.');
  if(original.version!==Number(req.body.version))throw fail(409,'다른 사용자가 수정했습니다. 관리번호를 다시 선택해 주세요.');
  const stamp=new Date().toISOString();
  const product=transaction(db,()=>{
   db.prepare(`UPDATE products SET ${columns.map(key=>key+'=?').join(',')},version=version+1,updated_by=?,updated_at=? WHERE id=?`).run(...columns.map(key=>values[key]),req.user.id,stamp,original.id);
   const saved=get(original.id),period=db.prepare('SELECT COALESCE(MAX(period_no),0)+1 next FROM product_licenses WHERE product_id=?').get(original.id).next;
   addPeriod(saved,'renewed',period,req.user.id,stamp);return saved;
  });
  licenseMailer.productChanged(original,product);
  res.status(201).json({product});
 });
 app.put('/api/products/:id',edit,(req,res)=>{
  const original=get(req.params.id),values=input(req.body??{});
  if(values.license_status==='renewed'&&original.license_status!=='renewed')throw fail(400,'유지보수 연장은 기존 관리번호를 선택해 새로 등록해 주세요.');
  if(original.version!==Number(req.body.version))throw fail(409,'다른 사용자가 수정했습니다. 최신 제품 정보를 다시 열어 주세요.');
  const product=transaction(db,()=>{
   db.prepare(`UPDATE products SET ${columns.map(key=>key+'=?').join(',')},version=version+1,updated_by=?,updated_at=? WHERE id=?`).run(...columns.map(key=>values[key]),req.user.id,new Date().toISOString(),original.id);
   const saved=get(original.id);
   const current=db.prepare('SELECT id FROM product_licenses WHERE product_id=? ORDER BY period_no DESC LIMIT 1').get(original.id);
   db.prepare('UPDATE product_licenses SET customer=?,name=?,model=?,product_version=?,serial=?,license_start=?,license_end=?,notes=?,license_status=? WHERE id=?').run(saved.customer,saved.name,saved.model,saved.product_version,saved.serial,saved.license_start,saved.license_end,saved.notes,saved.license_status,current.id);
   return saved;
  });
  licenseMailer.productChanged(original,product);
  res.json({product});
 });
}
