import test from 'node:test';
import assert from 'node:assert/strict';
import { createExtras } from '../public/extras.js';

test('TO-DO List has its own screen and work logs stay directly visible',async()=>{
  const oldDocument=globalThis.document;
  const content={innerHTML:''},requests=[],dialogs=[];
  const field={closest:()=>({insertAdjacentHTML(){}})};
  globalThis.document={querySelectorAll:()=>[],querySelector(selector){
    if(selector==='#content')return content;
    if(selector.startsWith('#work-filter'))return field;
    if(selector==='#content .classified-main table')return null;
    return null;
  }};
  const state={view:'todos',user:{name:'관리자'}};
  const sheet={sheet:{id:5,body:'오늘 할 일\n내용',version:1,files:[{id:9,name:'첨부자료.txt'}]},max:30000,
    notes:[{id:8,title:'',body:'',locked:true,lock_title:'고객 정보',target_date:'2026-10-04',done:0,files:[]}],
    done:[{id:6,title:'끝낸 메모',body:'완료한 내용',target_date:'2026-10-03',done:1,files:[{id:7,name:'완료자료.txt'}]}]};
  const api=async (path,options)=>{
    requests.push(path);
    if(path==='/todo-sheet')return sheet;
    if(path==='/todos/6/merge'&&options?.method==='POST'){sheet.sheet.body+='\n\n끝낸 메모\n완료한 내용';sheet.done=[];return {ok:true};}
    if(path==='/customers')return {customers:[]};
    if(path.startsWith('/work-logs?'))return {logs:[],total:0,page:1};
    if(path==='/work-products')return {products:[]};
    throw new Error('Unexpected request: '+path);
  };
  const extras=createExtras({api,esc:value=>String(value??''),state,features:{},canEdit:()=>true,openDialog:(title,body)=>dialogs.push({title,body}),input:()=>'',toast:()=>{},fmt:value=>value,pageHead:(_tag,title)=>`<h1>${title}</h1>`,renderItems:()=>{},renderInstallations:()=>{},renderView:()=>{},modal:{},listingQuery:()=>({page:1}),decorateListing:()=>{}});
  try{
    await extras.renderTodos();
    assert.match(content.innerHTML,/<h1>TO-DO List<\/h1>/);
    assert.match(content.innerHTML,/오늘 할 일/);
    assert.match(content.innerHTML,/data-todo-field="body"/);
    assert.match(content.innerHTML,/오늘 할 일\n내용/);
    assert.match(content.innerHTML,/첨부자료.txt/);
    assert.doesNotMatch(content.innerHTML,/done-board|todo-note|type="checkbox"/);
    assert.match(content.innerHTML,/value="고객 정보"/);
    assert.match(content.innerHTML,/data-action="todo-unlock" data-id="8"/);
    assert.match(content.innerHTML,/지난 완료 1건 보기/);
    assert.match(content.innerHTML,/id="todo-done" hidden/);
    await extras.action('todo-open-done','6',{dataset:{}});
    assert.match(dialogs[0].body,/완료한 내용/);
    assert.match(dialogs[0].body,/완료자료.txt/);
    assert.match(dialogs[0].body,/data-action="todo-merge"/);
    await extras.action('todo-merge','6',{dataset:{}});
    assert.match(content.innerHTML,/내용\n\n끝낸 메모\n완료한 내용/);
    assert.doesNotMatch(content.innerHTML,/지난 완료/);
    assert.equal(requests.some(path=>path.startsWith('/work-logs?')),false);
    requests.length=0;
    state.view='work';
    await extras.renderWork();
    assert.match(content.innerHTML,/<h1>고객관리<\/h1>/);
    assert.match(content.innerHTML,/업무일지/);
    assert.doesNotMatch(content.innerHTML,/class="todo-sheet"/);
    assert.equal(requests.some(path=>path.startsWith('/todo')),false);
  }finally{globalThis.document=oldDocument;}
});
