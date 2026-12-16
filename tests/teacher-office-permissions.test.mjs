import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openDb } from '../core/db.mjs';
import { ensureRules } from '../modules/rules-default.mjs';
import { listReviewers, listTeachers, setOfficePermission } from '../modules/views.mjs';
import { submitApplication, resubmit, submitRevision, review, startRevision } from '../modules/applications.mjs';
import { publishActivity } from '../modules/publications.mjs';
import { listRules, updateRule, resetRule } from '../modules/rules-admin.mjs';
function setup() {
 const db=openDb(':memory:'); ensureRules(db); const at=new Date().toISOString();
 for(const [id,type] of [[1,'student'],[2,'teacher'],[3,'teacher'],[4,'admin'],[5,'teacher']]) db.run('INSERT INTO users(id,student_no,name,password_hash,role_type,created_at) VALUES(?,?,?,?,?,?)',id,String(10000000+id),`账号${id}`,'x',type,at);
 for(const [id,role] of [[1,'student'],[3,'office'],[4,'admin']]) db.run('INSERT INTO user_roles(user_id,role,granted_at) VALUES(?,?,?)',id,role,at);
 db.run("UPDATE users SET status='disabled' WHERE id=5"); return db;
}
const good={title:'活动',guide_teacher_id:3,contact_phone:'123',background:'背景',content:'内容',process:'集合签到签退解散',start_at:new Date(Date.now()+72*3600000).toISOString(),end_at:new Date(Date.now()+75*3600000).toISOString(),place:'B205',participant_capacity:2,posts:[{name:'岗位',duties:'职责',capacity:1,preset_minutes:60}]};
const submit=(db,payload=good,reviewerId=3)=>submitApplication(db,{id:1},{title:'活动',payload,reviewerId});
const code=(value)=>e=>e.code===value;
test('候选为全体有效教师，含 office 和无 reviewer 教师；排除纯管理员、停用教师',()=>{
 const db=setup(); for(const fn of [listReviewers,listTeachers]) assert.deepEqual(fn(db).map(x=>x.id).sort(),[2,3]); assert.equal(listTeachers(db).find(x=>x.id===2).studentNo,'10000002'); assert.equal(listReviewers(db).find(x=>x.id===3).studentNo,'10000003'); assert.equal(submit(db,good,2).stage,'first'); db.close();
});
test('office 教师可被指定为一级审核并处理任务',()=>{
 const db=setup();const a=submit(db);assert.equal(review(db,{id:3},{applicationId:a.applicationId,action:'pass',expectedVersion:1}).stage,'office');db.close();
});
test('直接提交拒绝缺失、字符串、学生、管理员、不存在及停用指导老师',()=>{
 const db=setup();for(const id of [undefined,null,'3',0,1,4,999,5]) assert.throws(()=>submit(db,{...good,guide_teacher_id:id})); assert.equal(db.one('SELECT COUNT(*) AS n FROM applications').n,0);db.close();
});
test('重提、修改稿及发布再次验证指导老师，旧规则 false 不能绕过',()=>{
 const db=setup();db.run("INSERT INTO rules(key,value,status,version,updated_at) VALUES('activity.guide_teacher_required','false','confirmed',1,?)",new Date().toISOString());
 const a=submit(db);review(db,{id:3},{applicationId:a.applicationId,action:'return',reason:'补正',expectedVersion:1});
 assert.throws(()=>resubmit(db,{id:1},{applicationId:a.applicationId,payload:{...good,guide_teacher_id:null},expectedVersion:2}),code('GUIDE_REQUIRED'));
 resubmit(db,{id:1},{applicationId:a.applicationId,payload:good,expectedVersion:2});review(db,{id:3},{applicationId:a.applicationId,action:'pass',expectedVersion:3});review(db,{id:3},{applicationId:a.applicationId,action:'pass',expectedVersion:4});
 const rev=startRevision(db,{id:1},{applicationId:a.applicationId,expectedVersion:5});assert.throws(()=>submitRevision(db,{id:1},{applicationId:a.applicationId,payload:{...good,guide_teacher_id:1},expectedVersion:rev.version}),code('GUIDE_NOT_TEACHER'));
 db.run("UPDATE applications SET current_stage='approved' WHERE id=?",a.applicationId);db.run("UPDATE users SET status='disabled' WHERE id=3");assert.throws(()=>publishActivity(db,{id:1},{applicationId:a.applicationId}),code('GUIDE_NOT_FOUND'));db.close();
});
test('学工权限仅管理员可改且只接受教师目标和严格布尔；不信任 actor.roles',()=>{
 const db=setup();for(const actor of [null,{id:1,roles:['admin']},{id:999,roles:['admin']}]) assert.throws(()=>setOfficePermission(db,actor,{userId:2,enabled:true}),code('NOT_ADMIN'));
 for(const userId of [1,4]) assert.throws(()=>setOfficePermission(db,{id:4},{userId,enabled:true}),code('NOT_TEACHER'));
 assert.throws(()=>setOfficePermission(db,{id:4},{userId:2,enabled:'false'}),code('BAD_TYPE'));
 db.run("UPDATE users SET status='disabled' WHERE id=4");assert.throws(()=>setOfficePermission(db,{id:4},{userId:2,enabled:true}),code('NOT_ADMIN'));db.close();
});
test('学工增撤幂等、有审计、撤销保留 reviewer',()=>{
 const db=setup();const call=enabled=>setOfficePermission(db,{id:4},{userId:2,enabled});assert.equal(call(true).changed,true);assert.equal(call(true).changed,false);assert.deepEqual(call(false),{userId:2,office:false,reviewer:true,changed:true});assert.equal(call(false).changed,false);assert.ok(db.one("SELECT 1 FROM user_roles WHERE user_id=2 AND role='reviewer'"));assert.equal(db.one("SELECT COUNT(*) AS n FROM audit_log WHERE action='user.office_permission'").n,2);db.close();
});
test('迁移为现有教师补授 reviewer，office 保留且重复执行幂等',()=>{
 const db=setup(); const sql=fs.readFileSync(new URL('../core/migrations/015_teacher_reviewer.sql',import.meta.url),'utf8');
 db.raw.exec(sql); db.raw.exec(sql);
 for(const id of [2,3,5]) assert.equal(db.one("SELECT COUNT(*) AS n FROM user_roles WHERE user_id=? AND role='reviewer'",id).n,1);
 assert.ok(db.one("SELECT 1 FROM user_roles WHERE user_id=3 AND role='office'"));
 assert.equal(db.one("SELECT COUNT(*) AS n FROM user_roles WHERE user_id IN (1,4) AND role='reviewer'").n,0);db.close();
});
test('固定指导老师业务规则不展示、不允许更新或重置历史键',()=>{
 const db=setup();assert.ok(!listRules(db,{id:4}).some(r=>r.key==='activity.guide_teacher_required'));for(const fn of [updateRule,resetRule]) assert.throws(()=>fn(db,{id:4},{key:'activity.guide_teacher_required',value:false}),code('FIXED_BUSINESS_RULE'));db.close();
});
