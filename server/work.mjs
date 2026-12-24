import { listing } from './listing.mjs';
import { transaction } from './db.mjs';
import { storeUpload, discardUpload, deleteUploadChunks, getStoredFile, sendStoredFile } from './uploads.mjs';
const fail = (status, message) => Object.assign(new Error(message), { status });
const now = () => new Date().toISOString();
const text = (value, label, max = 200, required = false) => {
  if (value != null && typeof value !== 'string') throw fail(400, `${label} 형식을 확인해 주세요.`);
  const result = (value ?? '').trim();
  if ((required && !result) || result.length > max) throw fail(400, `${label} 항목을 확인해 주세요.`);
  return result;
};
const id = value => {
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) throw fail(400, '식별자를 확인해 주세요.');
  return Number(value);
};
const date = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) throw fail(400, '업무 날짜를 확인해 주세요.');
  return value;
};
const statuses = new Set(['planned', 'progress', 'done', 'hold']);
const workTypes = new Set(['regular', 'incident', 'installation', 'per_call', 'other']);
const workModes = new Set(['remote', 'visit', 'other']);
const issueSql = "COALESCE(w.is_issue,w.work_type='incident',0)";
const HISTORY_LIMIT = 200;
const NO_PRODUCT = '제품 없음';
const workLogColumns = `
    id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id),
    work_date TEXT NOT NULL, title TEXT NOT NULL,
    work_type TEXT CHECK(work_type IN ('regular','incident','installation','per_call','other')),
    work_mode TEXT CHECK(work_mode IN ('remote','visit','other')),
    owner TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK(status IN ('planned','progress','done','hold')),
    content TEXT NOT NULL DEFAULT '', version INTEGER NOT NULL DEFAULT 1,
    created_by INTEGER NOT NULL REFERENCES users(id),
    updated_by INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL`;
