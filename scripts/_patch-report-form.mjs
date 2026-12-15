// 一次性替换「异常申报」的表单与接线两段代码。
// 抽出成脚本执行，是因为两段都很长，逐字匹配容易因为空白差异失败。
import fs from 'node:fs';

const p = 'D:/GBU Study/GBU Process Copilot/gbu-platform/public/app.js';
let s = fs.readFileSync(p, 'utf8');

// ── 1. 表单区：按类型出模板，不再让人自己在「人」旁边选身份 ──
const formStart = s.indexOf('  // 异常申报：只有负责人能提交（管理员只核实）');
const formEnd = s.indexOf('  app.innerHTML = layout(`', formStart);
if (formStart < 0 || formEnd < 0) throw new Error('表单区锚点未找到');

const newForm = `  // 异常申报：只有负责人能提交；表单按类型给不同模板，身份由类型决定，不让人自己选
  let reports = [];
  try { ({ items: reports } = await api(\`/api/manage/activities/\${id}/reports\`)); } catch { reports = []; }
  const admittedPeople = [...item.workers, ...item.participants].filter((p) => p.status === 'admitted');
  const personOptions = admittedPeople.map((p) => {
    const post = p.admittedPostId ? postName.get(p.admittedPostId) : null;
    return \`<option value="\${p.studentId}">\${esc(p.name)}（\${p.kind === 'worker' ? '工作人员' : '参与者'}\${post ? \` · \${esc(post)}\` : ''}）</option>\`;
  }).join('');

  const reportForm = isOwnerHere ? \`
    <p class="muted">只有出现异常才填这张单子。正常签到由系统整理后直报管理员，不需要你逐人确认。</p>
    <div class="card">
      <label for="rep-type">这是哪种情况</label>
      <select id="rep-type">
        \${Object.entries(REPORT_TYPES).map(([k, v]) => \`<option value="\${k}">\${v}</option>\`).join('')}
      </select>
      <div id="rep-fields"></div>
      <label for="rep-narrative">文字说明</label>
      <textarea id="rep-narrative" rows="4" placeholder="至少十个字，写清谁、什么时候、实际情况是什么。"></textarea>
      <label for="rep-images">图片佐证（必填，最多 3 张，JPG/PNG，每张不超过 3MB）</label>
      <input type="file" id="rep-images" accept="image/png,image/jpeg" multiple>
      <div class="tiny muted" id="rep-file-hint"></div>
      <div class="row" style="margin-top:10px;align-items:center">
        <button id="rep-submit">提交申报</button>
        <span class="tiny muted" id="rep-save-hint">填的内容自动保存；图片要等提交时再选。</span>
      </div>
    </div>\`
    : '<p class="muted">异常申报由活动负责人提交，管理员只负责核实。这里可以查看本活动已有的申报。</p>';

  const reportsBlock = \`
    \${reportForm}
    \${reports.length
    ? \`<h3>已提交的申报</h3>\${reports.map((r) => reportCard(r)).join('')}\`
    : '<p class="tiny muted">这个活动还没有提交过异常申报。</p>'}\`;

`;
s = s.slice(0, formStart) + newForm + s.slice(formEnd);

// ── 2. 接线：类型换模板、自动保存草稿、按类型组装 people ──
const wireStart = s.indexOf('  // ── 异常申报：类型联动、图片计数、提交 ──');
const wireEnd = s.indexOf('\n}\n\n// ── 管理台 ──');
if (wireStart < 0 || wireEnd < 0) throw new Error('接线区锚点未找到');

