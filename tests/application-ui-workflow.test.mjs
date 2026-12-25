import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const src = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
function context() {
  const els = new Map();
  const el = (id) => { if (!els.has(id)) els.set(id, { value:'', checked:false, handlers:{}, options:[], style:{}, addEventListener(k,f){this.handlers[k]=f;}, querySelectorAll(){return [];}}); return els.get(id); };
  const c = vm.createContext({document:{getElementById:el}, esc:String, CATEGORIES:[], nowLocal:()=>'', localInput:v=>v||'', postRowHtml:()=>'<div>原岗位</div>', window:{addEventListener(){}}, state:{}, setTimeout, clearTimeout, fmtLocal:String});
  return {c,el};
}
test('application main fields follow requested order with mandatory searchable teacher selectors',()=>{
  const {c}=context();
  vm.runInContext(src.slice(src.indexOf('function planFormHtml('),src.indexOf('/** 提交前先在本页')),c);
  const html=vm.runInContext("planFormHtml({}, {reviewers:[{id:2,name:'张老师'}],teachers:[{id:2,name:'张老师'},{id:3,name:'李学工'}],showReviewer:true})",c);
  const order=['for="title"','for="content"','for="process"','活动时间</h2>','for="place"','for="participant_capacity"','劳动岗位</h2>','for="contact_phone"','for="guide_teacher_id"','for="reviewer"'];
  const positions=order.map(x=>html.indexOf(x));
  assert.ok(positions.every((x,i)=>x>=0 && (!i||x>positions[i-1])));
  assert.match(html,/id="guide_teacher_id" required/);
  assert.match(html,/id="reviewer-search"/);
  assert.match(html,/请选择一级审核人/);
  assert.match(html,/李学工/);
});
test('reviewer defaults guide only one way; explicit guide is preserved and search filters',()=>{
  const {c,el}=context();
  const code=src.slice(src.indexOf('  const guide = document.getElementById'),src.indexOf("  const list = document.getElementById('post-list');"));
  vm.runInContext(code,c);
  const guide=el('guide_teacher_id'),reviewer=el('reviewer');
  reviewer.value='2'; reviewer.handlers.change(); assert.equal(guide.value,'2');
  guide.value='3'; guide.handlers.change(); assert.equal(reviewer.value,'2');
  reviewer.value='4'; reviewer.handlers.change(); assert.equal(guide.value,'3');
  reviewer.options=[{value:'',textContent:'请选择'},{value:'2',textContent:'张老师 · 企业微信：zhang · 邮箱：zhang@example.org'},{value:'3',textContent:'李学工 · 企业微信：li · 邮箱：li@example.org'}];
  el('reviewer-search').handlers.input({target:{value:'li@example.org'}});
  assert.equal(reviewer.options[1].hidden,true); assert.equal(reviewer.options[2].hidden,false);
});
test('select-all supports checking, clearing and partial-state indication',()=>{
  const {c,el}=context();
  const rows=[el('row1'),el('row2')]; c.app={querySelectorAll:()=>rows};
  vm.runInContext(src.slice(src.indexOf('function bindSelectAll('),src.indexOf('function bindOfficeRecords(')),c);
  vm.runInContext("bindSelectAll('all','rows')",c);
  const all=el('all'); all.checked=true; all.handlers.change(); assert.ok(rows.every(x=>x.checked));
  rows[0].checked=false; rows[0].handlers.change(); assert.equal(all.indeterminate,true);
  all.checked=false; all.handlers.change(); assert.ok(rows.every(x=>!x.checked));
});
test('admin has no batch import; office teacher gets the independent import page',()=>{
  const admin=src.slice(src.indexOf('async function renderAdmin(message'),src.indexOf('async function renderAdminReport('));
  for(const text of ['id="rec-approve"','id="ex-xlsx"',"api('/api/admin/records"]) assert.ok(!admin.includes(text),text);
  assert.ok(!admin.includes('hours-import'));
  assert.ok(!admin.includes("api('/api/admin/hours/import'"));
  assert.ok(src.includes('async function renderHoursImport'));
  assert.ok(src.includes('id="hours-import"'));
  assert.ok(src.includes("api('/api/admin/hours/import'"));
  assert.ok(src.includes('data-office='));
  assert.ok(src.includes('isOfficeTeacher'));
});