export function initializeWork(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS customers (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    contact TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
    active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS work_logs (${workLogColumns});
  CREATE INDEX IF NOT EXISTS work_logs_customer_date ON work_logs(customer_id,work_date DESC);
  CREATE INDEX IF NOT EXISTS work_logs_date ON work_logs(work_date DESC);
  CREATE TABLE IF NOT EXISTS customer_files (
    id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    name TEXT NOT NULL, size INTEGER NOT NULL, bytes BLOB NOT NULL,
    uploaded_by INTEGER NOT NULL REFERENCES users(id), created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS customer_files_customer ON customer_files(customer_id);`);
  let columns = new Set(db.prepare('PRAGMA table_info(work_logs)').all().map(column => column.name));
  if (!columns.has('work_type')) {
    db.exec("ALTER TABLE work_logs ADD COLUMN work_type TEXT CHECK(work_type IN ('regular','incident','installation','per_call','other'))");
    columns = new Set(db.prepare('PRAGMA table_info(work_logs)').all().map(column => column.name));
  }
  const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='work_logs'").get().sql;
  const allowedTypes = schema.match(/work_type\s+TEXT\s+CHECK\s*\(work_type\s+IN\s*\(([^)]*)\)\)/i)?.[1] ?? '';
  if (!allowedTypes.includes("'other'") || allowedTypes.includes("'remote'") || allowedTypes.includes("'visit'")) {
    const oldMode = columns.has('work_mode') ? "COALESCE(work_mode, CASE WHEN work_type IN ('remote','visit') THEN work_type END)" : "CASE WHEN work_type IN ('remote','visit') THEN work_type END";
    transaction(db, () => {
      db.exec(`CREATE TABLE work_logs_updated (${workLogColumns});
        INSERT INTO work_logs_updated(id,customer_id,work_date,title,work_type,work_mode,owner,status,content,version,created_by,updated_by,created_at,updated_at)
        SELECT id,customer_id,work_date,title,CASE WHEN work_type IN ('remote','visit') THEN NULL ELSE work_type END,${oldMode},owner,status,content,version,created_by,updated_by,created_at,updated_at FROM work_logs;
        DROP TABLE work_logs;
        ALTER TABLE work_logs_updated RENAME TO work_logs;
        CREATE INDEX work_logs_customer_date ON work_logs(customer_id,work_date DESC);
        CREATE INDEX work_logs_date ON work_logs(work_date DESC);`);
    });
  } else if (!columns.has('work_mode')) {
    db.exec("ALTER TABLE work_logs ADD COLUMN work_mode TEXT CHECK(work_mode IN ('remote','visit','other'))");
  }
  // 상위 고객(2026-12-24): 한 단계만 묶는다. 값이 없으면 상위 고객이다.
  if (!db.prepare('PRAGMA table_info(customers)').all().some(column => column.name === 'parent_id')) db.exec('ALTER TABLE customers ADD COLUMN parent_id INTEGER REFERENCES customers(id)');
  db.exec('CREATE INDEX IF NOT EXISTS customers_parent ON customers(parent_id)');
  // 단계별 작성(2026-12-24): 제품 이름과 이슈 기록. 제품은 이름 그대로 저장하므로 목록에서 지워도 기존 기록은 바뀌지 않는다. 빈 값은 미지정이다.
  if (!db.prepare('PRAGMA table_info(work_logs)').all().some(column => column.name === 'product')) db.exec("ALTER TABLE work_logs ADD COLUMN product TEXT NOT NULL DEFAULT ''");
  if (!db.prepare('PRAGMA table_info(work_logs)').all().some(column => column.name === 'issue_content')) db.exec("ALTER TABLE work_logs ADD COLUMN issue_content TEXT NOT NULL DEFAULT ''");
  db.exec('CREATE TABLE IF NOT EXISTS work_products (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, created_at TEXT NOT NULL)');
  // 이슈 표시(2026-12-24): NULL이면 업무 유형이 장애지원인지로 판단하고, 0·1이면 사용자가 정한 값을 따른다.
  if (!db.prepare('PRAGMA table_info(work_logs)').all().some(column => column.name === 'is_issue')) db.exec('ALTER TABLE work_logs ADD COLUMN is_issue INTEGER CHECK(is_issue IN (0,1))');
  // 이슈 종료(2026-12-24): 종료 시각이 있으면 이슈 표시는 남기고 첫 화면 공지에서만 내린다.
  if (!db.prepare('PRAGMA table_info(work_logs)').all().some(column => column.name === 'issue_closed_at')) db.exec('ALTER TABLE work_logs ADD COLUMN issue_closed_at TEXT');
  // Make existing installation customers available for work logs without changing installations.
  db.prepare("INSERT OR IGNORE INTO customers(name,created_at,updated_at) SELECT DISTINCT TRIM(customer),MIN(created_at),MAX(updated_at) FROM installations WHERE TRIM(customer)!='' GROUP BY TRIM(customer)").run();
}
export function registerWork(app, { db, requireRole, upload }) {
  const edit = requireRole(['admin', 'editor']);
  const customer = value => {
    const row = db.prepare('SELECT * FROM customers WHERE id=?').get(id(value));
    if (!row) throw fail(404, '고객을 찾을 수 없습니다.');
    return row;
  };
  const log = value => {
    const row = db.prepare(`SELECT w.*,${issueSql} issue,c.name customer_name FROM work_logs w JOIN customers c ON c.id=w.customer_id WHERE w.id=?`).get(id(value));
    if (!row) throw fail(404, '업무일지를 찾을 수 없습니다.');
    return row;
  };
  // 이슈가 아니던 기록을 이슈로 바꾸면 예전 종료 시각을 지워 다시 공지에 올린다.
  const reopenIfNewIssue = original => { if (!original.issue && original.issue_closed_at) db.prepare('UPDATE work_logs SET issue_closed_at=NULL WHERE id=?').run(original.id); };
  const children = (customerId, activeOnly = false) => db.prepare(`SELECT id,name FROM customers WHERE parent_id=? ${activeOnly ? 'AND active=1' : ''} ORDER BY name`).all(customerId);
  // 상위 고객은 한 단계만 허용한다. 값을 보내지 않으면 기존 값을 유지한다.
  const parentOf = (value, current = null) => {
    if (value === undefined) return current?.parent_id ?? null;
    if (value === null || value === '') return null;
    const parent = customer(value);
    if (parent.id === current?.parent_id) return parent.id;
    if (parent.id === current?.id) throw fail(400, '자기 자신을 상위 고객으로 지정할 수 없습니다.');
    if (!parent.active) throw fail(400, '사용하지 않는 고객은 상위 고객으로 지정할 수 없습니다.');
    if (parent.parent_id) throw fail(400, '하위 고객은 상위 고객으로 지정할 수 없습니다.');
    if (current && children(current.id).length) throw fail(400, '하위 고객이 있는 고객은 다른 고객 아래로 묶을 수 없습니다.');
    return parent.id;
  };
  const requireNoChildren = customerId => {
    if (children(customerId, true).length) throw fail(409, '하위 고객이 있습니다. 하위 고객의 상위 고객을 먼저 바꾸거나 삭제해 주세요.');
  };
  const issueValue = (value, existing) => {
    if (value === undefined) return existing;
    if (typeof value !== 'boolean') throw fail(400, '이슈 표시를 확인해 주세요.');
    return Number(value);
  };
  // 담당자·진행 상태·업무 유형·업무 타입은 입력 화면에서 뺐다(2026-12-24). 보내지 않으면 기존 값을 그대로 둔다.
  const optional = (value, existing, allowed, message) => {
    if (value === undefined) return existing;
    if (!allowed.has(value)) throw fail(400, message);
    return value;
  };
  const productValue = (value, existing) => {
    if (value === undefined) return existing;
    const name = text(value, '제품', 150);
    if (name === existing || name === NO_PRODUCT) return name;
    const row = db.prepare('SELECT name FROM work_products WHERE name=?').get(name);
    if (!row) throw fail(400, '제품을 선택해 주세요.');
    return row.name;
  };
  const data = (body, original = null) => {
    const c = customer(body.customer_id);
    if (!c.active && c.id !== original?.customer_id) throw fail(400, '비활성 고객에는 업무일지를 등록할 수 없습니다.');
    const issueContent = body.issue_content === undefined ? original?.issue_content ?? '' : text(body.issue_content, '이슈 기록', 10000);
    // 이슈 기록을 새로 적으면 이슈로, 모두 지우면 일반 기록으로 바꾼다. 그대로면 기존 표시를 유지한다.
    const derivedIssue = issueContent === (original?.issue_content ?? '') ? original?.is_issue ?? null : Number(Boolean(issueContent));
    return {
      customer_id: c.id, work_date: date(body.work_date),
      title: text(body.title, '내용 요약', 150, true),
      work_type: optional(body.work_type, original?.work_type ?? null, workTypes, '업무 유형을 확인해 주세요.'),
      work_mode: optional(body.work_mode, original?.work_mode ?? null, workModes, '업무 타입을 확인해 주세요.'),
      owner: body.owner === undefined ? original?.owner ?? '' : text(body.owner, '담당자', 100),
      status: optional(body.status, original?.status ?? 'done', statuses, '진행 상태를 확인해 주세요.'),
      content: text(body.content, '내용 기록', 10000),
      is_issue: issueValue(body.is_issue, derivedIssue),
      product: productValue(body.product, original?.product ?? ''), issue_content: issueContent
    };
  };
  app.get('/api/customers', (_req, res) => {
    res.json({ customers: db.prepare('SELECT c.*,(SELECT COUNT(*) FROM work_logs w WHERE w.customer_id=c.id) log_count FROM customers c WHERE c.active=1 ORDER BY c.name').all().map(c=>({...c,files:db.prepare('SELECT id,name,size FROM customer_files WHERE customer_id=? ORDER BY id').all(c.id)})) });
  });
  app.post('/api/customers', edit, (req, res) => {
    const name = text(req.body.name, '고객명', 150, true), contact = text(req.body.contact, '연락처', 200), notes = text(req.body.notes, '메모', 2000), stamp = now();
    const existing = db.prepare('SELECT id,active,parent_id FROM customers WHERE name=?').get(name);
    if (existing) {
      if (existing.active) throw fail(409, '이미 등록된 고객입니다.');
      db.prepare('UPDATE customers SET active=1,contact=?,notes=?,parent_id=?,updated_at=? WHERE id=?').run(contact, notes, parentOf(req.body.parent_id, existing), stamp, existing.id);
      return res.json({ customer: customer(existing.id) });
    }
    const result = db.prepare('INSERT INTO customers(name,contact,notes,parent_id,created_at,updated_at) VALUES(?,?,?,?,?,?)').run(name, contact, notes, parentOf(req.body.parent_id), stamp, stamp);
    res.status(201).json({ customer: customer(result.lastInsertRowid) });
  });
  app.put('/api/customers/:id', edit, (req, res) => {
    const c = customer(req.params.id), name = text(req.body.name, '고객명', 150, true), contact = text(req.body.contact, '연락처', 200), notes = text(req.body.notes, '메모', 2000);
    if (typeof req.body.active !== 'boolean') throw fail(400, '사용 여부를 확인해 주세요.');
    if (c.active && !req.body.active) requireNoChildren(c.id);
    db.prepare('UPDATE customers SET name=?,contact=?,notes=?,active=?,parent_id=?,updated_at=? WHERE id=?').run(name, contact, notes, Number(req.body.active), parentOf(req.body.parent_id, c), now(), c.id);
    res.json({ customer: customer(c.id) });
  });
  app.delete('/api/customers/:id', edit, (req, res) => {
    const c = customer(req.params.id);
    requireNoChildren(c.id);
    const linked = db.prepare('SELECT id FROM work_logs WHERE customer_id=? LIMIT 1').get(c.id)
      || db.prepare('SELECT id FROM installations WHERE customer=? COLLATE NOCASE LIMIT 1').get(c.name);
    if (linked) db.prepare('UPDATE customers SET active=0,updated_at=? WHERE id=?').run(now(), c.id);
    else transaction(db,()=>{for(const file of db.prepare('SELECT id FROM customer_files WHERE customer_id=?').all(c.id))deleteUploadChunks(db,'customer_files',file.id);db.prepare('UPDATE customers SET parent_id=NULL WHERE parent_id=?').run(c.id);db.prepare('DELETE FROM customers WHERE id=?').run(c.id);});
    res.json({ ok: true, archived: Boolean(linked) });
  });
  // 고객 히스토리: 업무일지와 설치 정보를 날짜 역순으로 합친다. 상위 고객이면 하위 고객 기록도 함께 보여 준다.
  // 설치 정보는 고객 ID가 없어 고객 이름(영문 대소문자 무시)이 같은 기록을 찾는다.
  app.get('/api/customers/:id/history', (req, res) => {
    const c = customer(req.params.id), ids = JSON.stringify([c.id, ...children(c.id).map(row => row.id)]);
    const kind = req.query.kind || 'all', q = text(req.query.q, '검색어', 200);
    if (!['all', 'issue', 'work', 'installation'].includes(kind)) throw fail(400, '기록 종류를 확인해 주세요.');
    const limit = req.query.limit === undefined ? HISTORY_LIMIT : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 10000) throw fail(400, '표시 건수를 확인해 주세요.');
    const members = 'SELECT id,name FROM customers WHERE id IN (SELECT value FROM json_each(?))';
    const source = `WITH members AS (${members}), entries AS (
      SELECT 'work' kind,w.id,w.work_date entry_date,w.title,w.content body,c.id customer_id,c.name customer_name,'' owner,w.product,w.issue_content,w.issue_closed_at,${issueSql} issue,w.version,NULL product_version,NULL quantity,NULL completed_on,NULL engineer
        FROM work_logs w JOIN members c ON c.id=w.customer_id
      UNION ALL
      SELECT 'installation',i.id,i.installed_on,i.name,i.notes,c.id,c.name,i.contact,'','',NULL,0,i.version,i.product_version,i.quantity,i.completed_on,i.engineer
        FROM installations i JOIN members c ON c.name=TRIM(i.customer) COLLATE NOCASE)`;
    const counts = db.prepare(`${source} SELECT COUNT(*) "all",COALESCE(SUM(issue),0) issue,COALESCE(SUM(kind='work'),0) work,COALESCE(SUM(kind='installation'),0) installation FROM entries`).get(ids);
    const clauses = [], params = [ids];
    if (kind === 'issue') clauses.push('issue=1');
    else if (kind !== 'all') { clauses.push('kind=?'); params.push(kind); }
    if (q) {
      const pattern = '%' + q.replace(/[\\%_]/g, '\\$&') + '%', fields = ['title', 'body', 'product', 'issue_content', 'owner', 'product_version', 'engineer'];
      clauses.push('(' + fields.map(field => `${field} LIKE ? ESCAPE '\\'`).join(' OR ') + ')');
      params.push(...fields.map(() => pattern));
    }
    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
    res.json({
      entries: db.prepare(`${source} SELECT * FROM entries ${where} ORDER BY entry_date DESC,kind DESC,id DESC LIMIT ?`).all(...params, limit),
      total: db.prepare(`${source} SELECT COUNT(*) n FROM entries ${where}`).get(...params).n, counts
    });
  });
  app.post('/api/customers/:id/files',edit,(req,res,next)=>{customer(req.params.id);next();},upload,async(req,res)=>{
    if(!req.file)throw fail(400,'첨부할 파일을 선택해 주세요.');
    try{
      const c=customer(req.params.id);
      const decoded=Buffer.from(req.file.originalname,'latin1').toString('utf8');
      const name=(decoded.includes('\uFFFD')?req.file.originalname:decoded).replace(/[\\/\u0000-\u001f\u007f]/g,'_').slice(0,240);
      if(!name)throw fail(400,'파일 이름을 확인해 주세요.');
      const fileId=await storeUpload(db,'customer_files',req.file,fileId=>{db.prepare('INSERT INTO customer_files(id,customer_id,name,size,bytes,uploaded_by,created_at) VALUES(?,?,?,?,?,?,?)').run(fileId,c.id,name,req.file.size,Buffer.alloc(0),req.user.id,now());return fileId;});
      res.status(201).json({id:fileId});
    }finally{discardUpload(req.file);}
  });
  app.get('/api/customer-files/:id/download',(req,res)=>{const file=getStoredFile(db,'customer_files',id(req.params.id));if(!file)throw fail(404,'첨부파일을 찾을 수 없습니다.');res.set({'Content-Type':'application/octet-stream','Content-Disposition':`attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(file.name)}`});sendStoredFile(db,'customer_files',file,res);});
  app.delete('/api/customer-files/:id',edit,(req,res)=>{const file=getStoredFile(db,'customer_files',id(req.params.id));if(!file)throw fail(404,'첨부파일을 찾을 수 없습니다.');transaction(db,()=>{deleteUploadChunks(db,'customer_files',file.id);db.prepare('DELETE FROM customer_files WHERE id=?').run(file.id);});res.json({ok:true});});
  // 업무일지에서 고르는 제품 이름 목록. 라이선스를 관리하는 제품 관리(products)와는 별개다.
  app.get('/api/work-products', (req, res) => res.json({ products: db.prepare('SELECT id,name FROM work_products ORDER BY name COLLATE NOCASE').all() }));
  app.post('/api/work-products', edit, (req, res) => {
    const name = text(req.body.name, '제품 이름', 150, true);
    if (name === NO_PRODUCT) throw fail(400, '이미 있는 항목입니다.');
    const added = db.prepare('INSERT OR IGNORE INTO work_products(name,created_at) VALUES(?,?)').run(name, now()).changes;
    res.status(added ? 201 : 200).json({ product: db.prepare('SELECT id,name FROM work_products WHERE name=?').get(name) });
  });
  app.delete('/api/work-products/:id', edit, (req, res) => {
    if (!db.prepare('DELETE FROM work_products WHERE id=?').run(id(req.params.id)).changes) throw fail(404, '제품 이름을 찾을 수 없습니다.');
    res.json({ ok: true });
  });
  app.get('/api/work-logs', (req, res) => {
    const clauses = [], params = [], q = text(req.query.q, '검색어', 200);
    if (q) {
      const pattern = '%' + q.replace(/[\\%_]/g, '\\$&') + '%';
      clauses.push("(w.title LIKE ? ESCAPE '\\' OR w.content LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\' OR w.product LIKE ? ESCAPE '\\' OR w.issue_content LIKE ? ESCAPE '\\')");
      params.push(pattern, pattern, pattern, pattern, pattern);
    }
    if (req.query.customer_id) { clauses.push('w.customer_id=?'); params.push(customer(req.query.customer_id).id); }
    if (req.query.status) {
      if (!statuses.has(req.query.status)) throw fail(400, '진행 상태를 확인해 주세요.');
      clauses.push('w.status=?'); params.push(req.query.status);
    }
    if (req.query.work_type) {
      if (!workTypes.has(req.query.work_type)) throw fail(400, '업무 유형을 확인해 주세요.');
      clauses.push('w.work_type=?'); params.push(req.query.work_type);
    }
    if (req.query.work_mode) {
      if (!workModes.has(req.query.work_mode)) throw fail(400, '업무 타입을 확인해 주세요.');
      clauses.push('w.work_mode=?'); params.push(req.query.work_mode);
    }
    if (req.query.product) { clauses.push('w.product=?'); params.push(req.query.product === 'none' ? '' : text(req.query.product, '제품', 150)); }
    if (req.query.issue) { if (req.query.issue !== '1') throw fail(400, '이슈 조건을 확인해 주세요.'); clauses.push(`${issueSql}=1`); }
    if (req.query.from) { clauses.push('w.work_date>=?'); params.push(date(req.query.from)); }
    if (req.query.to) { clauses.push('w.work_date<=?'); params.push(date(req.query.to)); }
    const list = listing(req.query, {work_date:'w.work_date',customer:'c.name COLLATE NOCASE',product:'w.product COLLATE NOCASE',title:'w.title COLLATE NOCASE',work_type:'w.work_type',work_mode:'w.work_mode',owner:'w.owner COLLATE NOCASE',status:'w.status',updated_at:'w.updated_at'}, 'work_date', 'desc', 'w.id');
    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
    const from = `FROM work_logs w JOIN customers c ON c.id=w.customer_id ${where}`;
    res.json({
      logs: db.prepare(`SELECT w.*,${issueSql} issue,c.name customer_name ${from} ORDER BY ${list.orderBy} LIMIT ? OFFSET ?`).all(...params, list.size, (list.page - 1) * list.size),
      total: db.prepare(`SELECT COUNT(*) n ${from}`).get(...params).n, page: list.page, page_size: list.size
    });
  });
  app.get('/api/work-logs/:id', (req, res) => res.json({ log: log(req.params.id) }));
  app.post('/api/work-logs', edit, (req, res) => {
    const values = data(req.body), stamp = now();
    const result = db.prepare('INSERT INTO work_logs(customer_id,work_date,title,work_type,work_mode,owner,status,content,is_issue,product,issue_content,created_by,updated_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(...Object.values(values), req.user.id, req.user.id, stamp, stamp);
    res.status(201).json({ log: log(result.lastInsertRowid) });
  });
  app.put('/api/work-logs/:id', edit, (req, res) => {
    const original = log(req.params.id), values = data(req.body, original);
    if (original.version !== Number(req.body.version)) throw fail(409, '다른 사용자가 수정했습니다. 최신 업무일지를 다시 열어 주세요.');
    db.prepare('UPDATE work_logs SET customer_id=?,work_date=?,title=?,work_type=?,work_mode=?,owner=?,status=?,content=?,is_issue=?,product=?,issue_content=?,version=version+1,updated_by=?,updated_at=? WHERE id=?')
      .run(...Object.values(values), req.user.id, now(), original.id);
    reopenIfNewIssue(original);
    res.json({ log: log(original.id) });
  });
  app.put('/api/work-logs/:id/issue', edit, (req, res) => {
    const original = log(req.params.id);
    if (typeof req.body.is_issue !== 'boolean') throw fail(400, '이슈 표시를 확인해 주세요.');
    if (original.version !== Number(req.body.version)) throw fail(409, '다른 사용자가 수정했습니다. 화면을 새로 고쳐 주세요.');
    db.prepare('UPDATE work_logs SET is_issue=?,version=version+1,updated_by=?,updated_at=? WHERE id=?').run(Number(req.body.is_issue), req.user.id, now(), original.id);
    reopenIfNewIssue(original);
    res.json({ log: log(original.id) });
  });
  app.put('/api/work-logs/:id/issue-closed', edit, (req, res) => {
    const original = log(req.params.id);
    if (typeof req.body.closed !== 'boolean') throw fail(400, '이슈 종료 여부를 확인해 주세요.');
    if (!original.issue) throw fail(400, '이슈로 표시된 기록이 아닙니다.');
    if (original.version !== Number(req.body.version)) throw fail(409, '다른 사용자가 수정했습니다. 화면을 새로 고쳐 주세요.');
    const stamp = now();
    db.prepare('UPDATE work_logs SET issue_closed_at=?,version=version+1,updated_by=?,updated_at=? WHERE id=?').run(req.body.closed ? stamp : null, req.user.id, stamp, original.id);
    res.json({ log: log(original.id) });
  });
  app.delete('/api/work-logs/:id', edit, (req, res) => {
    const row = log(req.params.id);
    db.prepare('DELETE FROM work_logs WHERE id=?').run(row.id);
    res.json({ ok: true });
  });
}
