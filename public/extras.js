export function createExtras(ctx) {
  const { api, esc, state, features, canEdit, openDialog, input, toast, fmt, pageHead, renderItems, renderInstallations, renderView, modal, listingQuery, decorateListing, decorateBulk } = ctx;
  const cache = { items: [], installations: [] };
  const work = { customer: null, customers: [], products: [], step: 0, reached: 0, page: 1, filters: {}, selected: null, selectedCustomer: null, find: '', history: null, historyKind: 'all', historyQuery: '', historyLimit: 200, historyRequest: 0 };
  const todo = { sheet: null, notes: [], done: [], max: 30000, showDone: false };
  const todoSaves = new WeakMap();
  const lockIcon='<svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true" focusable="false"><rect x="4" y="9" width="12" height="8.5" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M6.8 9V6.6a3.2 3.2 0 0 1 6.4 0V9" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>';
  const report = { from: '', to: '' };
  const levelNames = ['대분류', '중분류', '소분류'];

  async function loadCategories(scope) {
    const result = await api('/categories?scope=' + encodeURIComponent(scope));
    cache[scope] = result.categories;
    return result.categories;
  }
  function categoryPath(scope, id) {
    if (!id) return '미분류';
    const byId = new Map(cache[scope].map(row => [row.id, row]));
    let row = byId.get(Number(id));
    if (!row) return '미분류';
    const parts = [];
    while (row) { parts.unshift(row.name); row = row.parent_id ? byId.get(row.parent_id) : null; }
    return parts.join(' / ');
  }
  function leafSelect(scope, selected, required = false) {
    const rows = cache[scope].filter(row => row.level === 3);
    return `<label class="full">소분류 ${required ? '*' : ''}<select name="category_id" ${required ? 'required' : ''}><option value="">${required ? '소분류를 선택하세요' : '미분류 (기존 자료)'}</option>${rows.map(row => `<option value="${row.id}" ${Number(selected) === row.id ? 'selected' : ''}>${esc(categoryPath(scope, row.id))}</option>`).join('')}</select></label>`;
  }
  function selectedCategory(scope) {
    const value = scope === 'items' ? state.filters.category_id : features.installationFilters.category_id;
    return cache[scope].find(row => row.id === Number(value)) ?? null;
  }
  function categoryPanel(scope) {
    const selected = selectedCategory(scope);
    const title = scope === 'items' ? '자산 분류' : '설치 분류';
    const tree = cache[scope];
    function branch(parent, depth) {
      return tree.filter(row => row.parent_id === parent).map(row =>
        `<button class="category-link ${selected?.id === row.id ? 'selected' : ''}" style="padding-left:${14 + depth * 16}px" data-action="category-select" data-scope="${scope}" data-id="${row.id}"><span class="category-level">${levelNames[depth]}</span>${esc(row.name)}</button>${branch(row.id, depth + 1)}`
      ).join('');
    }
    return `<aside class="classified-sidebar"><div class="category-title">${title}</div><button class="category-link ${!selected ? 'selected' : ''}" data-action="category-select" data-scope="${scope}">전체 보기</button>${branch(null, 0) || '<p class="category-empty">아직 분류가 없습니다.</p>'}${canEdit() ? `<div class="category-actions"><button class="small" data-action="category-new" data-scope="${scope}">＋ 대분류</button>${selected && selected.level < 3 ? `<button class="small" data-action="category-child" data-scope="${scope}" data-id="${selected.id}">＋ ${levelNames[selected.level]}</button>` : ''}${selected ? `<button class="small" data-action="category-rename" data-scope="${scope}" data-id="${selected.id}">이름 변경</button><button class="small danger" data-action="category-delete" data-scope="${scope}" data-id="${selected.id}">분류 삭제</button>` : ''}</div>` : ''}</aside>`;
  }
  function attachCategoryPanel(scope) {
    const section = document.querySelector('#content section.panel');
    if (!section) return;
    const main = document.createElement('div');
    main.className = 'classified-main';
    while (section.firstChild) main.appendChild(section.firstChild);
    section.classList.add('classified-panel');
    section.insertAdjacentHTML('afterbegin', categoryPanel(scope));
    section.appendChild(main);
  }
  async function categoryDialog(scope, parentId = null, existing = null) {
    const parent = parentId ? cache[scope].find(row => row.id === Number(parentId)) : null;
    const label = existing ? '분류 이름 변경' : levelNames[parent ? parent.level : 0] + ' 만들기';
    openDialog(label, `<form id="category-form" data-scope="${scope}" data-id="${existing?.id ?? ''}"><input type="hidden" name="parent_id" value="${parent?.id ?? ''}">${input('name', '분류명 *', existing?.name ?? '', 'required maxlength="100"')}<p class="help-line">${parent ? esc(categoryPath(scope, parent.id)) + ' 아래에 등록합니다.' : '이 메뉴의 최상위 분류로 등록합니다.'}</p><div class="form-actions"><button type="button" data-action="close">취소</button><button class="primary">저장</button></div></form>`);
  }
  // ---- TO-DO 한 장 메모(2026-12-24): 큰 메모 한 장에 할 일을 모두 적는다. 잠긴 메모만 아래에 따로 두고, 완료 기록은 접어 둔다.
  const todoMemo=row=>[row.title,row.body].filter(Boolean).join('\n');
  const todoFiles=files=>files?.length?`<div class="note-files">${files.map(file=>`<div><a href="/api/todo-files/${file.id}/download">${esc(file.name)}</a><button type="button" class="small danger" data-action="todo-file-delete" data-id="${file.id}" aria-label="${esc(file.name)} 삭제">×</button></div>`).join('')}</div>`:'';
  function todoSlip(row){
    const remove=`<button type="button" class="danger" data-action="todo-delete" data-id="${row.id}">삭제</button>`;
    if(row.locked)return `<article class="todo-slip locked" data-todo-id="${row.id}">${lockIcon}<input class="todo-lock-title" data-lock-title="${row.id}" value="${esc(row.lock_title??'')}" maxlength="60" placeholder="잠긴 메모 · 제목 입력" aria-label="잠금 제목 (잠긴 상태에서도 보임)" title="잠긴 상태에서도 보이는 제목입니다. 입력 후 Enter 또는 칸을 벗어나면 저장됩니다." autocomplete="off" spellcheck="false"><span class="todo-slip-actions"><button type="button" data-action="todo-unlock" data-id="${row.id}">잠금 해제</button>${remove}</span></article>`;
    return `<article class="todo-slip" data-todo-id="${row.id}"><textarea class="todo-text" data-todo-field="body" rows="2" aria-label="따로 둔 메모" placeholder="잠가 둘 내용을 적고 잠금을 누르세요" maxlength="6000">${esc(todoMemo(row))}</textarea>${todoFiles(row.files)}<div class="todo-slip-foot"><small class="todo-save-status" aria-live="polite">따로 둔 메모 · 자동 저장</small><span class="todo-slip-actions"><button type="button" data-action="todo-lock" data-id="${row.id}">잠금</button><button type="button" data-action="todo-merge" data-id="${row.id}">위 메모에 합치기</button>${remove}</span></div></article>`;
  }
  function doneRow(row){
    const memo=row.locked?'🔒 '+(row.lock_title||'잠긴 메모'):todoMemo(row),files=(row.files??[]).length;
    return `<button type="button" class="todo-done-row" data-action="todo-open-done" data-id="${row.id}"><span>${esc(row.target_date)}</span><span>${esc(memo.trim()||'내용 없는 메모')}${files?` · 첨부 ${files}개`:''}</span></button>`;
  }
  function openDoneNote(id){
    const row=todo.done.find(item=>item.id===Number(id));
    if(!row)return;
    const remove=`<button type="button" class="danger" data-action="todo-delete" data-id="${row.id}">삭제</button>`;
    if(row.locked){openDialog('완료한 메모',`<div class="todo-expanded"><div class="todo-expanded-date">${esc(row.target_date)} · 완료 · 잠김</div><div class="todo-expanded-text todo-expanded-locked">${lockIcon} ${row.lock_title?`<strong>${esc(row.lock_title)}</strong><br>`:''}잠긴 메모입니다. 잠금을 해제하면 내용이 보입니다.</div><div class="form-actions"><button type="button" data-action="todo-unlock" data-id="${row.id}">잠금 해제</button>${remove}</div></div>`);return;}
    const files=(row.files??[]).map(file=>`<a href="/api/todo-files/${file.id}/download">${esc(file.name)}</a>`).join('');
    openDialog('완료한 메모',`<div class="todo-expanded"><div class="todo-expanded-date">${esc(row.target_date)} · 완료</div><div class="todo-expanded-text">${esc(todoMemo(row))||'내용 없는 메모'}</div>${files?`<div class="todo-expanded-files"><strong>첨부파일</strong>${files}</div>`:''}<div class="form-actions"><button type="button" data-action="todo-merge" data-id="${row.id}">할 일 메모에 다시 붙이기</button>${remove}</div></div>`);
  }
  const todoCardOf=target=>target?.closest?.('.todo-slip,.todo-sheet')??null;
  const isSheet=card=>card.classList.contains('todo-sheet');
  const statusOf=card=>isSheet(card)?card.querySelector('#todo-sheet-status'):card.querySelector('.todo-save-status');
  function fitTodoText(area){if(!area)return;const y=window.scrollY;area.style.height='auto';area.style.height=area.scrollHeight+'px';if(window.scrollY!==y)window.scrollTo(window.scrollX,y);}
  function fitTodoTexts(){document.querySelectorAll('.todo-text').forEach(fitTodoText);}
  function todoSaveState(card){
    let entry=todoSaves.get(card);
    if(!entry){entry={revision:0,savedRevision:0,timer:null,saving:null,conflict:false};todoSaves.set(card,entry);}
    return entry;
  }
  function scheduleTodoSave(card,delay=700){
    const entry=todoSaveState(card);
    clearTimeout(entry.timer);
    entry.timer=setTimeout(()=>flushTodoCard(card).catch(error=>toast(error.message)),delay);
  }
  // 잠금 제목 저장(잠긴 상태에서도 가능): 칸을 벗어나거나 Enter를 누르면 저장한다.
  async function saveLockTitle(target){
    if(!target?.matches?.('input[data-lock-title]'))return false;
    const id=Number(target.dataset.lockTitle),row=todo.notes.find(item=>item.id===id),title=target.value.replace(/\s+/g,' ').trim();
    if((row?.lock_title??'')===title){target.value=title;return true;}
    const result=await api(`/todos/${id}/lock-title`,{method:'PUT',body:{title}});
    if(row)row.lock_title=result.todo.lock_title;target.value=result.todo.lock_title;toast(title?'잠금 제목을 저장했습니다.':'잠금 제목을 지웠습니다.');return true;
  }
  function todoInput(target){
    const card=todoCardOf(target);
    if(!card||!target.matches('[data-todo-field]'))return false;
    fitTodoText(target);
    const entry=todoSaveState(card);entry.revision++;
    if(entry.conflict)return true; // 어느 쪽을 쓸지 고르기 전에는 저장하지 않는다
    statusOf(card).textContent='저장 대기…';
    scheduleTodoSave(card);
    return true;
  }
  async function flushTodoCard(card){
    const entry=todoSaveState(card);
    clearTimeout(entry.timer);entry.timer=null;
    if(entry.saving){await entry.saving;if(entry.revision>entry.savedRevision)return flushTodoCard(card);return;}
    if(entry.revision<=entry.savedRevision)return;
    if(entry.conflict)throw new Error('메모가 다른 창에서도 바뀌었습니다. 메모 아래에서 어느 내용을 쓸지 먼저 골라 주세요.');
    const revision=entry.revision,id=Number(card.dataset.todoId),body=card.querySelector('[data-todo-field="body"]').value,status=statusOf(card);
    status.textContent='저장 중…';
    entry.saving=(async()=>{
      try{
        if(isSheet(card)){todo.sheet.version=(await api('/todo-sheet',{method:'PUT',body:{body,version:todo.sheet.version}})).version;todo.sheet.body=body;}
        else{const row=todo.notes.find(item=>item.id===id);Object.assign(row,(await api('/todos/'+id,{method:'PUT',body:{title:'',body,target_date:row.target_date}})).todo);}
        entry.savedRevision=revision;status.textContent='저장됨';
      }catch(error){
        if(isSheet(card)&&error.status===409){entry.conflict=true;status.innerHTML='다른 창에서 메모가 먼저 바뀌었습니다. <button type="button" data-action="todo-sheet-keep">지금 화면 내용으로 저장</button><button type="button" data-action="todo-sheet-reload">다른 창 내용 불러오기</button>';}
        else status.textContent='저장하지 못했습니다. 내용을 고치면 다시 저장합니다.';
        throw error;
      }finally{entry.saving=null;if(!entry.conflict&&entry.savedRevision===revision&&entry.revision>revision)scheduleTodoSave(card,250);}
    })();
    return entry.saving;
  }
  async function flushTodoCards(){for(const card of document.querySelectorAll('.todo-sheet,.todo-slip:not(.locked)'))await flushTodoCard(card);}
  async function todoBlur(target){
    const card=todoCardOf(target);
    if(!card||!target.matches('[data-todo-field]')||todoSaveState(card).conflict)return false;
    await flushTodoCard(card);return true;
  }
  async function renderTodos({discard=false}={}) {
    if(!discard&&state.view==='todos'&&document.querySelector('.todo-sheet'))await flushTodoCards();
    const result=await api('/todo-sheet');
    if(state.view!=='todos')return;
    Object.assign(todo,result);
    const {sheet,notes,done}=todo;
    document.querySelector('#content').innerHTML=pageHead('PERSONAL NOTES','TO-DO List','할 일을 한 장의 메모에 적습니다.')+`<section class="todo-board" aria-labelledby="todo-heading"><div class="todo-sheet" data-todo-id="${sheet.id}"><span class="todo-pin" aria-hidden="true"></span><h2 id="todo-heading">오늘의 할 일</h2><textarea class="todo-text todo-sheet-body" data-todo-field="body" aria-labelledby="todo-heading" placeholder="여기에 바로 적으세요" maxlength="${todo.max}">${esc(sheet.body)}</textarea>${todoFiles(sheet.files)}${notes.length?`<div class="todo-slips">${notes.map(todoSlip).join('')}</div>`:''}<div class="todo-foot"><span id="todo-sheet-status" class="todo-save-status" aria-live="polite">자동 저장 · 파일을 끌어 놓아 첨부</span><span class="todo-foot-actions"><button type="button" data-action="todo-secret">잠글 메모 추가</button>${done.length?`<button type="button" data-action="todo-done-toggle" aria-expanded="${todo.showDone}">${doneLabel()}</button>`:''}</span></div>${done.length?`<div class="todo-done" id="todo-done"${todo.showDone?'':' hidden'}>${done.map(doneRow).join('')}</div>`:''}</div></section>`;
    fitTodoTexts();
  }
  const doneLabel=()=>todo.showDone?'지난 완료 접기':`지난 완료 ${todo.done.length}건 보기`;
  async function todoFileDrop(card,files){
    if(card.classList.contains('locked'))throw new Error('잠긴 메모에는 파일을 첨부할 수 없습니다. 잠금을 해제해 주세요.');
    await flushTodoCard(card);
    for(const file of files){const body=new FormData();body.append('file',file);await api(`/todos/${card.dataset.todoId}/files`,{method:'POST',body});}
    await renderTodos();toast('메모에 파일을 첨부했습니다.');
  }
  async function customerFileDrop(files){
    if(!work.customer||!canEdit())throw new Error('파일을 첨부할 고객을 먼저 선택해 주세요.');
    for(const file of files){const body=new FormData();body.append('file',file);await api(`/customers/${work.customer}/files`,{method:'POST',body});}
    await renderWork();toast('고객 정보에 파일을 첨부했습니다.');
  }
  // 고객관리 왼쪽 고객 목록 접기/펴기(전체 메뉴와 같은 « » 버튼). 상태는 이 브라우저에 기억한다.
  const workCustomersKey = 'portal-work-customers-collapsed';
  const workCustomersCollapsed = () => { try { return localStorage.getItem(workCustomersKey) === '1'; } catch { return false; } };
  const chevron = side => `<svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true" focusable="false"><path d="${side === 'left' ? 'M10.5 5 5.5 10l5 5M15.5 5l-5 5 5 5' : 'M4.5 5l5 5-5 5M9.5 5l5 5-5 5'}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  function toggleWorkCustomers() {
    const panel = document.querySelector('#content .work-panel'); if (!panel) return;
    const collapsed = !panel.classList.contains('side-collapsed');
    panel.classList.toggle('side-collapsed', collapsed);
    try { localStorage.setItem(workCustomersKey, collapsed ? '1' : '0'); } catch {}
    panel.querySelector(collapsed ? '.side-toggle-open' : '.classified-sidebar .side-toggle')?.focus();
  }
  // 고객관리(2026-12-24): 왼쪽에서 고객을 고르면 고객 정보와 날짜별 히스토리(업무일지·설치 정보)를 한 화면에 보여 준다.
  // '전체 고객'에서는 기존 업무일지 표와 검색 조건을 그대로 쓴다.
  const historyKinds = [['all', '전체'], ['issue', '이슈만'], ['work', '업무일지'], ['installation', '설치 정보']];
  const customerById = id => work.customers.find(c => c.id === Number(id));
  // 상위 고객이 목록에 없으면(숨긴 고객) 하위 고객도 상위처럼 보여 준다.
  const parentCustomer = c => c?.parent_id ? customerById(c.parent_id) : undefined;
  const childCustomers = id => work.customers.filter(c => c.parent_id === id);
  const shortCustomerName = c => { const parent = parentCustomer(c); return parent && c.name.startsWith(parent.name + ' ') ? c.name.slice(parent.name.length + 1) : c.name; };
  const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(new Date());
  const options = (entries, selected) => entries.map(([key, label]) => `<option value="${esc(key)}" ${String(selected ?? '') === String(key) ? 'selected' : ''}>${esc(label)}</option>`).join('');
  // 하위 고객이 있는 고객은 이름 앞의 + / − 로 펼치고 접는다. 다른 고객을 고르면 그 묶음을 한 번 펼치고, 그 뒤 접은 상태는 유지한다.
  const openCustomers = new Set();
  let revealedCustomer = null;
  const customerToggle = c => { const open = openCustomers.has(c.id), label = `${c.name} 하위 고객 ${open ? '접기' : '펼치기'}`; return `<button type="button" class="customer-toggle" data-action="work-customer-expand" data-id="${c.id}" aria-expanded="${open}" aria-label="${esc(label)}" title="${open ? '접기' : '펼치기'}">${open ? '−' : '+'}</button>`; };
  function toggleCustomer(id) {
    openCustomers.has(id) ? openCustomers.delete(id) : openCustomers.add(id);
    const button = document.querySelector(`#work-customers .customer-toggle[data-id="${id}"]`); if (!button) return;
    button.outerHTML = customerToggle(customerById(id));
    filterCustomers();
    document.querySelector(`#work-customers .customer-toggle[data-id="${id}"]`).focus({ preventScroll: true });
  }
  function customerSidebar() {
    const selected = customerById(work.customer);
    if (revealedCustomer !== work.customer) { revealedCustomer = work.customer; if (selected) openCustomers.add((parentCustomer(selected) ?? selected).id); }
    const link = (c, child, hidden, count, label) => `<button class="category-link ${child ? 'customer-child' : ''} ${selected?.id === c.id ? 'selected' : ''}" data-action="work-customer" data-id="${c.id}" data-find="${esc(c.name.toLowerCase())}" ${child ? `data-parent="${c.parent_id}"` : ''} ${hidden ? 'hidden' : ''}>${esc(label)} <small>${count}건</small></button>`;
    const rows = work.customers.filter(c => !parentCustomer(c)).map(c => {
      const kids = childCustomers(c.id), count = kids.reduce((sum, kid) => sum + kid.log_count, c.log_count);
      return `<div class="customer-row">${kids.length ? customerToggle(c) : ''}${link(c, false, false, count, c.name)}</div>` + kids.map(kid => link(kid, true, !openCustomers.has(c.id), kid.log_count, shortCustomerName(kid))).join('');
    }).join('');
    return `<aside class="classified-sidebar" id="work-customers"><div class="category-title side-title"><span>고객</span><button type="button" class="side-toggle" data-action="work-customers-toggle" aria-controls="work-customers" aria-expanded="true" aria-label="고객 목록 접기" title="고객 목록 접기">${chevron('left')}</button></div><input type="search" id="customer-find" class="customer-find" placeholder="고객 찾기" aria-label="고객 찾기" value="${esc(work.find)}"><button class="category-link ${work.customer === null ? 'selected' : ''}" data-action="work-customer">전체 고객</button>${rows}${canEdit() && work.customer ? `<div class="category-actions"><button class="small" data-action="customer-edit" data-id="${work.customer}">고객 정보 수정</button><button class="small danger" data-action="customer-delete" data-id="${work.customer}">고객 삭제</button></div>` : ''}</aside>`;
  }
  // 찾는 동안에는 이름이 맞는 고객과 그 상위 고객을 보이고, 비우면 + 로 펼친 고객의 하위만 보인다.
  function filterCustomers() {
    const box = document.querySelector('#customer-find'); if (!box) return;
    work.find = box.value;
    const q = box.value.trim().toLowerCase();
    document.querySelector('#work-customers').classList.toggle('finding', Boolean(q));
    const buttons = [...document.querySelectorAll('#work-customers .category-link[data-id]')];
    const matched = new Set(buttons.filter(button => button.dataset.find.includes(q)).map(button => button.dataset.id));
    for (const button of buttons) {
      const { id, parent } = button.dataset, row = button.closest('.bulk-sidebar-row');
      (row ?? button).hidden = q ? !(matched.has(id) || (parent ? matched.has(parent) : buttons.some(other => other.dataset.parent === id && matched.has(other.dataset.id)))) : !row && Boolean(parent) && !openCustomers.has(Number(parent));
    }
  }
  function customerDetail(c) {
    return `<section class="customer-detail" aria-label="고객 정보"><div><strong>고객 정보</strong><p>${c.notes ? esc(c.notes) : '등록된 메모가 없습니다.'}</p>${c.contact ? `<small>연락처: ${esc(c.contact)}</small>` : ''}</div><div class="customer-files" data-customer-drop="${c.id}"><strong>첨부파일 · 여기에 파일을 끌어 놓으세요</strong>${(c.files ?? []).map(file => `<div><a href="/api/customer-files/${file.id}/download">${esc(file.name)}</a>${canEdit() ? `<button type="button" class="small danger" data-action="customer-file-delete" data-id="${file.id}">삭제</button>` : ''}</div>`).join('')}</div></section>`;
  }
  function historyEntry(row, selected) {
    const where = row.customer_id === selected.id ? '' : shortCustomerName(customerById(row.customer_id) ?? { name: row.customer_name });
    const installation = row.kind === 'installation';
    const meta = installation
      ? [where, row.product_version, `수량 ${row.quantity}`, row.completed_on && `종료 ${row.completed_on}`, row.engineer && `설치엔지니어 ${row.engineer}`, row.owner && `담당자 ${row.owner}`]
      : [where, row.product || '제품 미지정'];
    const tools = !installation && canEdit() ? `<div class="history-tools"><button type="button" class="link-button" data-action="history-issue" data-id="${row.id}">${row.issue ? '이슈 표시 해제' : '이슈로 표시'}</button>${row.issue ? `<button type="button" class="link-button" data-action="history-issue-closed" data-id="${row.id}">${row.issue_closed_at ? '이슈 다시 열기' : '이슈 종료'}</button>` : ''}<button type="button" class="link-button" data-action="work-log" data-id="${row.id}">수정</button><button type="button" class="link-button history-delete" data-action="work-delete" data-id="${row.id}">삭제</button></div>` : '';
    return `<article class="history-entry"><div class="history-title">${row.issue ? `<span class="history-issue${row.issue_closed_at ? ' closed' : ''}">${row.issue_closed_at ? '종료된 이슈' : '이슈'}</span>` : ''}${installation ? '<span class="badge">설치</span>' : ''}<button type="button" class="link-button" data-action="${installation ? 'installation' : 'work-log'}" data-id="${row.id}">${esc(row.title)}</button></div><p class="history-meta">${meta.filter(Boolean).map(esc).join(' · ')}</p>${row.body ? `<p class="history-body">${esc(row.body)}</p>` : ''}${row.issue_content ? `<div class="history-issue-note"><strong>이슈 기록</strong><p class="history-body">${esc(row.issue_content)}</p></div>` : ''}${tools}</article>`;
  }
  function historyMarkup(selected) {
    const { entries, total, counts } = work.history, days = new Map();
    for (const row of entries) { if (!days.has(row.entry_date)) days.set(row.entry_date, []); days.get(row.entry_date).push(row); }
    const tabs = historyKinds.map(([key, label]) => `<button type="button" class="small ${work.historyKind === key ? 'primary' : ''}" aria-pressed="${work.historyKind === key}" data-action="history-kind" data-id="${key}">${label} ${counts[key]}</button>`).join('');
    const list = [...days].map(([date, rows]) => `<section class="history-day"><h3>${esc(date)}</h3><div>${rows.map(row => historyEntry(row, selected)).join('')}</div></section>`).join('');
    const empty = counts.all ? '<h3>조건에 맞는 기록이 없습니다</h3><p>다른 종류를 고르거나 검색어를 바꿔 보세요.</p>' : '<h3>아직 기록이 없습니다</h3><p>업무일지를 추가하거나 설치 정보를 등록하면 여기에 날짜별로 표시됩니다.</p>';
    return `<div class="history-head"><h2>히스토리</h2><div class="history-tabs">${tabs}</div></div><form id="history-filter" class="history-filter"><input type="search" name="q" aria-label="히스토리 검색" placeholder="요약, 내용, 제품, 이슈" maxlength="200" value="${esc(work.historyQuery)}"><button class="small">찾기</button></form>${list || `<div class="empty">${empty}</div>`}${total > entries.length ? `<div class="footer-row"><span>${total}건 중 ${entries.length}건 표시</span><button type="button" class="small" data-action="history-more">더 보기</button></div>` : ''}`;
  }
  const loadHistory = () => api(`/customers/${work.customer}/history?` + new URLSearchParams({ kind: work.historyKind, q: work.historyQuery, limit: work.historyLimit }));
  // 작성 중인 입력을 지우지 않도록 히스토리 목록만 다시 그린다.
  async function refreshHistory() {
    const id = work.customer, request = ++work.historyRequest, history = await loadHistory();
    const box = document.querySelector('#customer-history');
    if (state.view !== 'work' || work.customer !== id || request !== work.historyRequest || !box) return;
    work.history = history;
    box.innerHTML = historyMarkup(customerById(id));
  }
  function resetHistory() { work.historyKind = 'all'; work.historyQuery = ''; work.historyLimit = 200; }
  function renderCustomer(selected) {
    const parent = parentCustomer(selected), root = parent ?? selected, kids = childCustomers(root.id);
    const picker = kids.length ? `<label class="customer-target">하위 고객<select id="customer-target">${options([[root.id, `${root.name} 전체 (하위 기록 모두)`], ...kids.map(kid => [kid.id, shortCustomerName(kid)])], selected.id)}</select></label>` : '';
    document.querySelector('#content').innerHTML =
      pageHead('CUSTOMERS', '고객관리', '고객별 작업과 이슈 이력을 날짜별로 확인하세요.', canEdit() ? '<div class="head-actions"><button data-action="customer-new">＋ 고객 등록</button><button class="primary" data-action="work-new">＋ 기록 추가</button></div>' : '') +
      `<section class="panel classified-panel work-panel ${workCustomersCollapsed() ? 'side-collapsed' : ''}">${customerSidebar()}<div class="classified-main"><div class="panel-head"><h2><button type="button" class="side-toggle side-toggle-open" data-action="work-customers-toggle" aria-controls="work-customers" aria-expanded="false" aria-label="고객 목록 펴기" title="고객 목록 펴기">${chevron('right')}</button>${esc(selected.name)}</h2></div>${customerDetail(selected)}${picker}<div id="customer-history" class="customer-history">${historyMarkup(selected)}</div></div></section>`;
    document.querySelector('#customer-target')?.addEventListener('change', event => { work.customer = Number(event.target.value); resetHistory(); renderWork().catch(error => toast(error.message)); });
  }
  async function renderWork() {
    const id = work.customer, request = ++work.historyRequest;
    let customers, result, history, products;
    if (id === null) [customers, result, products] = await Promise.all([api('/customers'), api('/work-logs?' + new URLSearchParams({ ...work.filters, customer_id: '', ...listingQuery('work', work.page) })), api('/work-products')]);
    else [customers, history] = await Promise.all([api('/customers'), loadHistory()]);
    if (state.view !== 'work' || request !== work.historyRequest) return;
    work.customers = customers.customers;
    if (products) work.products = products.products;
    if (id !== null) {
      const selected = customerById(id);
      if (!selected) { work.customer = null; return renderWork(); } // 다른 화면에서 숨긴 고객
      work.history = history;
      renderCustomer(selected);
      decorateBulk?.();
    } else renderWorkList(result);
    const find = document.querySelector('#customer-find');
    if (find) { find.addEventListener('input', filterCustomers); if (work.find) filterCustomers(); }
  }
  function renderWorkList(result) {
    const f = work.filters;
    document.querySelector('#content').innerHTML =
      pageHead('CUSTOMERS', '고객관리', '고객별 작업과 이슈 이력을 날짜별로 확인하세요.',
        canEdit() ? '<div class="head-actions"><button data-action="customer-new">＋ 고객 등록</button><button class="primary" data-action="work-new">＋ 업무일지 작성</button></div>' : '') +
      `<section class="panel classified-panel work-panel ${workCustomersCollapsed() ? 'side-collapsed' : ''}">${customerSidebar()}<div class="classified-main"><div class="panel-head"><h2><button type="button" class="side-toggle side-toggle-open" data-action="work-customers-toggle" aria-controls="work-customers" aria-expanded="false" aria-label="고객 목록 펴기" title="고객 목록 펴기">${chevron('right')}</button>업무일지 <small>${result.total}건</small></h2></div><form id="work-filter" class="filters"><label>검색<input name="q" placeholder="고객, 제품, 요약, 내용, 이슈" value="${esc(f.q)}"></label><label>제품<select name="product">${options([['', '모든 제품'], ...productNames(f.product === 'none' ? '' : f.product).map(name => [name, name]), ['none', '미지정']], f.product)}</select></label><label>이슈<select name="issue">${options([['', '전체'], ['1', '이슈만']], f.issue)}</select></label><label>시작일<input name="from" type="date" value="${esc(f.from)}"></label><label>종료일<input name="to" type="date" value="${esc(f.to)}"></label><button class="primary">조회</button><button type="button" data-action="work-reset">초기화</button></form>${result.logs.length ? `<div class="table-wrap"><table><thead><tr><th>업무일</th><th>고객</th><th>제품</th><th>내용 요약</th><th>최근 수정</th><th>관리</th></tr></thead><tbody>${result.logs.map(row => `<tr><td>${esc(row.work_date)}</td><td>${esc(row.customer_name)}</td><td>${esc(row.product) || '미지정'}</td><td>${row.issue ? '<span class="history-issue">이슈</span> ' : ''}<button class="link-button" data-action="work-log" data-id="${row.id}">${esc(row.title)}</button></td><td>${fmt(row.updated_at)}</td><td>${canEdit() ? `<button class="small danger" data-action="work-delete" data-id="${row.id}">삭제</button>` : ''}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty"><h3>표시할 업무일지가 없습니다</h3><p>고객을 선택해 업무 내용을 등록하거나 검색 조건을 바꿔 보세요.</p></div>'}<div class="footer-row"><span>${result.total}건</span><div class="pager"><button class="small" data-action="work-prev" ${work.page <= 1 ? 'disabled' : ''}>이전</button><span>${work.page} / ${Math.max(1, Math.ceil(result.total / 25))}</span><button class="small" data-action="work-next" ${work.page >= Math.ceil(result.total / 25) ? 'disabled' : ''}>다음</button></div></div></div></section>`;
    decorateListing('work', result.total, result.page);
  }
  function customerDialog(id) {
    const c = work.customers.find(row => row.id === Number(id)) ?? { active: true };
    work.selectedCustomer = c;
    const hasChildren = Boolean(id) && childCustomers(c.id).length > 0;
    const parents = work.customers.filter(row => !row.parent_id && row.id !== c.id);
    const parentField = `<label class="full">상위 고객<select name="parent_id" ${hasChildren ? 'disabled' : ''}>${options([['', '없음 (상위 고객)'], ...parents.map(row => [row.id, row.name])], c.parent_id)}</select>${hasChildren ? '<small>하위 고객이 있어 다른 고객 아래로 묶을 수 없습니다.</small>' : ''}</label>`;
    openDialog(id ? '고객 정보 수정' : '고객 등록', `<form id="customer-form"><div class="form-grid">${input('name', '고객명 *', c.name, 'required maxlength="150"')}${input('contact', '연락처', c.contact, 'maxlength="200"')}${parentField}<label class="full">메모<textarea name="notes" maxlength="2000">${esc(c.notes)}</textarea></label>${id ? `<label class="checkbox-line full"><input name="active" type="checkbox" ${c.active ? 'checked' : ''}>사용 중</label>` : ''}</div><div class="form-actions"><button type="button" data-action="close">취소</button><button class="primary">저장</button></div></form>`);
  }
  // 업무일지 단계별 작성(2026-12-24): 고객 > 업무일 > 제품 > 내용 요약 > 내용 기록 > 이슈 기록 순서로 왼쪽에서 오른쪽으로 책장을 넘기듯 진행한다.
  const workSteps = ['고객', '업무일', '제품', '내용 요약', '내용 기록', '이슈 기록'];
  const workFields = ['customer_id', 'work_date', 'product', 'title', 'content', 'issue_content'];
  const noProduct = '제품 없음';
  const WORK_SPINE = 46; // 쌓인 페이지 한 장이 보이는 너비(px)
  // 목록에서 지운 제품이라도 그 기록에 저장된 이름은 계속 고를 수 있게 한다.
  const productNames = current => { const names = [noProduct, ...work.products.map(row => row.name)]; return current && !names.includes(current) ? [...names, current] : names; };
  const newProduct = '__new__';
  const productOptions = current => options([['', work.selected?.id && !work.selected.product ? '미지정' : '제품을 선택하세요'], [newProduct, '+ 새 제품 추가'], ...productNames(current).map(name => [name, name])], current);
  const dayBefore = days => { const day = new Date(today() + 'T00:00:00Z'); day.setUTCDate(day.getUTCDate() - days); return day.toISOString().slice(0, 10); };
  function productManager() {
    return work.products.length ? work.products.map(row => `<li><span>${esc(row.name)}</span><button type="button" class="small danger" data-action="work-product-delete" data-id="${row.id}" aria-label="${esc(row.name)} 목록에서 삭제">삭제</button></li>`).join('') : '<li>등록된 제품 이름이 없습니다.</li>';
  }
  function workView(row) {
    const line = (label, value) => `<div><dt>${label}</dt><dd class="history-body">${esc(value)}</dd></div>`;
    return `<dl class="work-view">${line('고객', row.customer_name)}${line('업무일', row.work_date)}${line('제품', row.product || '미지정')}${line('내용 요약', row.title)}${line('내용 기록', row.content || '—')}${row.issue || row.issue_content ? line('이슈 기록', row.issue_content || '이슈로 표시된 기록입니다.') : ''}</dl>`;
  }
  async function workDialog(id) {
    const [result, products] = await Promise.all([id ? api('/work-logs/' + id) : null, api('/work-products')]);
    const row = result?.log ?? { customer_id: work.customer, work_date: today(), product: '', title: '', content: '', issue_content: '' };
    work.selected = row; work.products = products.products;
    if (!canEdit()) { openDialog('업무일지 상세', workView(row)); return; }
    const ordered = work.customers.filter(c => !parentCustomer(c)).flatMap(c => [c, ...childCustomers(c.id)]);
    const pick = (c, label, child) => `<button type="button" class="work-pick ${child ? 'work-pick-child' : ''}" data-action="work-pick-customer" data-id="${c.id}" data-name="${esc(c.name)}" aria-pressed="false">${esc(label)}</button>`;
    const customers = ordered.map(c => pick(c, shortCustomerName(c), Boolean(parentCustomer(c)))).join('') + (id && !customerById(row.customer_id) ? pick({ id: row.customer_id, name: row.customer_name }, `${row.customer_name} (목록에서 숨긴 고객)`, false) : '');
    const panes = [
      `<h3>고객을 선택하세요</h3><p>고르면 바로 다음 화면으로 넘어갑니다.</p><input type="hidden" name="customer_id" value="${row.customer_id ?? ''}"><input type="search" id="work-customer-find" placeholder="고객 이름으로 찾기" aria-label="고객 이름으로 찾기" autocomplete="off"><div class="work-picks">${customers}<p class="work-picks-empty" hidden>찾는 고객이 없습니다.</p></div>`,
      `<h3>업무일을 선택하세요</h3><p>오늘 날짜가 먼저 들어가 있습니다.</p><div class="work-narrow"><input name="work_date" type="date" aria-label="업무일" value="${esc(row.work_date)}"><div class="work-days"><button type="button" data-action="work-pick-day" data-id="0">오늘</button><button type="button" data-action="work-pick-day" data-id="1">어제</button></div></div>`,
      `<h3>제품을 선택하세요</h3><p>제품과 관계없는 업무는 "${noProduct}"을 고르세요.</p><div class="work-narrow"><div class="work-product-row"><select name="product" aria-label="제품">${productOptions(row.product)}</select><button type="button" data-action="work-product-open" aria-controls="work-product-new" aria-expanded="false">+ 새 제품 추가</button></div><div class="work-product-new" id="work-product-new" hidden><label>새 제품 이름<input id="work-product-name" maxlength="150" placeholder="제품 이름" autocomplete="off"></label><button type="button" class="primary" data-action="work-product-add">추가하고 선택</button></div><details class="work-products"><summary>제품 이름 목록 정리</summary><p>목록에서 지워도 이미 작성한 기록의 제품은 바뀌지 않습니다.</p><ul>${productManager()}</ul></details></div>`,
      `<h3>내용 요약</h3><p>목록과 히스토리에 제목처럼 보이는 한 줄입니다.</p><input name="title" maxlength="150" aria-label="내용 요약" placeholder="한 줄로 요약" autocomplete="off" value="${esc(row.title)}">`,
      `<h3>내용 기록</h3><p>작업한 내용을 자세히 적습니다.</p><textarea class="work-content" name="content" maxlength="10000" aria-label="내용 기록">${esc(row.content)}</textarea>`,
      `<h3>이슈 기록</h3><p>${row.issue && !row.issue_content ? '지금 이슈로 표시된 기록입니다. 비워 두면 표시만 유지됩니다.' : '이슈가 있었을 때만 적으세요. 적으면 이슈로 표시되고, 비워 두면 일반 기록이 됩니다.'}</p><textarea class="work-content" name="issue_content" maxlength="10000" aria-label="이슈 기록" placeholder="증상, 원인, 조치 내용">${esc(row.issue_content)}</textarea>`
    ];
    const page = (body, index) => `<section class="work-page" aria-label="${workSteps[index]}"><div class="work-pane">${body}</div><button type="button" class="work-face" data-action="work-step" data-id="${index}" aria-label="${index + 1}단계 ${workSteps[index]}(으)로 이동"><b>${index + 1}</b><strong>${workSteps[index]}</strong><span></span></button></section>`;
    openDialog(id ? '업무일지 수정' : '업무일지 작성', `<form id="work-form" novalidate><p class="work-progress" aria-live="polite"></p><div class="work-book">${panes.map(page).join('')}</div><div class="error" role="alert"></div><div class="form-actions work-actions"><button type="button" data-action="work-step-prev">← 이전</button><button type="button" class="${id ? '' : 'primary'}" data-action="work-step-next">다음 →</button><button type="submit" class="primary">저장</button></div></form>`);
    const form = modal.querySelector('#work-form');
    form.addEventListener('input', updateWorkSteps);
    form.elements.product.dataset.chosen = form.elements.product.value;
    form.elements.product.addEventListener('change', event => {
      const select = event.target;
      // '+ 새 제품 추가'는 제품이 아니므로 고르던 값으로 되돌리고 이름 입력 칸을 연다.
      if (select.value === newProduct) { select.value = select.dataset.chosen; updateWorkSteps(); toggleWorkProductBox(true); return; }
      select.dataset.chosen = select.value; toggleWorkProductBox(false);
      if (select.value) goWorkStep(3);
    });
    modal.querySelector('#work-customer-find').addEventListener('input', filterWorkPicks);
    form.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || event.isComposing || event.target.tagName !== 'INPUT') return;
      event.preventDefault();
      if (event.target.id === 'work-product-name') addWorkProduct().catch(error => workMessage(error.message));
      else if (event.target.id !== 'work-customer-find') goWorkStep(work.step + 1);
    });
    // 하위 고객이 있으면 어느 고객인지 먼저 고르게 하고, 아니면 이미 고른 고객은 건너뛴다.
    const start = id ? 3 : row.customer_id && !childCustomers(row.customer_id).length ? 1 : 0;
    work.reached = id ? 5 : start;
    showWorkStep(start);
  }
  const workMessage = message => { const box = modal.querySelector('#work-form .error'); if (box) box.textContent = message; };
  function workStepError(until = 6) {
    const form = modal.querySelector('#work-form'), value = name => form.elements[name].value.trim();
    const checks = [[0, 'customer_id', '고객을 선택해 주세요.'], [1, 'work_date', '업무일을 선택해 주세요.'], [2, 'product', '제품을 선택해 주세요.'], [3, 'title', '내용 요약을 입력해 주세요.']];
    // 제품이 없던 예전 기록은 미지정인 채로도 저장할 수 있다.
    const missing = checks.find(([step, name]) => step < until && !value(name) && !(name === 'product' && work.selected.id && !work.selected.product));
    return missing ? { step: missing[0], message: missing[2] } : null;
  }
  function goWorkStep(step) {
    if (step < 0 || step > 5) return;
    const bad = step > work.step ? workStepError(step) : null;
    showWorkStep(bad ? bad.step : step);
    if (bad) workMessage(bad.message);
  }
  function showWorkStep(step) {
    const form = modal.querySelector('#work-form'); if (!form) return;
    work.step = step; work.reached = Math.max(work.reached, step);
    workMessage('');
    form.querySelector('.work-progress').textContent = `${workSteps.length}단계 중 ${step + 1}단계`;
    // 책처럼 지난 페이지는 왼쪽 1/3 안에 쌓고, 이미 열어 본 뒤 페이지는 오른쪽 끝에 얇게 남긴다. 좁은 화면에서는 스타일이 위아래로 쌓는다.
    [...form.querySelectorAll('.work-page')].forEach((page, index) => {
      const past = index < step, later = index > step, opened = index <= work.reached;
      const left = past ? `${index * WORK_SPINE}px` : !later ? (step ? '33.33cqw' : '0px') : opened ? `calc(100cqw - ${(work.reached - index + 1) * WORK_SPINE}px)` : '102cqw';
      const right = later && !opened ? '-60cqw' : `${(work.reached - Math.max(index, step)) * WORK_SPINE}px`;
      page.style.setProperty('--page-left', left); page.style.setProperty('--page-right', right);
      page.style.setProperty('--face-width', index === step - 1 ? `calc(33.33cqw - ${index * WORK_SPINE}px)` : `${WORK_SPINE}px`);
      page.classList.toggle('current', index === step); page.classList.toggle('previous', index === step - 1); page.classList.toggle('unopened', !opened);
      page.querySelector('.work-pane').inert = index !== step;
      page.querySelector('.work-face').hidden = index === step || !opened;
    });
    form.querySelector('[data-action="work-step-prev"]').disabled = step === 0;
    form.querySelector('[data-action="work-step-next"]').hidden = step === 5;
    form.querySelector('[type="submit"]').hidden = !work.selected.id && step !== 5;
    updateWorkSteps();
    const target = step === 0 ? form.querySelector('.work-pick.selected') ?? form.querySelector('#work-customer-find') : form.elements[workFields[step]];
    target.focus({ preventScroll: true });
    form.querySelector('.work-book').scrollLeft = 0;
    if (step === 0) { const list = form.querySelector('.work-picks'), selected = form.querySelector('.work-pick.selected'); if (selected) list.scrollTop = selected.offsetTop - list.offsetTop - 60; }
  }
  function updateWorkSteps() {
    const form = modal.querySelector('#work-form'); if (!form) return;
    const customerId = form.elements.customer_id.value;
    let customerName = '';
    for (const button of form.querySelectorAll('.work-pick')) {
      const selected = button.dataset.id === customerId;
      button.classList.toggle('selected', selected); button.setAttribute('aria-pressed', String(selected));
      if (selected) customerName = button.dataset.name;
    }
    [...form.querySelectorAll('.work-face')].forEach((face, index) => {
      const value = index === 0 ? customerName : form.elements[workFields[index]].value.trim();
      face.querySelector('span').textContent = value || (index === 5 ? '없음' : index === 2 && work.selected.id ? '미지정' : '');
    });
  }
  function filterWorkPicks() {
    const q = modal.querySelector('#work-customer-find').value.trim().toLowerCase(), buttons = [...modal.querySelectorAll('.work-pick')];
    for (const button of buttons) {
      const c = customerById(button.dataset.id);
      button.hidden = !button.dataset.name.toLowerCase().includes(q);
      // 찾는 동안에는 상위 고객이 안 보일 수 있어 전체 이름을 쓴다.
      if (c) button.textContent = q ? c.name : shortCustomerName(c);
    }
    modal.querySelector('.work-picks-empty').hidden = buttons.some(button => !button.hidden);
  }
  function pickWorkCustomer(id) { modal.querySelector('#work-form').elements.customer_id.value = String(id); goWorkStep(1); }
  function toggleWorkProductBox(open) {
    const box = modal.querySelector('#work-product-new'), name = modal.querySelector('#work-product-name');
    box.hidden = !open; modal.querySelector('[data-action="work-product-open"]').setAttribute('aria-expanded', String(open));
    workMessage('');
    if (open) name.focus({ preventScroll: true }); else name.value = '';
  }
  // 이름만 적고 추가하지 않은 채 넘어가면 적은 제품이 빠지므로 먼저 알려 준다.
  const pendingWorkProduct = () => Boolean(modal.querySelector('#work-product-name')?.value.trim());
  function redrawWorkProducts(selected) {
    const select = modal.querySelector('#work-form').elements.product;
    select.innerHTML = productOptions(selected); select.dataset.chosen = select.value;
    modal.querySelector('.work-products ul').innerHTML = productManager();
    updateWorkSteps();
  }
  async function addWorkProduct() {
    const box = modal.querySelector('#work-product-name'), name = box.value.trim();
    if (!name) { workMessage('제품 이름을 입력해 주세요.'); return; }
    const { product } = await api('/work-products', { method: 'POST', body: { name } });
    work.products = (await api('/work-products')).products;
    if (!box.isConnected) return;
    toggleWorkProductBox(false); redrawWorkProducts(product.name); goWorkStep(3);
  }
  async function deleteWorkProduct(id) {
    const row = work.products.find(product => product.id === id);
    if (!row || !confirm(`${row.name}을(를) 제품 이름 목록에서 지울까요? 이미 작성한 기록의 제품은 바뀌지 않습니다.`)) return;
    await api('/work-products/' + id, { method: 'DELETE' });
    work.products = work.products.filter(product => product.id !== id);
    const select = modal.querySelector('#work-form')?.elements.product;
    if (select) redrawWorkProducts(select.value === row.name && work.selected.product !== row.name ? '' : select.value);
  }
  function pathFromTree(tree, id) {
    if (!id) return '미분류';
    const byId = new Map(tree.map(row => [row.id, row]));
    let row = byId.get(Number(id));
    if (!row) return '미분류';
    const names = [];
    while (row) { names.unshift(row.name); row = row.parent_id ? byId.get(row.parent_id) : null; }
    return names.join(' / ');
  }
  async function renderReports() {
    const result = await api('/reports?' + new URLSearchParams(report));
    if (state.view !== 'reports') return;
    const counts = result.counts;
    const names = { installations: '설치', items: '자산', manuals: '자료', work_logs: '업무일지' };
    const query = new URLSearchParams(report).toString();
    const statusTable = (scope, label) => `<div class="report-group"><h3>${label} 상태</h3>${result.statuses[scope].length ? result.statuses[scope].map(row => `<div class="report-row"><span>${esc(ctx.labels[row.value] ?? row.value)}</span><strong>${row.count}건</strong></div>`).join('') : '<p class="muted">자료가 없습니다.</p>'}</div>`;
    const categoryTable = (scope, label) => {
      const tree = scope === 'manuals' ? result.folderTree : result.categoryTree.filter(row => row.scope === scope);
      return `<div class="report-group"><h3>${label} 분류</h3>${result.categories[scope].length ? result.categories[scope].map(row => `<div class="report-row"><span>${esc(pathFromTree(tree, row.value))}</span><strong>${row.count}건</strong></div>`).join('') : '<p class="muted">자료가 없습니다.</p>'}</div>`;
    };
    document.querySelector('#content').innerHTML =
      pageHead('REPORTS', '리포트', '기간별 현황을 확인하고 엑셀에서 열 수 있는 CSV 파일로 내려받으세요.') +
      `<section class="panel"><form id="report-filter" class="filters report-filters"><label>시작일<input name="from" type="date" value="${esc(report.from)}"></label><label>종료일<input name="to" type="date" value="${esc(report.to)}"></label><button class="primary">조회</button><button type="button" data-action="report-reset">초기화</button></form><div class="report-stats">${Object.entries(names).map(([key, label]) => `<div class="stat"><div class="stat-label">${label}</div><div class="stat-value">${counts[key]}<span>건</span></div><a href="/api/reports/${key === 'work_logs' ? 'work-logs' : key}.csv?${query}">CSV 내려받기</a></div>`).join('')}</div><div class="report-grid">${statusTable('installations', '설치')}${statusTable('items', '자산')}${categoryTable('installations', '설치')}${categoryTable('items', '자산')}${categoryTable('manuals', '자료')}<div class="report-group"><h3>고객별 업무일지</h3>${result.customers.length ? result.customers.map(row => `<div class="report-row"><span>${esc(row.value)}</span><strong>${row.count}건</strong></div>`).join('') : '<p class="muted">자료가 없습니다.</p>'}</div></div><div class="footer-row"><span>등록된 활성 고객 ${counts.customers}곳 · CSV는 UTF-8 형식입니다.</span></div></section>`;
  }
  async function action(action, id, button) {
    const scope = button.dataset.scope;
    if(action==='work-customers-toggle'){toggleWorkCustomers();return true;}
    if(action==='todo-open-done'){openDoneNote(id);return true;}
    if(action==='todo-done-toggle'){todo.showDone=!todo.showDone;button.textContent=doneLabel();button.setAttribute('aria-expanded',String(todo.showDone));document.querySelector('#todo-done').hidden=!todo.showDone;return true;}
    if(action==='todo-secret'){await flushTodoCards();const {todo:row}=await api('/todos',{method:'POST',body:{title:'',body:''}});await renderTodos();document.querySelector(`.todo-slip[data-todo-id="${row.id}"] textarea`)?.focus();return true;}
    if(action==='todo-merge'){await flushTodoCards();await api(`/todos/${Number(id)}/merge`,{method:'POST'});if(modal.open)modal.close();await renderTodos();toast('할 일 메모 맨 아래에 붙였습니다.');return true;}
    if(action==='todo-sheet-reload'){if(confirm('지금 화면에서 고친 내용을 버리고 다른 창에서 저장한 내용을 불러올까요?'))await renderTodos({discard:true});return true;}
    if(action==='todo-sheet-keep'){if(confirm('다른 창에서 저장한 내용을 지금 화면의 내용으로 바꿀까요?')){const card=button.closest('.todo-sheet');todo.sheet.version=(await api('/todo-sheet')).sheet.version;todoSaveState(card).conflict=false;await flushTodoCard(card);}return true;}
    if(action==='todo-lock'){const card=button.closest('.todo-slip');if(card)await flushTodoCard(card);openDialog('메모 잠금',`<form id="todo-lock-form" data-id="${Number(id)}"><p class="help-line">잠그면 메모 내용과 첨부파일이 보이지 않습니다. 이 비밀번호를 입력해야 잠금이 풀립니다. 비밀번호는 다시 확인할 수 없으니 잊지 않도록 주의하세요.</p>${input('lock_title','잠금 제목 (선택 · 잠근 뒤에도 보임, 60자)',todo.notes.find(item=>item.id===Number(id))?.lock_title??'','maxlength="60" placeholder="예: 고객사 VPN 접속 정보" autocomplete="off"')}${input('password','잠금 비밀번호 (4~64자)','','type="password" required minlength="4" maxlength="64" autocomplete="new-password"')}${input('confirm','비밀번호 확인','','type="password" required minlength="4" maxlength="64" autocomplete="new-password"')}<div class="form-actions"><button type="button" data-action="close">취소</button><button class="primary" type="submit">잠금</button></div></form>`);modal.querySelector('input[name="password"]')?.focus();return true;}
    if(action==='todo-unlock'){openDialog('메모 잠금 해제',`<form id="todo-unlock-form" data-id="${Number(id)}">${input('password','잠금 비밀번호','','type="password" required maxlength="64" autocomplete="current-password"')}<p class="help-line">비밀번호가 맞으면 잠금이 해제되고 내용이 다시 보입니다.</p><div class="form-actions"><button type="button" data-action="close">취소</button><button class="primary" type="submit">잠금 해제</button></div></form>`);modal.querySelector('input[name="password"]')?.focus();return true;}
    if(action==='todo-delete'){if(confirm('이 메모를 삭제할까요?')){const card=document.querySelector(`.todo-slip[data-todo-id="${Number(id)}"]`),entry=card&&todoSaves.get(card);if(entry){clearTimeout(entry.timer);if(entry.saving)await entry.saving.catch(()=>{});entry.savedRevision=entry.revision;}await api('/todos/'+id,{method:'DELETE'});if(modal.open&&modal.querySelector('.todo-expanded'))modal.close();await renderTodos();toast('메모를 삭제했습니다.');}return true;}
    if(action==='todo-file-delete'){if(confirm('첨부파일을 삭제할까요?')){await api('/todo-files/'+id,{method:'DELETE'});await renderTodos();}return true;}
    if(action==='customer-file-delete'){if(confirm('첨부파일을 삭제할까요?')){await api('/customer-files/'+id,{method:'DELETE'});await renderWork();}return true;}
    if (action === 'category-select') {
      const filters = scope === 'items' ? state.filters : features.installationFilters;
      if (id) filters.category_id = id; else delete filters.category_id;
      if (scope === 'items') { state.page = 1; await renderItems(); }
      else { features.installationPage = 1; await renderInstallations(); }
      return true;
    }
    if (action === 'category-new' || action === 'category-child' || action === 'category-rename') {
      const existing = action === 'category-rename' ? cache[scope].find(row => row.id === Number(id)) : null;
      await categoryDialog(scope, action === 'category-child' ? id : null, existing);
      return true;
    }
    if (action === 'category-delete') {
      if (confirm('이 분류를 삭제할까요? 비어 있는 분류만 삭제할 수 있습니다.')) {
        await api('/categories/' + id + '?scope=' + encodeURIComponent(scope), { method: 'DELETE' });
        const filters = scope === 'items' ? state.filters : features.installationFilters;
        delete filters.category_id;
        await loadCategories(scope); await renderView(); toast('분류를 삭제했습니다.');
      }
      return true;
    }
    if (action === 'work-customer-expand') { toggleCustomer(Number(id)); return true; }
    if (action === 'work-customer') { work.customer = id ? Number(id) : null; work.page = 1; resetHistory(); await renderWork(); return true; }
    if (action === 'work-step') { goWorkStep(Number(id)); return true; }
    if (action === 'work-step-next' && work.step === 2 && pendingWorkProduct()) { await addWorkProduct(); return true; }
    if (action === 'work-step-next' || action === 'work-step-prev') { goWorkStep(work.step + (action === 'work-step-next' ? 1 : -1)); return true; }
    if (action === 'work-pick-customer') { pickWorkCustomer(Number(id)); return true; }
    if (action === 'work-pick-day') { const form = modal.querySelector('#work-form'); form.elements.work_date.value = dayBefore(Number(id)); goWorkStep(2); return true; }
    if (action === 'work-product-open') { toggleWorkProductBox(modal.querySelector('#work-product-new').hidden); return true; }
    if (action === 'work-product-add') { await addWorkProduct(); return true; }
    if (action === 'work-product-delete') { await deleteWorkProduct(Number(id)); return true; }
    if (action === 'history-kind') { work.historyKind = id; work.historyLimit = 200; await refreshHistory(); return true; }
    if (action === 'history-more') { work.historyLimit = Math.min(10000, work.historyLimit + 200); await refreshHistory(); return true; }
    if (action === 'history-issue') {
      const row = work.history.entries.find(entry => entry.kind === 'work' && entry.id === Number(id));
      try { await api(`/work-logs/${id}/issue`, { method: 'PUT', body: { is_issue: !row.issue, version: row.version } }); }
      finally { await refreshHistory(); }
      return true;
    }
    if (action === 'history-issue-closed') {
      const row = work.history.entries.find(entry => entry.kind === 'work' && entry.id === Number(id));
      try { await api(`/work-logs/${id}/issue-closed`, { method: 'PUT', body: { closed: !row.issue_closed_at, version: row.version } }); }
      finally { await refreshHistory(); }
      return true;
    }
    if (action === 'customer-delete') { const c=work.customers.find(row=>row.id===Number(id)); if(confirm(`${c?.name??'이 고객'}을 고객 목록에서 삭제할까요? 연결된 설치정보·업무일지는 보존됩니다.`)){const result=await api('/customers/'+id,{method:'DELETE'});work.customer=null;work.page=1;await renderWork();toast(result.archived?'고객을 목록에서 숨겼습니다. 기존 기록은 보존됩니다.':'고객을 삭제했습니다.');} return true; }
    if (action === 'work-delete') { if(confirm('업무일지를 삭제할까요? 이 작업은 되돌릴 수 없습니다.')){await api('/work-logs/'+id,{method:'DELETE'});await renderWork();toast('업무일지를 삭제했습니다.');} return true; }
    if (action === 'customer-new' || action === 'customer-edit') { customerDialog(id); return true; }
    if (action === 'work-new' || action === 'work-log') { if (!id && !work.customers.some(c => c.active)) throw new Error('고객을 먼저 등록해 주세요.'); await workDialog(id); return true; }
    if (action === 'work-prev' || action === 'work-next') { work.page += action === 'work-prev' ? -1 : 1; await renderWork(); return true; }
    if (action === 'work-reset') { work.filters = {}; work.customer = null; work.page = 1; await renderWork(); return true; }
    if (action === 'report-reset') { report.from = ''; report.to = ''; await renderReports(); return true; }
    return false;
  }
  async function submit(form, values) {
    if(form.id==='todo-lock-form'){if(values.password!==values.confirm)throw new Error('비밀번호 확인이 일치하지 않습니다.');await api(`/todos/${Number(form.dataset.id)}/lock`,{method:'POST',body:{password:values.password,lock_title:values.lock_title??''}});modal.close();await renderTodos();toast('메모를 잠갔습니다.');return true;}
    if(form.id==='todo-unlock-form'){await api(`/todos/${Number(form.dataset.id)}/unlock`,{method:'POST',body:{password:values.password}});modal.close();await renderTodos();toast('잠금을 해제했습니다.');return true;}
    if (form.id === 'category-form') {
      const scope = form.dataset.scope, categoryId = form.dataset.id;
      if (categoryId) await api('/categories/' + categoryId, { method: 'PUT', body: { scope, name: values.name } });
      else { const created = await api('/categories', { method: 'POST', body: { scope, name: values.name, parent_id: values.parent_id || null } }); const filters = scope === 'items' ? state.filters : features.installationFilters; filters.category_id = String(created.id); }
      modal.close(); await loadCategories(scope); await renderView(); toast('분류를 저장했습니다.'); return true;
    }
    if (form.id === 'customer-form') {
      const c = work.selectedCustomer;
      const saved = await api('/customers' + (c.id ? '/' + c.id : ''), { method: c.id ? 'PUT' : 'POST', body: { ...values, active: c.id ? form.elements.active.checked : true } });
      if (work.customer !== saved.customer.id) resetHistory();
      work.customer = saved.customer.active ? saved.customer.id : null;
      modal.close(); await renderWork(); toast('고객 정보를 저장했습니다.'); return true;
    }
    if (form.id === 'work-form') {
      const row = work.selected, bad = workStepError();
      if (bad) { showWorkStep(bad.step); throw new Error(bad.message); }
      if (pendingWorkProduct()) { showWorkStep(2); throw new Error('새 제품 이름을 적었습니다. "추가하고 선택"을 누르거나 이름을 지워 주세요.'); }
      const { customer_id, work_date, product, title, content, issue_content } = values;
      await api('/work-logs' + (row.id ? '/' + row.id : ''), { method: row.id ? 'PUT' : 'POST', body: { customer_id: Number(customer_id), work_date, product, title, content, issue_content, version: row.version } });
      if (!row.id && work.customer !== null) resetHistory();
      modal.close(); await renderWork(); toast('업무일지를 저장했습니다.'); return true;
    }
    if (form.id === 'history-filter') { work.historyQuery = values.q.trim(); work.historyLimit = 200; await refreshHistory(); return true; }
    if (form.id === 'work-filter') {
      if (values.from && values.to && values.from > values.to) throw new Error('종료일은 시작일 이후로 설정해 주세요.');
      work.filters = Object.fromEntries(Object.entries(values).filter(([, value]) => value));
      work.page = 1; await renderWork(); return true;
    }
    if (form.id === 'report-filter') {
      if (values.from && values.to && values.from > values.to) throw new Error('종료일은 시작일 이후로 설정해 주세요.');
      report.from = values.from; report.to = values.to; await renderReports(); return true;
    }
    return false;
  }
  return { loadCategories, categoryPath, leafSelect, attachCategoryPanel, renderWork, renderTodos, renderReports, todoInput, todoBlur, fitTodoTexts, saveLockTitle, todoFileDrop, customerFileDrop, action, submit, categoryDepth: (scope, id) => cache[scope].find(row => row.id === id)?.level ?? 0, customerDepth: id => customerById(id)?.parent_id ? 1 : 0, resetWorkPage: () => { work.page = 1; }, clearWorkCustomer: () => { work.customer = null; work.page = 1; resetHistory(); } };
}