const newWire = `  // ── 异常申报：按类型出模板、自动保存草稿、按类型组装 people ──
  const repFields = document.getElementById('rep-fields');
  if (repFields) {
    const typeSel = document.getElementById('rep-type');
    const narrativeEl = document.getElementById('rep-narrative');
    const fileEl = document.getElementById('rep-images');
    const saveHint = document.getElementById('rep-save-hint');
    const draft = { type: 'missed_checkin', narrative: '', personId: '', peopleIds: [], periodStart: '', periodEnd: '', absentId: '', sub: null };

    // 每种类型问不同的问题：漏签只问一个人，加班问人和时段，顶替要问两个不同的人
    const fieldsHtml = (type) => {
      if (type === 'overtime') {
        return \`
          <label for="rep-people">涉及的人（可多选，按住 Ctrl 或 Shift）</label>
          <select id="rep-people" multiple size="6">\${personOptions}</select>
          <div class="row" style="margin-top:10px">
            <label class="tiny">实际开始<input type="datetime-local" id="rep-ps" value="\${draft.periodStart}"></label>
            <label class="tiny">实际结束<input type="datetime-local" id="rep-pe" value="\${draft.periodEnd}"></label>
          </div>\`;
      }
      if (type === 'substitute') {
        return \`
          <label for="rep-absent">没来的人（缺勤）</label>
          <select id="rep-absent"><option value="">请选择</option>\${personOptions}</select>
          <label for="rep-sub-no">实际顶上的人（按学号查，可在名单外）</label>
          <div class="row">
            <input id="rep-sub-no" inputmode="numeric" placeholder="八位学号" style="max-width:220px">
            <button class="ghost" id="rep-lookup" type="button">查一下</button>
          </div>
          <div class="tiny muted" id="rep-sub-info">\${draft.sub ? \`已选：\${draft.sub.name}（\${draft.sub.studentNo}）\` : '查到之后才能提交'}</div>\`;
      }
      return \`
        <label for="rep-person">涉及的人</label>
        <select id="rep-person"><option value="">请选择</option>\${personOptions}</select>\`;
    };

    const renderFields = () => {
      repFields.innerHTML = fieldsHtml(draft.type);
      if (draft.type === 'overtime') {
        const sel = document.getElementById('rep-people');
        [...sel.options].forEach((o) => { o.selected = draft.peopleIds.includes(Number(o.value)); });
      }
      if (draft.type === 'substitute') {
        const a = document.getElementById('rep-absent');
        if (a) a.value = draft.absentId || '';
        bindLookup();
      }
      if (draft.type !== 'overtime' && draft.type !== 'substitute') {
        const el = document.getElementById('rep-person');
        if (el) el.value = draft.personId || '';
      }
      // 换模板后重新挂一次输入监听，否则新出来的控件不会被保存
      repFields.querySelectorAll('select, input').forEach((el) => {
        el.addEventListener('change', () => { collect(); scheduleSave(); });
      });
    };

    const bindLookup = () => {
      const btn = document.getElementById('rep-lookup');
      if (!btn) return;
      btn.addEventListener('click', async () => {
        const no = document.getElementById('rep-sub-no').value.trim();
        const info = document.getElementById('rep-sub-info');
        try {
          const r = await api(\`/api/students/lookup?studentNo=\${encodeURIComponent(no)}\`);
          draft.sub = { studentId: r.studentId, name: r.name, studentNo: r.studentNo };
          if (info) info.textContent = \`已选：\${r.name}（\${r.studentNo}\${r.className ? \` · \${r.className}\` : ''}）\`;
          scheduleSave();
        } catch (err) {
          draft.sub = null;
          if (info) info.textContent = err.message;
        }
      });
    };

    const collect = () => {
      draft.type = typeSel.value;
      draft.narrative = narrativeEl ? narrativeEl.value : '';
      if (draft.type === 'overtime') {
        const sel = document.getElementById('rep-people');
        draft.peopleIds = sel ? [...sel.selectedOptions].map((o) => Number(o.value)) : [];
        draft.periodStart = document.getElementById('rep-ps')?.value ?? '';
        draft.periodEnd = document.getElementById('rep-pe')?.value ?? '';
      } else if (draft.type === 'substitute') {
        draft.absentId = document.getElementById('rep-absent')?.value ?? '';
      } else {
        draft.personId = document.getElementById('rep-person')?.value ?? '';
      }
      return draft;
    };

    let timer = null;
    const scheduleSave = () => {
      if (saveHint) saveHint.textContent = '正在保存…';
      clearTimeout(timer);
      timer = setTimeout(async () => {
        try {
          await api('/api/drafts/report', { method: 'PUT', body: { activityId: id, payload: collect() } });
          if (saveHint) saveHint.textContent = \`已自动保存 \${new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}\`;
        } catch {
          if (saveHint) saveHint.textContent = '草稿没保存上（不影响提交，提交前请核对内容）';
        }
      }, 800);
    };

    // 载入上次的草稿：刷新、关页面、去核对名单再回来，填过的字都还在
    try {
      const r = await api(\`/api/drafts/report?activityId=\${id}\`);
      if (r.draft?.payload) {
        Object.assign(draft, r.draft.payload);
        if (typeSel) typeSel.value = draft.type;
        if (narrativeEl) narrativeEl.value = draft.narrative ?? '';
        if (saveHint) saveHint.textContent = \`已恢复上次填写的内容（\${shortTime(r.draft.updatedAt)}）\`;
      }
    } catch { /* 没有草稿或读失败，都按空白表单开始 */ }

    if (typeSel) {
      typeSel.addEventListener('change', () => { collect(); renderFields(); scheduleSave(); });
    }
    if (narrativeEl) narrativeEl.addEventListener('input', scheduleSave);
    renderFields();

    if (fileEl) {
      fileEl.addEventListener('change', () => {
        const hint = document.getElementById('rep-file-hint');
        const picked = [...(fileEl.files ?? [])];
        const big = picked.filter((f) => f.size > 3 * 1024 * 1024);
        if (hint) {
          hint.textContent = picked.length === 0 ? ''
            : \`已选 \${picked.length} 张：\${picked.map((f) => \`\${f.name}（\${(f.size / 1024).toFixed(0)}KB）\`).join('、')}\${
              picked.length > 3 ? ' · 超过 3 张，请只留 3 张' : ''}\${big.length ? ' · 有图片超过 3MB' : ''}\`;
        }
      });
    }

    const repBtn = document.getElementById('rep-submit');
    if (repBtn) {
      repBtn.addEventListener('click', async () => {
        const d = collect();
        let people = [];
        if (d.type === 'overtime') {
          people = d.peopleIds.map((studentId) => ({ studentId, role: 'actual' }));
        } else if (d.type === 'substitute') {
          if (!d.absentId) { await renderManageDetail(id, '顶替要指出谁没来。', true); return; }
          if (!d.sub) { await renderManageDetail(id, '顶替人要先按学号查出来。', true); return; }
          if (Number(d.absentId) === d.sub.studentId) { await renderManageDetail(id, '没来的人和顶上的人不能是同一个。', true); return; }
          people = [
            { studentId: Number(d.absentId), role: 'absent' },
            { studentId: d.sub.studentId, role: 'actual' }
          ];
        } else {
          if (!d.personId) { await renderManageDetail(id, '先选这份申报涉及的人。', true); return; }
          people = [{ studentId: Number(d.personId), role: 'actual' }];
        }

        const files = [...(fileEl?.files ?? [])];
        if (files.length === 0) { await renderManageDetail(id, '异常申报必须附图片佐证。', true); return; }
        if (files.length > 3) { await renderManageDetail(id, '最多 3 张图片。', true); return; }

        repBtn.disabled = true;
        try {
          const images = [];
          for (const f of files) images.push({ name: f.name, mime: f.type, base64: await fileToBase64(f) });
          const body = { type: d.type, narrative: d.narrative.trim(), people, images };
          if (d.type === 'overtime') { body.periodStart = d.periodStart; body.periodEnd = d.periodEnd; }
          await api(\`/api/manage/activities/\${id}/reports\`, { method: 'POST', body });
          // 提交成功才清草稿：失败时留着，免得白填
          try { await api(\`/api/drafts/report?activityId=\${id}\`, { method: 'DELETE' }); } catch { /* 清不掉也不影响 */ }
          await renderManageDetail(id, '申报已提交，等管理员核实。图片会在审核通过一小时后自动删除。');
        } catch (err) {
          await renderManageDetail(id, err.message, true);
        } finally {
          repBtn.disabled = false;
        }
      });
    }
  }`;
s = s.slice(0, wireStart) + newWire + s.slice(wireEnd);

fs.writeFileSync(p, s);
console.log('替换完成');