test('teacher choices show work contacts instead of staff numbers and respect hidden contacts',()=>{
  const {c}=context();
  vm.runInContext(src.slice(src.indexOf('function planFormHtml('),src.indexOf('/** 提交前先在本页')),c);
  const html=vm.runInContext("planFormHtml({}, {reviewers:[{id:2,name:'张老师',studentNo:'202400002',wechat:'zhang-work',email:'zhang@example.org'}],teachers:[{id:3,name:'李老师',studentNo:'202400003',hidden:true,wechat:'private-wechat',email:'private@example.org'}],showReviewer:true})",c);
  assert.match(html,/企业微信：zhang-work/);
  assert.match(html,/邮箱：zhang@example.org/);
  assert.match(html,/企业微信：未公开/);
  for(const value of ['202400002','202400003','private-wechat','private@example.org','姓名或工号']) assert.ok(!html.includes(value),value);
});

test('我的报名：已录取活动进入精简安排页，未录取仍走原活动详情',()=>{
  const list=src.slice(src.indexOf('async function renderMyEnrollments('),src.indexOf('// ── 我的报名：已录取活动的安排页'));
  assert.ok(list.includes("it.status === 'admitted' ? `#/my/enrollments/${it.enrollmentId}` : `#/activities/${it.activityId}`"));
  assert.ok(src.includes("parts[0] === 'my' && parts[1] === 'enrollments' && parts[2]"));
  const detail=src.slice(src.indexOf('async function renderMyEnrollmentDetail('),src.indexOf('// ── 我的邀请'));
  for(const text of ['活动时间：','活动地点：','岗位职责：','群入口','未签到','未签退']) assert.ok(detail.includes(text),text);
  assert.ok(detail.includes("it.kind === 'worker' ?"));
  // 安排页不出现招募流程、岗位表、报名入口与取消报名
  for(const text of ['参加这个活动会经过什么','post-apply','participant-apply','enroll-cancel','报名截止','劳动岗位']) assert.ok(!detail.includes(text),text);
});

test('申请表单分步骤：顶部 1–7 数字按钮、一次只显示一个面板、必填标记齐全',()=>{
  const {c}=context();
  vm.runInContext(src.slice(src.indexOf('function planFormHtml('),src.indexOf('/** 提交前先在本页')),c);
  const html=vm.runInContext("planFormHtml({}, {reviewers:[{id:2,name:'张老师'}],teachers:[{id:2,name:'张老师'}],showReviewer:true})",c);
  assert.equal((html.match(/class="step-btn"/g)||[]).length,7);
  assert.equal((html.match(/data-step-panel=/g)||[]).length,7);
  assert.equal((html.match(/data-step-panel="\d"+[^>]* hidden/g)||[]).length,6);
  assert.ok(html.includes('id="step-error"'));
  assert.ok(html.includes('novalidate'));
  assert.ok((html.match(/class="req-mark req"/g)||[]).length>=10);
  assert.ok((html.match(/class="req-mark opt"/g)||[]).length>=3);
  for(const id of ['step-prev','step-next','submit-plan','save-draft','draft-state']) assert.ok(html.includes(`id="${id}"`),id);
  // 每个面板都有对应的步骤标题（标题写这一步要填的字段名，且含「活动时间」「劳动岗位」字样供旧检查识别）
  for(const title of ['活动主题与类型','活动内容与流程','活动时间','活动地点与人数','劳动岗位','联系电话与附件','指导老师与审核人']) assert.ok(html.includes(`</span>${title}</h2>`),title);
  assert.ok(!html.includes('基本信息</h2>'), '不用概括名做标题');
});
