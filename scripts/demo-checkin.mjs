// 自包含签到演示：仅使用内存数据库，不读取或修改 demo/prod 库。
import { openDb } from '../core/db.mjs';
import { ensureRules } from '../modules/rules-default.mjs';
import { checkinTicket, verifyCheckinTicket, doCheckin } from '../modules/checkin.mjs';
const db = openDb(':memory:'); ensureRules(db);
const now = Date.now(), start = new Date(now-30*60000).toISOString(), end = new Date(now+3600000).toISOString();
for (const [id,name] of [[1,'演示负责人'],[2,'演示学生']]) db.run('INSERT INTO users(id,student_no,name,password_hash,created_at) VALUES(?,?,?,?,?)',id,`2099000${id}`,name,'not-a-login-account',start);
db.run("INSERT INTO user_roles(user_id,role,granted_at) VALUES(1,'owner',?)",start);
db.run("INSERT INTO applications(id,owner_id,title,current_stage,version,created_at,updated_at) VALUES(1,1,'校园劳动实践签到演示','published',1,?,?)",start,start);
db.run("INSERT INTO activities(id,application_id,owner_id,title,place,start_at,end_at,status,version) VALUES(1,1,1,'校园劳动实践签到演示','B205',?,?,'published',1)",start,end);
db.run("INSERT INTO enrollments(activity_id,student_id,kind,eligibility,status,submitted_at,effective_at) VALUES(1,2,'participant','ok','admitted',?,?)",start,start);
const ticket=checkinTicket(db,{id:1},{activityId:1,origin:'https://school.example'});
verifyCheckinTicket(db,{activityId:1,tick:ticket.tick,sign:ticket.sign});
const student={id:2,studentNo:'20990002'};
const checkedIn=doCheckin(db,student,{activityId:1,kind:'check_in'});
const checkedOut=doCheckin(db,student,{activityId:1,kind:'check_out'});
let duplicate;
try { doCheckin(db,student,{activityId:1,kind:'check_in'}); } catch(e) { duplicate=e.code; }
console.log(JSON.stringify({activity:ticket.title,place:ticket.place,qrGenerated:ticket.svg.includes('<svg'),ticketVerified:true,checkedIn,checkedOut,duplicateRejected:duplicate,attendanceEvents:db.one('SELECT COUNT(*) AS n FROM attendance_events').n,ledgerRecords:db.one('SELECT COUNT(*) AS n FROM ledger').n,note:'内存演示；示例域名不是可访问的部署地址'},null,2));
db.close();
