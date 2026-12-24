import { extname } from 'node:path';
import { transaction, koreaDate } from './db.mjs';
import { storeUpload, discardUpload, deleteUploadChunks, getStoredFile, sendStoredFile, readStoredFile, uploadHeader } from './uploads.mjs';
import { OFFICE_PREVIEW_EXT, OFFICE_PREVIEW_MAX } from './office-preview.mjs';
import { initializeCategories, registerCategories, categoryInput, categoryDescendants } from './categories.mjs';
import { listing } from './listing.mjs';
import { activityUnread } from './activity.mjs';
const now=()=>new Date().toISOString();
const fail=(status,message)=>Object.assign(new Error(message),{status});
const val=(value,label,max=200,required=false)=>{if(value!=null&&typeof value!=='string')throw fail(400,`${label} 형식을 확인해 주세요.`);const s=(value??'').trim();if(s.length>max||(required&&!s))throw fail(400,`${label} 항목을 확인해 주세요.`);return s;};
const id=v=>{if(!/^\d+$/.test(String(v))||Number(v)<1)throw fail(400,'식별자가 올바르지 않습니다.');return Number(v);};
const date=(v,label='설치일')=>{if(typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(v)||!Number.isFinite(Date.parse(v))||new Date(v).toISOString().slice(0,10)!==v)throw fail(400,`${label}을 확인해 주세요.`);return v;};
function filename(original){const decoded=Buffer.from(original,'latin1').toString('utf8');return val((decoded.includes('\uFFFD')?original:decoded).replace(/[\\/\u0000-\u001f\u007f]/g,'_'),'파일명',240,true);}
function previewType(name,bytes){
  const ext=extname(name).toLowerCase();const b=Buffer.from(bytes);
  if(ext==='.pdf'&&b.subarray(0,5).toString()==='%PDF-')return 'application/pdf';
  if(ext==='.png'&&b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return 'image/png';
  if(['.jpg','.jpeg'].includes(ext)&&b[0]===255&&b[1]===216&&b[2]===255)return 'image/jpeg';
  if(ext==='.gif'&&/^GIF8[79]a/.test(b.subarray(0,6).toString()))return 'image/gif';
  if(ext==='.webp'&&b.subarray(0,4).toString()==='RIFF'&&b.subarray(8,12).toString()==='WEBP')return 'image/webp';
  if(['.txt','.md','.csv','.log'].includes(ext))return 'text/plain; charset=utf-8';
  return null;
}
// 텍스트 미리보기(2026-11-06): 메모장 등에서 UTF-8이 아닌 형식(ANSI=EUC-KR/CP949, 유니코드=UTF-16)으로 저장한 파일도
// 한글이 깨지지 않게 UTF-8로 바꿔 보낸다. UTF-8로 읽을 수 없는 내용은 EUC-KR(CP949)로 읽는다.
export const TEXT_PREVIEW_MAX=10*1024*1024;
export function textPreviewBody(bytes){
  const b=Buffer.from(bytes);
  if(b[0]===0xff&&b[1]===0xfe)return Buffer.from(new TextDecoder('utf-16le').decode(b.subarray(2)),'utf8');
  if(b[0]===0xfe&&b[1]===0xff)return Buffer.from(new TextDecoder('utf-16be').decode(b.subarray(2)),'utf8');
  if(b[0]===0xef&&b[1]===0xbb&&b[2]===0xbf)return b.subarray(3);
  try{new TextDecoder('utf-8',{fatal:true}).decode(b);return b;}catch{return Buffer.from(new TextDecoder('euc-kr').decode(b),'utf8');}
}
export function initializeFeatures(db){
 db.exec(`CREATE TABLE IF NOT EXISTS installations (
 id INTEGER PRIMARY KEY,name TEXT NOT NULL,customer TEXT NOT NULL,location TEXT NOT NULL DEFAULT '',installed_on TEXT NOT NULL,
 completed_on TEXT,quantity INTEGER NOT NULL DEFAULT 1,contact TEXT NOT NULL DEFAULT '',
 engineer TEXT NOT NULL DEFAULT '',product_version TEXT NOT NULL DEFAULT '',status TEXT NOT NULL,notes TEXT NOT NULL DEFAULT '',
 version INTEGER NOT NULL DEFAULT 1,created_by INTEGER NOT NULL REFERENCES users(id),updated_by INTEGER NOT NULL REFERENCES users(id),created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS folders(id INTEGER PRIMARY KEY,parent_id INTEGER REFERENCES folders(id),name TEXT NOT NULL,created_at TEXT NOT NULL);
 CREATE UNIQUE INDEX IF NOT EXISTS folder_unique ON folders(COALESCE(parent_id,0),name);
 CREATE TABLE IF NOT EXISTS manuals(id INTEGER PRIMARY KEY,folder_id INTEGER REFERENCES folders(id),name TEXT NOT NULL,size INTEGER NOT NULL,bytes BLOB NOT NULL,preview_type TEXT,uploaded_by INTEGER NOT NULL REFERENCES users(id),created_at TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS manuals_folder ON manuals(folder_id);
 CREATE TABLE IF NOT EXISTS library_links(id INTEGER PRIMARY KEY,folder_id INTEGER REFERENCES folders(id),name TEXT NOT NULL,url TEXT NOT NULL,created_by INTEGER NOT NULL REFERENCES users(id),created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS library_links_folder ON library_links(folder_id);
 CREATE TABLE IF NOT EXISTS installation_files(id INTEGER PRIMARY KEY,installation_id INTEGER NOT NULL REFERENCES installations(id) ON DELETE CASCADE,name TEXT NOT NULL,size INTEGER NOT NULL,bytes BLOB NOT NULL,preview_type TEXT,uploaded_by INTEGER NOT NULL REFERENCES users(id),created_at TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS installation_files_installation ON installation_files(installation_id);
 PRAGMA user_version=2;`);
 const columns=new Set(db.prepare('PRAGMA table_info(installations)').all().map(column=>column.name));
 if(!columns.has('completed_on'))db.exec('ALTER TABLE installations ADD COLUMN completed_on TEXT');
 if(!columns.has('quantity'))db.exec('ALTER TABLE installations ADD COLUMN quantity INTEGER NOT NULL DEFAULT 1');
 if(!columns.has('contact'))db.exec("ALTER TABLE installations ADD COLUMN contact TEXT NOT NULL DEFAULT ''");
 initializeCategories(db);
}
export function registerFeatures(app,{db,requireRole,upload,officePreview}){
 const edit=requireRole(['admin','editor']);
 registerCategories(app,{db,requireRole});
 const getFolder=value=>{if(value==null||value==='')return null;const folder=db.prepare('SELECT * FROM folders WHERE id=?').get(id(value));if(!folder)throw fail(404,'폴더를 찾을 수 없습니다.');return folder;};
 const documentFolder=value=>getFolder(value);
 const folderName=value=>{const name=val(value,'폴더명',100,true);if(/[\\/\u0000-\u001f\u007f]/.test(name)||['.','..'].includes(name))throw fail(400,'폴더 이름에 경로 문자나 제어 문자를 사용할 수 없습니다.');return name;};
 const installation=value=>{const result=db.prepare('SELECT * FROM installations WHERE id=?').get(id(value));if(!result)throw fail(404,'설치 정보를 찾을 수 없습니다.');return result;};
 function installationData(body){
  if(!['planned','installed','maintenance','closed'].includes(body.status))throw fail(400,'설치 상태를 확인해 주세요.');
  const installed_on=date(body.installed_on,'설치시작일');
  const completed_on=body.completed_on==null||body.completed_on===''?null:date(body.completed_on,'설치종료일');
  if(completed_on&&completed_on<installed_on)throw fail(400,'설치종료일은 설치시작일 이후로 입력해 주세요.');
  const quantity=body.quantity===undefined?1:Number(body.quantity);
  if(body.quantity===''||body.quantity===null||typeof body.quantity==='boolean'||!Number.isInteger(quantity)||quantity<1||quantity>1000000)throw fail(400,'수량은 1~1,000,000 사이의 정수로 입력해 주세요.');
  return {name:val(body.name,'제품명',150,true),customer:val(body.customer,'고객사',150,true),location:val(body.location,'설치 위치'),installed_on,completed_on,quantity,contact:val(body.contact,'담당자'),engineer:val(body.engineer,'설치엔지니어'),product_version:val(body.product_version,'세부내용',500),status:body.status,notes:val(body.notes,'비고',10000),category_id:categoryInput(db,'installations',body.category_id)};
 }
 // 한 장 메모의 글이 있는 줄만 앞에서부터 보여 준다(대시보드용).
 const sheetPreview=(db,userId)=>{const lines=(db.prepare('SELECT body FROM todos WHERE user_id=? AND is_sheet=1').get(userId)?.body??'').split('\n').filter(line=>line.trim());return {lines:lines.slice(0,8).map(line=>line.slice(0,100)),more:Math.max(0,lines.length-8)};};
 app.get('/api/dashboard',(req,res)=>{
   const today=koreaDate();const upcoming=new Date(Date.parse(today+'T00:00:00Z')+7*86400000).toISOString().slice(0,10);
   const weekStart=new Date(Date.parse(today+'T00:00:00Z')-6*86400000).toISOString().slice(0,10);
   res.json({counts:{assets:db.prepare('SELECT COUNT(*) n FROM items').get().n,products:db.prepare('SELECT COUNT(*) n FROM products').get().n,installations:db.prepare('SELECT COUNT(*) n FROM installations').get().n,manuals:db.prepare('SELECT COUNT(*) n FROM manuals').get().n,unread:db.prepare('SELECT COUNT(*) n FROM notifications WHERE user_id=? AND read_at IS NULL').get(req.user.id).n+activityUnread(db,req.user)},deadlines:db.prepare("SELECT id,name,asset_code,due_date,status FROM items WHERE due_date<=? AND status!='retired' ORDER BY due_date,id LIMIT 8").all(upcoming),recent:db.prepare('SELECT id,name,asset_code,updated_at,category FROM items ORDER BY updated_at DESC LIMIT 6').all(),installations:db.prepare('SELECT * FROM installations ORDER BY installed_on DESC,updated_at DESC,id DESC LIMIT 5').all(),recentWork:db.prepare(`SELECT w.id,w.title,w.work_date,w.product,COALESCE(w.is_issue,w.work_type='incident',0) issue,c.name customer_name FROM work_logs w JOIN customers c ON c.id=w.customer_id WHERE w.work_date BETWEEN ? AND ? ORDER BY w.work_date DESC,w.updated_at DESC,w.id DESC LIMIT 7`).all(weekStart,today),openTodos:db.prepare("SELECT id,CASE WHEN lock_hash IS NULL THEN title ELSE '' END title,CASE WHEN lock_hash IS NULL THEN body ELSE '' END body,target_date,lock_hash IS NOT NULL locked FROM todos WHERE user_id=? AND done=0 AND is_sheet=0 AND merged_into IS NULL ORDER BY target_date DESC,updated_at DESC,id DESC LIMIT 10").all(req.user.id),openTodoCount:db.prepare('SELECT COUNT(*) n FROM todos WHERE user_id=? AND done=0 AND is_sheet=0 AND merged_into IS NULL').get(req.user.id).n,todoSheet:sheetPreview(db,req.user.id),recentProjects:db.prepare('SELECT id,name,customer,kind,phase,status,planned_start,planned_end,updated_at FROM projects ORDER BY updated_at DESC,id DESC LIMIT 3').all(),today,weekStart});
 });
 app.get('/api/installations',(req,res)=>{
   const clauses=[],params=[];const q=val(req.query.q,'검색어',200);
   if(q){clauses.push("(name LIKE ? ESCAPE '\\' OR customer LIKE ? ESCAPE '\\' OR product_version LIKE ? ESCAPE '\\' OR contact LIKE ? ESCAPE '\\' OR engineer LIKE ? ESCAPE '\\' OR location LIKE ? ESCAPE '\\')");const p='%'+q.replace(/[\\%_]/g,'\\$&')+'%';params.push(p,p,p,p,p,p);}
   if(req.query.status){clauses.push('status=?');params.push(val(req.query.status,'상태',30));}
   if(req.query.category_id){const ids=categoryDescendants(db,'installations',req.query.category_id);clauses.push(`category_id IN (${ids.map(()=>'?').join(',')})`);params.push(...ids);}
   if(req.query.from){clauses.push('installed_on>=?');params.push(date(req.query.from));}if(req.query.to){clauses.push('installed_on<=?');params.push(date(req.query.to));}
   const list=listing(req.query,{id:'installations.id',customer:'installations.customer COLLATE NOCASE',name:'installations.name COLLATE NOCASE',product_version:'installations.product_version COLLATE NOCASE',quantity:'installations.quantity',installed_on:'installations.installed_on',completed_on:'installations.completed_on',contact:'installations.contact COLLATE NOCASE',engineer:'installations.engineer COLLATE NOCASE',notes:'installations.notes COLLATE NOCASE',updated_at:'installations.updated_at'},'updated_at','desc','installations.id');
   const where=clauses.length?'WHERE '+clauses.join(' AND '):'';
   res.json({installations:db.prepare(`SELECT installations.*,(SELECT COUNT(*) FROM installation_files f WHERE f.installation_id=installations.id) AS file_count FROM installations ${where} ORDER BY ${list.orderBy} LIMIT ? OFFSET ?`).all(...params,list.size,(list.page-1)*list.size),total:db.prepare(`SELECT COUNT(*) n FROM installations ${where}`).get(...params).n,page:list.page,page_size:list.size});
 });
 app.get('/api/installations/:id',(req,res)=>{const record=installation(req.params.id);res.json({installation:record,files:db.prepare('SELECT id,name,size,preview_type,created_at FROM installation_files WHERE installation_id=? ORDER BY id DESC').all(record.id)});});
 app.post('/api/installations',edit,(req,res)=>{const data=installationData(req.body),stamp=now();const result=db.prepare(`INSERT INTO installations(${Object.keys(data).join(',')},created_by,updated_by,created_at,updated_at) VALUES(${Array(Object.keys(data).length+4).fill('?').join(',')})`).run(...Object.values(data),req.user.id,req.user.id,stamp,stamp);db.prepare('INSERT OR IGNORE INTO customers(name,created_at,updated_at) VALUES(?,?,?)').run(data.customer,stamp,stamp);res.status(201).json({installation:installation(result.lastInsertRowid) });});
 app.put('/api/installations/:id',edit,(req,res)=>{const data=installationData(req.body);transaction(db,()=>{const original=installation(req.params.id);if(original.version!==Number(req.body.version))throw fail(409,'다른 사용자가 수정했습니다. 최신 설치 정보를 다시 열어 주세요.');db.prepare(`UPDATE installations SET ${Object.keys(data).map(k=>k+'=?').join(',')},version=version+1,updated_by=?,updated_at=? WHERE id=?`).run(...Object.values(data),req.user.id,now(),original.id);db.prepare('INSERT OR IGNORE INTO customers(name,created_at,updated_at) VALUES(?,?,?)').run(data.customer,now(),now());});res.json({installation:installation(req.params.id)});});
 app.delete('/api/installations/:id',edit,(req,res)=>{const record=installation(req.params.id);transaction(db,()=>{const files=db.prepare('SELECT id FROM installation_files WHERE installation_id=?').all(record.id);for(const file of files)deleteUploadChunks(db,'installation_files',file.id);db.prepare('DELETE FROM installations WHERE id=?').run(record.id);});res.json({ok:true});});
 // 링크와 파일을 한 목록으로 정렬해 돌려준다(2026-11-04): 예전에는 링크를 모두 먼저 놓고 파일을 따로 정렬해서,
 // 등록일순으로 정렬해도 오늘 올린 파일이 링크 아래에 보였다. 폴더는 지금처럼 맨 위에 따로 둔다.
 // 형식 정렬에서 링크는 형식 값이 비어 있어 앞(오름차순)이나 뒤(내림차순)에, 크기 정렬에서는 가장 작은 값으로 다룬다.
 const libraryEntrySort={name:'name COLLATE NOCASE',type:'type_key',size:'size_key',created_at:'created_at'};
 function libraryEntries(folderId,pattern,list,userId){
   const from=`FROM (SELECT 'link' AS kind,l.id,l.folder_id,l.name,l.url,NULL AS size,NULL AS preview_type,l.created_at,u.name AS by_name,'' AS type_key,-1 AS size_key FROM library_links l JOIN users u ON u.id=l.created_by WHERE l.folder_id IS ? AND (l.name LIKE ? ESCAPE '\\' OR l.url LIKE ? ESCAPE '\\')
     UNION ALL SELECT 'file',m.id,m.folder_id,m.name,NULL,m.size,m.preview_type,m.created_at,u.name,lower(substr(m.name,instr(m.name,'.')+1)),m.size FROM manuals m JOIN users u ON u.id=m.uploaded_by WHERE m.folder_id IS ? AND m.name LIKE ? ESCAPE '\\')`;
   const params=[folderId,pattern,pattern,folderId,pattern];
   const entries=db.prepare(`SELECT kind,id,folder_id,name,url,size,preview_type,created_at,by_name ${from} ORDER BY ${libraryEntrySort[list.sort]} ${list.direction.toUpperCase()}, kind DESC, id DESC LIMIT ? OFFSET ?`).all(...params,list.size,(list.page-1)*list.size);
   if(userId){const marks=new Map(db.prepare('SELECT link_id,url,note,updated_at FROM library_link_bookmarks WHERE user_id=?').all(userId).map(b=>[b.link_id,b]));for(const entry of entries)if(entry.kind==='link'&&marks.has(entry.id)){const b=marks.get(entry.id);entry.bookmark={url:b.url,note:b.note,updated_at:b.updated_at};}}
   return {entries,entries_total:db.prepare(`SELECT COUNT(*) n ${from}`).get(...params).n,links_total:db.prepare("SELECT COUNT(*) n FROM library_links WHERE folder_id IS ? AND (name LIKE ? ESCAPE '\\' OR url LIKE ? ESCAPE '\\')").get(folderId,pattern,pattern).n};
 }
 app.get('/api/library',(req,res)=>{
   const folder=getFolder(req.query.folder),folderId=folder?.id??null;
   const breadcrumbs=[];let cursor=folder;while(cursor){breadcrumbs.unshift({id:cursor.id,name:cursor.name});cursor=cursor.parent_id?getFolder(cursor.parent_id):null;}
   const q=val(req.query.q,'검색어',200),pattern='%'+q.replace(/[\\%_]/g,'\\$&')+'%';
   const list=listing(req.query,{name:'m.name COLLATE NOCASE',type:"lower(substr(m.name, instr(m.name,'.')+1))",size:'m.size',created_at:'m.created_at'},'name','asc','m.id');
   const where="folder_id IS ? AND name LIKE ? ESCAPE '\\'";
   // 하위 폴더와 링크도 자료와 같은 정렬을 따른다(형식·크기가 없어 그 열로 정렬하면 이름순). 2026-10-27
   const folderOrder=`${list.sort==='created_at'?'created_at':'name COLLATE NOCASE'} ${list.direction.toUpperCase()}, id DESC`;
   const linkOrder=`${list.sort==='created_at'?'l.created_at':'l.name COLLATE NOCASE'} ${list.direction.toUpperCase()}, l.id DESC`;
   res.json({folder,breadcrumbs,tree:db.prepare('SELECT id,parent_id,name FROM folders ORDER BY name').all(),folders:db.prepare(`SELECT * FROM folders WHERE parent_id IS ? AND name LIKE ? ESCAPE '\\' ORDER BY ${folderOrder}`).all(folderId,pattern),links:db.prepare(`SELECT l.id,l.folder_id,l.name,l.url,l.created_at,u.name AS created_by_name FROM library_links l JOIN users u ON u.id=l.created_by WHERE l.folder_id IS ? AND (l.name LIKE ? ESCAPE '\\' OR l.url LIKE ? ESCAPE '\\') ORDER BY ${linkOrder}`).all(folderId,pattern,pattern),files:db.prepare(`SELECT m.id,m.folder_id,m.name,m.size,m.preview_type,m.created_at,u.name AS uploaded_by_name FROM manuals m JOIN users u ON u.id=m.uploaded_by WHERE ${where.replace('name LIKE','m.name LIKE')} ORDER BY ${list.orderBy} LIMIT ? OFFSET ?`).all(folderId,pattern,list.size,(list.page-1)*list.size),total:db.prepare(`SELECT COUNT(*) n FROM manuals WHERE ${where}`).get(folderId,pattern).n,page:list.page,page_size:list.size,...libraryEntries(folderId,pattern,list,req.user?.id)});
 });
 app.post('/api/folders',edit,(req,res)=>{const parent=getFolder(req.body.parent_id),name=folderName(req.body.name);const result=db.prepare('INSERT INTO folders(parent_id,name,created_at) VALUES(?,?,?)').run(parent?.id??null,name,now());res.status(201).json({id:Number(result.lastInsertRowid)});});
 app.put('/api/folders/:id',edit,(req,res)=>{const folder=getFolder(req.params.id),name=folderName(req.body.name);db.prepare('UPDATE folders SET name=? WHERE id=?').run(name,folder.id);res.json({folder:getFolder(folder.id)});});
 app.put('/api/folders/:id/move',edit,(req,res)=>{
   const folder=getFolder(req.params.id);
   if(!Object.hasOwn(req.body,'parent_id'))throw fail(400,'이동할 위치를 선택해 주세요.');
   const destination=getFolder(req.body.parent_id);
   if(folder.id===destination?.id)throw fail(400,'폴더를 자기 자신 아래로 이동할 수 없습니다.');
   for(let cursor=destination;cursor;cursor=cursor.parent_id?getFolder(cursor.parent_id):null){
     if(cursor.id===folder.id)throw fail(400,'하위 폴더 아래로 이동할 수 없습니다.');
   }
   if(folder.parent_id===destination?.id||(folder.parent_id==null&&destination==null))throw fail(400,'이미 선택한 위치에 있습니다.');
   db.prepare('UPDATE folders SET parent_id=? WHERE id=?').run(destination?.id??null,folder.id);
   res.json({folder:getFolder(folder.id)});
 });
 app.delete('/api/folders/:id',edit,(req,res)=>{const folder=getFolder(req.params.id);if(db.prepare('SELECT id FROM folders WHERE parent_id=? LIMIT 1').get(folder.id)||db.prepare('SELECT id FROM manuals WHERE folder_id=? LIMIT 1').get(folder.id)||db.prepare('SELECT id FROM library_links WHERE folder_id=? LIMIT 1').get(folder.id))throw fail(409,'비어 있는 폴더만 삭제할 수 있습니다.');db.prepare('DELETE FROM folders WHERE id=?').run(folder.id);res.json({ok:true});});
 const installationFile=value=>{const file=getStoredFile(db,'installation_files',id(value));if(!file)throw fail(404,'첨부자료를 찾을 수 없습니다.');return file;};
 app.post('/api/installations/:id/files',edit,(req,res,next)=>{installation(req.params.id);next();},upload,async(req,res)=>{
   if(!req.file)throw fail(400,'첨부할 파일을 선택해 주세요.');
   try {
     const record=installation(req.params.id),name=filename(req.file.originalname),preview=previewType(name,uploadHeader(req.file.path));
     await storeUpload(db,'installation_files',req.file,fileId=>{
       db.prepare('INSERT INTO installation_files(id,installation_id,name,size,bytes,preview_type,uploaded_by,created_at) VALUES(?,?,?,?,?,?,?,?)').run(fileId,record.id,name,req.file.size,Buffer.alloc(0),preview,req.user.id,now());
       db.prepare('UPDATE installations SET version=version+1,updated_by=?,updated_at=? WHERE id=?').run(req.user.id,now(),record.id);
     });
     res.status(201).json({ok:true});
   } finally { discardUpload(req.file); }
 });
 // 미리보기 응답: 텍스트는 UTF-8로 바꿔(textPreviewBody) 보내고, 나머지는 저장된 그대로 보낸다.
 const sendPreview=(scope,file,res)=>{
   res.set({'Content-Type':file.preview_type,'Content-Disposition':`inline; filename="preview${extname(file.name).replace(/[^.a-zA-Z0-9]/g,'')}"`,'Content-Security-Policy':"sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'self'"});
   if(String(file.preview_type).startsWith('text/plain')&&file.size<=TEXT_PREVIEW_MAX){const body=textPreviewBody(readStoredFile(db,scope,file));res.set('Content-Length',String(body.length));return res.end(body);}
   sendStoredFile(db,scope,file,res);
 };
 app.get('/api/installation-files/:id/download',(req,res)=>{const file=installationFile(req.params.id);res.set({'Content-Type':'application/octet-stream','Content-Disposition':`attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(file.name)}`});sendStoredFile(db,'installation_files',file,res);});
 app.get('/api/installation-files/:id/preview',(req,res)=>{const file=installationFile(req.params.id);if(!file.preview_type)throw fail(415,'이 파일은 다운로드하여 확인해 주세요.');sendPreview('installation_files',file,res);});
 app.delete('/api/installation-files/:id',edit,(req,res)=>{const file=installationFile(req.params.id);transaction(db,()=>{deleteUploadChunks(db,'installation_files',file.id);db.prepare('DELETE FROM installation_files WHERE id=?').run(file.id);db.prepare('UPDATE installations SET version=version+1,updated_by=?,updated_at=? WHERE id=?').run(req.user.id,now(),file.parent_id);});res.json({ok:true});});

 // 자료 관리 링크: 웹 주소(http/https)만 저장한다. 주소창의 javascript: 같은 실행형 주소는 받지 않는다.
 const linkUrl=value=>{let text=val(value,'링크 주소',2000,true);if(!/^[a-z][a-z0-9+.-]*:/i.test(text))text='https://'+text;let url;try{url=new URL(text);}catch{throw fail(400,'링크 주소를 확인해 주세요.');}if(!['http:','https:'].includes(url.protocol)||!url.hostname)throw fail(400,'http:// 또는 https:// 로 시작하는 웹 주소만 저장할 수 있습니다.');return url.href;};
 const linkName=(value,url)=>{const name=val(value,'링크 이름',200);if(name)return name;const parsed=new URL(url);return (parsed.hostname+(parsed.pathname==='/'?'':parsed.pathname)).slice(0,200);};
 const libraryLink=value=>{const link=db.prepare('SELECT * FROM library_links WHERE id=?').get(id(value));if(!link)throw fail(404,'링크를 찾을 수 없습니다.');return link;};
 app.post('/api/library-links',edit,(req,res)=>{const folder=documentFolder(req.body.folder_id),url=linkUrl(req.body.url),name=linkName(req.body.name,url),stamp=now();const result=db.prepare('INSERT INTO library_links(folder_id,name,url,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?)').run(folder?.id??null,name,url,req.user.id,stamp,stamp);res.status(201).json({link:libraryLink(result.lastInsertRowid)});});
 app.put('/api/library-links/:id',edit,(req,res)=>{const link=libraryLink(req.params.id),url=req.body.url===undefined?link.url:linkUrl(req.body.url),name=req.body.name===undefined?link.name:linkName(req.body.name,url);const folderId=req.body.folder_id===undefined?link.folder_id:(documentFolder(req.body.folder_id)?.id??null);db.prepare('UPDATE library_links SET name=?,url=?,folder_id=?,updated_at=? WHERE id=?').run(name,url,folderId,now(),link.id);res.json({link:libraryLink(link.id)});});
 // 링크 책갈피(2026-11-05): 링크 문서를 어디까지 읽었는지 사용자마다 따로 기억한다. 외부 사이트의 읽은 위치는 포털이 알 수 없으므로
 // 읽던 페이지 주소(예: 위키독스의 015장 주소)와 메모를 직접 저장하고, 목록의 '이어 읽기'로 그 주소를 연다. 조회자도 자기 책갈피는 쓸 수 있다.
 db.exec(`CREATE TABLE IF NOT EXISTS library_link_bookmarks(user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,link_id INTEGER NOT NULL REFERENCES library_links(id) ON DELETE CASCADE,url TEXT NOT NULL DEFAULT '',note TEXT NOT NULL DEFAULT '',updated_at TEXT NOT NULL,PRIMARY KEY(user_id,link_id))`);
 app.put('/api/library-links/:id/bookmark',(req,res)=>{
   const link=libraryLink(req.params.id),rawUrl=String(req.body?.url??'').trim(),note=val(req.body?.note,'책갈피 메모',200);
   if(!rawUrl&&!note)throw fail(400,'읽던 페이지 주소나 메모 중 하나는 입력해 주세요.');
   const url=rawUrl?linkUrl(rawUrl):'',stamp=now();
   db.prepare('INSERT INTO library_link_bookmarks(user_id,link_id,url,note,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(user_id,link_id) DO UPDATE SET url=excluded.url,note=excluded.note,updated_at=excluded.updated_at').run(req.user.id,link.id,url,note,stamp);
   res.json({bookmark:{url,note,updated_at:stamp}});
 });
 app.delete('/api/library-links/:id/bookmark',(req,res)=>{const link=libraryLink(req.params.id);db.prepare('DELETE FROM library_link_bookmarks WHERE user_id=? AND link_id=?').run(req.user.id,link.id);res.json({ok:true});});
 app.delete('/api/library-links/:id',edit,(req,res)=>{const link=libraryLink(req.params.id);db.prepare('DELETE FROM library_links WHERE id=?').run(link.id);res.json({ok:true,link});});
 app.post('/api/manuals',edit,(req,res,next)=>{documentFolder(req.query.folder);next();},upload,async(req,res)=>{
   if(!req.file)throw fail(400,'등록할 파일을 선택해 주세요.');
   try {
     const folder=documentFolder(req.query.folder),name=filename(req.file.originalname),preview=previewType(name,uploadHeader(req.file.path));
     const fileId=await storeUpload(db,'manuals',req.file,fileId=>{
       // 저장하는 동안 폴더가 삭제되었을 수 있으므로 기록을 만들 때 다시 확인한다.
       const target=documentFolder(folder?.id??'');
       db.prepare('INSERT INTO manuals(id,folder_id,name,size,bytes,preview_type,uploaded_by,created_at) VALUES(?,?,?,?,?,?,?,?)').run(fileId,target?.id??null,name,req.file.size,Buffer.alloc(0),preview,req.user.id,now());
       return fileId;
     });
     res.status(201).json({id:fileId});
   } finally { discardUpload(req.file); }
 });
 const manual=value=>{const file=getStoredFile(db,'manuals',id(value));if(!file)throw fail(404,'자료를 찾을 수 없습니다.');return file;};
 // office_preview: Office 문서(PowerPoint·Word·Excel)면 'ready'(LibreOffice로 PDF 미리보기 가능)·'missing'(LibreOffice 미설치)·'too-large'.
 const officeState=file=>!OFFICE_PREVIEW_EXT.test(file.name)?null:file.size>OFFICE_PREVIEW_MAX?'too-large':officePreview?.available()?'ready':'missing';
 app.get('/api/manuals/:id',(req,res)=>{const file=manual(req.params.id);res.json({file:{id:file.id,folder_id:file.parent_id,name:file.name,size:file.size,preview_type:file.preview_type,created_at:file.created_at,office_preview:officeState(file)}});});
 // Office 문서 미리보기: PDF로 바꿔 보여 준다(처음 한 번만 변환, 이후 저장된 PDF).
 app.get('/api/manuals/:id/office-preview',async(req,res)=>{
   const file=manual(req.params.id),state=officeState(file);
   if(!state)throw fail(415,'PowerPoint·Word·Excel 파일만 이 방식으로 미리볼 수 있습니다.');
   if(state==='too-large')throw fail(413,'파일이 너무 커서(300MB 초과) 미리보기를 만들지 않습니다. 다운로드하여 확인해 주세요.');
   if(state==='missing')throw Object.assign(fail(501,'Office 문서 미리보기를 쓰려면 이 PC에 LibreOffice를 설치해야 합니다.'),{expose:true});
   const pdf=await officePreview.convert({scope:'manuals',file,readSource:()=>readStoredFile(db,'manuals',file)});
   res.set({'Content-Type':'application/pdf','Content-Disposition':'inline; filename="preview.pdf"','Content-Security-Policy':"sandbox; default-src 'none'; frame-ancestors 'self'",'Cache-Control':'private, max-age=0'});
   res.sendFile(pdf);
 });
 app.put('/api/manuals/:id',edit,(req,res)=>{
   const file=manual(req.params.id),name=val(req.body.name===undefined?file.name:req.body.name,'자료명',240,true);
   if(/[\\/\u0000-\u001f\u007f]/.test(name)||['.','..'].includes(name))throw fail(400,'자료 이름에 경로 문자나 제어 문자를 사용할 수 없습니다.');
   if(extname(name).toLowerCase()!==extname(file.name).toLowerCase())throw fail(400,'파일 확장자는 변경할 수 없습니다.');
   const folderId=req.body.folder_id===undefined||String(req.body.folder_id??'')===String(file.parent_id??'')
     ?file.parent_id:(documentFolder(req.body.folder_id)?.id??null);
   db.prepare('UPDATE manuals SET name=?,folder_id=? WHERE id=?').run(name,folderId,file.id);
   res.json({ok:true});
 });
 app.get('/api/manuals/:id/download',(req,res)=>{const file=manual(req.params.id);res.set({'Content-Type':'application/octet-stream','Content-Disposition':`attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(file.name)}`});sendStoredFile(db,'manuals',file,res);});
 app.get('/api/manuals/:id/preview',(req,res)=>{
   const file=manual(req.params.id);if(!file.preview_type)throw fail(415,'이 파일은 다운로드하여 확인해 주세요.');
   sendPreview('manuals',file,res);
 });
 app.delete('/api/manuals/:id',edit,(req,res)=>{const file=manual(req.params.id);transaction(db,()=>{deleteUploadChunks(db,'manuals',file.id);db.prepare('DELETE FROM manuals WHERE id=?').run(file.id);});officePreview?.forget('manuals',file.id);res.json({ok:true});});
}
