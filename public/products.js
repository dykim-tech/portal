export function createProducts({api,esc,state,canEdit,openDialog,input,toast,modal}){
 let filters={},page=1;
 const cell=value=>esc(value||'—');
 const licenseLabels={new:'신규',ended:'종료',renewed:'유지보수 연장'};
 async function render(){
  const data=await api('/products?'+new URLSearchParams({...filters,page}));
  if(state.view!=='products')return;
  const choices=data.customers.map(name=>`<option value="${esc(name)}" ${filters.customer===name?'selected':''}>${esc(name)}</option>`).join('');
  const status=[['','전체 상태'],['active','사용 중'],['upcoming','시작 전'],['expired','종료'],['undated','날짜 없음']].map(([value,label])=>`<option value="${value}" ${filters.status===value?'selected':''}>${label}</option>`).join('');
  document.querySelector('#content').innerHTML=`<h1 class="sr-only">제품 관리</h1><section class="panel products-panel"><div class="panel-head"><h2>제품 관리 <small>${data.total}건</small></h2>${canEdit()?'<button class="primary" data-action="product-new">＋ 제품 등록</button>':''}</div><form id="product-filter-form" class="product-filters"><label>검색<input name="q" value="${esc(filters.q??'')}" placeholder="고객명, 제품명, 모델, 버전, 시리얼, 비고"></label><label>고객명<select name="customer"><option value="">전체 고객</option>${choices}</select></label><label>라이선스 상태<select name="status">${status}</select></label><label>종료날짜 시작<input type="date" name="end_from" value="${esc(filters.end_from??'')}"></label><label>종료날짜 끝<input type="date" name="end_to" value="${esc(filters.end_to??'')}"></label><div class="product-filter-actions"><button class="primary">조회</button><button type="button" data-action="product-filter-reset">초기화</button></div></form>${data.products.length?`<div class="table-wrap"><table class="product-table"><thead><tr><th>고객명</th><th>제품명</th><th>모델</th><th>버전</th><th>시리얼</th><th>라이선스 시작날짜</th><th>라이선스 종료날짜</th><th>비고</th><th>관리</th></tr></thead><tbody>${data.products.map(row=>`<tr><td>${cell(row.customer)}</td><td><button type="button" class="link-button" data-action="product-open" data-id="${row.id}">${esc(row.name)}</button></td><td>${cell(row.model)}</td><td>${cell(row.product_version)}</td><td>${cell(row.serial)}</td><td>${cell(row.license_start)}</td><td>${cell(row.license_end)}</td><td class="product-notes-cell" title="${esc(row.notes)}">${cell(row.notes)}</td><td><button type="button" class="small" data-action="product-open" data-id="${row.id}">${canEdit()?'수정':'보기'}</button></td></tr>`).join('')}</tbody></table></div>`:'<div class="empty"><h3>표시할 제품이 없습니다</h3><p>제품을 등록하거나 검색 조건을 바꿔 주세요.</p></div>'}<div class="footer-row"><span>${data.total}건</span><div class="pager"><button class="small" data-action="products-prev" ${page<=1?'disabled':''}>이전</button><span>${page} / ${Math.max(1,Math.ceil(data.total/50))}</span><button class="small" data-action="products-next" ${page*50>=data.total?'disabled':''}>다음</button></div></div></section>`;
  const filterForm=document.querySelector('#product-filter-form');
  filterForm.querySelector('input[name=q]').placeholder='관리번호, 고객명, 제품명, 모델, 버전, 시리얼, 비고';
  filterForm.querySelector('select[name=status]').closest('label').firstChild.textContent='기간 상태';
  filterForm.querySelector('select[name=status]').closest('label').insertAdjacentHTML('beforebegin',`<label>라이선스 상태<select name="license_status"><option value="">전체 상태</option>${Object.entries(licenseLabels).map(([key,label])=>`<option value="${key}" ${filters.license_status===key?'selected':''}>${label}</option>`).join('')}</select></label>`);
  const head=document.querySelector('.products-panel .panel-head'),actions=document.createElement('div');
  actions.className='product-head-actions';head.append(actions);
  const register=head.querySelector('[data-action="product-new"]');if(register)actions.append(register);
  actions.insertAdjacentHTML('afterbegin',`<a class="product-csv-link" href="/api/products/export.csv?${esc(new URLSearchParams(filters).toString())}" download>CSV 다운로드</a>`);
  const table=document.querySelector('.product-table');
  if(table){
   table.tHead.rows[0].insertAdjacentHTML('afterbegin','<th>관리번호</th>');table.tHead.rows[0].cells[7].insertAdjacentHTML('afterend','<th>라이선스 상태</th>');
   const headings=[...table.tHead.rows[0].cells].map(th=>th.textContent.trim());
   [...table.tBodies[0].rows].forEach((tr,index)=>{
    const row=data.products[index],expired=row.license_end&&row.license_end<=data.today;
    const kind=expired?'expired':row.license_end?'active':'undated',label=expired?'종료':row.license_end?'활성화':'날짜 없음';
    const renewed=row.license_status==='renewed'?'<span class="product-renewed-badge">유지보수 연장</span>':'';
    tr.insertCell(0).innerHTML=`<span class="product-number"><span class="product-expiry-badge ${kind}">${label}</span><span>${esc(row.management_no)}</span>${renewed}</span>`;
    tr.insertCell(8).textContent=licenseLabels[row.license_status]??row.license_status;
    [...tr.cells].forEach((td,i)=>td.dataset.label=headings[i]);
   });
  }
 }
 async function dialog(id,renewProductId){
  const detail=id?await api('/products/'+id):null;
  const renewalDetail=renewProductId?await api('/products/'+renewProductId):null;
  const options=!id?(await api('/products/options')).products:[];
  const row=detail?.product??(renewalDetail?{...renewalDetail.product,license_start:'',license_end:'',notes:''}:{customer:'',name:'',model:'',product_version:'',serial:'',license_start:'',license_end:'',notes:'',version:0,license_status:'new'});
  const disabled=canEdit()?'':'disabled';
  openDialog(id?'제품 상세':renewProductId?'유지보수 연장 등록':'제품 등록',`<form id="product-form" data-id="${id??''}" data-version="${row.version}"><div class="form-grid">${input('customer','고객명 *',row.customer,`required maxlength="150" ${disabled}`)}${input('name','제품명 *',row.name,`required maxlength="150" ${disabled}`)}${input('model','모델',row.model,`maxlength="150" ${disabled}`)}${input('product_version','버전',row.product_version,`maxlength="100" ${disabled}`)}${input('serial','시리얼',row.serial,`maxlength="200" ${disabled}`)}${input('license_start','라이선스 시작날짜',row.license_start??'',`type="date" ${disabled}`)}${input('license_end','라이선스 종료날짜',row.license_end??'',`type="date" ${disabled}`)}<label class="full">비고<textarea name="notes" maxlength="10000" ${disabled}>${esc(row.notes)}</textarea></label></div><div class="form-actions"><button type="button" data-action="close">닫기</button>${canEdit()?'<button class="primary">저장</button>':''}</div></form>`);
  const form=modal.querySelector('#product-form');
  form.dataset.currentStatus=row.license_status;
  if(id){form.insertAdjacentHTML('afterbegin',`<p class="product-management-no">관리번호 <strong>${esc(row.management_no)}</strong></p>`);}
  const selectedStatus=renewProductId?'renewed':row.license_status??'new';
  const statusOptions=Object.entries(licenseLabels).map(([value,label])=>`<option value="${value}" ${selectedStatus===value?'selected':''}>${label}</option>`).join('');
  const renewalOptions=options.map(item=>`<option value="${item.id}" ${Number(renewProductId)===item.id?'selected':''}>${esc(item.management_no)} · ${esc(item.customer)} · ${esc(item.name)}</option>`).join('');
  form.querySelector('.form-grid').insertAdjacentHTML('afterbegin',`<label>라이선스 상태<select name="license_status" ${disabled}>${statusOptions}</select></label>${!id?`<label class="product-renewal-picker" ${selectedStatus==='renewed'?'':'hidden'}>연장할 관리번호<select name="renew_product_id" ${selectedStatus==='renewed'?'required':''}><option value="">관리번호 선택</option>${renewalOptions}</select></label>`:''}`);
  if(id&&canEdit())form.querySelector('.form-actions').insertAdjacentHTML('afterbegin',`<button type="button" data-action="product-renew" data-id="${row.id}">유지보수 연장 등록</button>`);
  if(id){
   const statuses={queued:'발송 대기',sent:'발송 완료',failed:'발송 실패',canceled:'취소'};
   modal.querySelector('.dialog-body')?.insertAdjacentHTML('beforeend',`<section class="product-reminders"><h3>라이선스 메일 알림</h3><p>${row.license_status==='ended'?'종료 상태에서는 메일을 발송하지 않습니다.':'종료 7일 전·3일 전·당일에 dykim@gracecns.com으로 보냅니다.'}</p>${row.license_end?`<ul>${[7,3,0].map(days=>{const reminder=detail.reminders?.find(item=>item.days_before===days),label=days===0?'당일':`${days}일 전`;return `<li><strong>${label}</strong><span>${reminder?esc(statuses[reminder.status]??reminder.status):row.license_status==='ended'?'발송 안 함':'예정'}${reminder?.sent_at?` · ${esc(new Date(reminder.sent_at).toLocaleString('ko-KR',{timeZone:'Asia/Seoul'}))}`:''}${reminder?.error?` · ${esc(reminder.error)}`:''}</span></li>`;}).join('')}</ul>`:'<p>라이선스 종료날짜를 입력하면 알림이 예약됩니다.</p>'}</section>`);
   if(detail.history?.length)modal.querySelector('.dialog-body')?.insertAdjacentHTML('beforeend',`<section class="product-reminders"><h3>등록·연장 이력</h3><ul>${detail.history.map(entry=>`<li><strong>${entry.entry_kind==='renewed'?'유지보수 연장':'신규 등록'} ${entry.period_no}차</strong><span>${esc(entry.license_start??'—')} ~ ${esc(entry.license_end??'—')}</span></li>`).join('')}</ul></section>`);
  }
 }
 async function action(name,id){
  if(name==='product-new'){await dialog();return true;}
  if(name==='product-open'){await dialog(id);return true;}
  if(name==='product-renew'){await dialog(null,Number(id));return true;}
  if(name==='product-filter-reset'){filters={};page=1;await render();return true;}
  if(name==='products-prev'||name==='products-next'){page+=name==='products-prev'?-1:1;await render();return true;}
  return false;
 }
 async function change(target){
  const form=target.closest('#product-form');if(!form)return false;
  if(target.name==='license_status'){
   if(form.dataset.id&&target.value==='renewed'&&form.dataset.currentStatus!=='renewed'){await dialog(null,Number(form.dataset.id));return true;}
   const picker=form.querySelector('.product-renewal-picker');if(!picker)return true;
   picker.hidden=target.value!=='renewed';picker.querySelector('select').required=target.value==='renewed';return true;
  }
  if(target.name==='renew_product_id'&&target.value){
   const {product}=await api('/products/'+target.value);
   form.dataset.version=product.version;
   for(const key of ['customer','name','model','product_version','serial'])form.elements[key].value=product[key]??'';
   form.elements.license_start.value='';form.elements.license_end.value='';form.elements.notes.value='';
   return true;
  }
  return false;
 }
 async function submit(form,values){
  if(form.id==='product-filter-form'){if(values.end_from&&values.end_to&&values.end_to<values.end_from)throw new Error('종료날짜 범위를 확인해 주세요.');filters=Object.fromEntries(Object.entries(values).filter(([,value])=>value));page=1;await render();return true;}
  if(form.id!=='product-form')return false;
  if(values.license_start&&values.license_end&&values.license_end<values.license_start)throw new Error('라이선스 종료날짜는 시작날짜 이후여야 합니다.');
  const id=form.dataset.id;
  if(!id&&values.license_status==='renewed'&&!values.renew_product_id)throw new Error('연장할 관리번호를 선택해 주세요.');
  const path=!id&&values.license_status==='renewed'?'/products/renewals':'/products'+(id?'/'+id:'');
  await api(path,{method:id?'PUT':'POST',body:{...values,product_id:values.renew_product_id?Number(values.renew_product_id):undefined,version:Number(form.dataset.version)}});
  modal.close();await render();toast('제품 정보를 저장했습니다.');return true;
 }
 return {render,action,change,submit};
}
