// SPDX-License-Identifier: GPL-3.0-or-later
// Shared by LuCI and the mobile page. Never change or renumber the raw records.
(function (global) {
'use strict';
const normalize = name => String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const num = x => Number.isInteger(x) ? x : null;
function source(r) {
  if (r.diag_observed || r.opaque) return 'DIAG 观测头';
  if (r.source === 'diag_dci') return 'DCI';
  if (r.source === 'diag_aux') return 'AUX 明文';
  return r.source || 'ZLOG';
}
function quality(r) {
  if (r.diag_observed || r.opaque) return ['仅日志头', 'muted'];
  if (r.incomplete_segments) return ['分段缺失', 'warn'];
  if (r.truncated) return [r.rrc_prefix_type ? '仅前缀识别' : '载荷截断', 'warn'];
  if (r.nas_encrypted && !r.nas_decrypted && r.layer !== 'RRC') return ['仅安全头 · 密文', 'warn'];
  if (r.decoded === false) return ['未完整解码', 'warn'];
  if (r.decoded !== true) return ['待解码', 'muted'];
  if (r.nas_decrypted && r.layer !== 'RRC') return ['已解密', 'ok'];
  return [r.layer === 'RRC' ? 'RRC 已解码' : '已解码', 'ok'];
}
function evidence(r) {
  return [source(r), quality(r)[0], r.parent_seq ? '对应容器 #' + r.parent_seq : '', r.diag_ambiguous ? 'DIAG 关联有歧义' : '',
    r.paired_plain_nas ? '时序关联 · 非解密' : r.inferred_name ? '流程推测' : ''].filter(Boolean).join(' · ');
}

// Names are only used after the decoder has confirmed the payload. Direction
// and protocol must agree; names alone do not prove a completed transaction.
const definitions = [];
function define(layer, title, names, dirs, reject, kind, rat) {
  definitions.push({layer, title, names, dirs, reject, kind, rat});
}
define('RRC','RRC 建链',['RRCSetupRequest','RRCSetup','RRCSetupComplete'],'udu','RRCReject','setup','NR');
define('RRC','RRC 建链',['RRCConnectionRequest','RRCConnectionSetup','RRCConnectionSetupComplete'],'udu','RRCConnectionReject','setup','LTE');
define('RRC','RRC 恢复',['RRCResumeRequest','RRCResume','RRCResumeComplete'],'udu','RRCReject','setup','NR');
define('RRC','RRC 重建',['RRCReestablishmentRequest','RRCReestablishment','RRCReestablishmentComplete'],'udu',null,'setup','NR');
define('RRC','RRC 重建',['RRCConnectionReestablishmentRequest','RRCConnectionReestablishment','RRCConnectionReestablishmentComplete'],'udu','RRCConnectionReestablishmentReject','setup','LTE');
define('RRC','RRC 重配置',['RRCReconfiguration','RRCReconfigurationComplete'],'du',null,'tx','NR');
define('RRC','RRC 重配置',['RRCConnectionReconfiguration','RRCConnectionReconfigurationComplete'],'du',null,'tx','LTE');
define('RRC','AS 安全模式',['SecurityModeCommand','SecurityModeComplete'],'du','SecurityModeFailure','tx');
define('RRC','UE 能力交换',['UECapabilityEnquiry','UECapabilityInformation'],'du',null,'tx');
define('5GMM','5G 注册',['Registration request','Registration accept','Registration complete'],'udu','Registration reject');
define('EMM','LTE 附着',['Attach request','Attach accept','Attach complete'],'udu','Attach reject');
define('EMM','跟踪区更新',['Tracking area update request','Tracking area update accept'],'ud','Tracking area update reject');
for (const l of ['5GMM','EMM']) {
  define(l,'NAS 鉴权',['Authentication request','Authentication response'],'du','Authentication reject');
  define(l,'NAS 安全模式',['Security mode command','Security mode complete'],'du','Security mode reject');
  define(l,'身份识别',['Identity request','Identity response'],'du');
}
define('5GMM','业务请求',['Service request','Service accept'],'ud','Service reject');
define('5GSM','PDU 会话建立',['PDU session establishment request','PDU session establishment accept'],'ud','PDU session establishment reject','session');
define('5GSM','PDU 会话修改',['PDU session modification command','PDU session modification complete'],'du','PDU session modification command reject','session');
define('5GSM','PDU 会话释放',['PDU session release command','PDU session release complete'],'du',null,'session');
define('ESM','默认承载激活',['Activate default EPS bearer context request','Activate default EPS bearer context accept'],'du','Activate default EPS bearer context reject');

function procedures(events) {
  const active = new Map(), result = [];
  for (const e of events) {
    if (e.level !== 'ok' || e.ms == null) continue;
    const name = normalize(e.name).replace(/^rrcresumerequest1$/, 'rrcresumerequest')
      .replace(/^authentictionfailure$/, 'authenticationfailure');
    if (e.layer === 'RRC' && ['rrcrelease','rrcconnectionrelease'].includes(name)) {
      for (const [id, p] of active) if (p.rat === e.rat && p.radio) active.delete(id);
    }
    for (const d of definitions) {
      if (e.layer !== d.layer || (d.rat && e.rat !== d.rat)) continue;
      const authFailure = d.title === 'NAS 鉴权' && name === 'authenticationfailure';
      const reject = authFailure || (!!d.reject && normalize(d.reject) === name);
      const idx = reject ? d.names.length : d.names.findIndex(n => normalize(n) === name);
      if (idx < 0) continue;
      const dir = reject ? (authFailure || d.kind === 'tx' || d.layer === 'ESM' || d.title === 'NAS 安全模式' || /command reject/i.test(d.reject) ? 'u' : 'd') : d.dirs[idx];
      if (e.direction !== (dir === 'u' ? 'uplink' : 'downlink')) continue;
      let key = '', verifiable = true;
      if (d.kind === 'tx') {
        verifiable = e.tx != null;
        key = verifiable ? '事务 ' + e.tx : '事务未知';
      } else if (d.kind === 'session') {
        verifiable = e.psi >= 1 && e.psi <= 15 && e.pti >= 0 && e.pti != null && e.pti < 255 &&
          (d.title !== 'PDU 会话建立' || e.pti !== 0);
        key = verifiable ? 'PSI ' + e.psi + ' / PTI ' + e.pti : '会话标识不足';
      }
      const id = [e.rat,d.layer,d.title,key].join(':');
      let p = active.get(id);
      // NR RRCReject can follow setup or resume; do not invent a request.
      if (reject && d.reject === 'RRCReject' && !p && d.title === 'RRC 建链' && active.has('NR:RRC:RRC 恢复:')) continue;
      if (!p || !verifiable || idx <= p.last || e.ms - p.start > (d.layer === 'RRC' ? 5000 : 15000) ||
          (d.kind === 'setup' && idx === 2 && !reject && p.tx != null && p.tx !== e.tx)) {
        p = {rat:e.rat,title:d.title,key,steps:[],missing:[],status:'partial',refs:[],
          start:e.ms, duration:null, last:-1, radio:d.layer === 'RRC', seen:[]};
        active.set(id,p); result.push(p);
      }
      if (d.kind === 'setup' && idx === 1) p.tx = e.tx;
      if (reject && e.cause) p.cause = e.cause;
      p.last = idx;
      p.steps.push(e.name);
      p.refs = [...new Set(p.refs.concat(e.seq,e.refs || []))];
      p.seen[idx] = true;
      p.missing = d.names.filter((n,i) => !p.seen[i] && (!reject || i === 0));
      if (p.steps.length > 1) p.duration = e.ms - p.start;
      if (reject) p.status = 'rejected';
      else if (!p.missing.length && verifiable && (d.kind !== 'setup' || p.tx != null && p.tx === e.tx)) p.status = 'complete';
      if (reject || idx === d.names.length-1) active.delete(id);
      break;
    }
  }
  return result;
}

function buildFlow(items, status = {}) {
  const cid = status.capture_id || (items.find(r => r.capture_id) || {}).capture_id;
  const rows = items.filter(r => (!cid || r.capture_id === cid) && Number.isInteger(r.seq) && r.seq > 0);
  const bySeq = new Map(rows.map(r => [r.seq,r]));
  const stamp = r => num(r.recv_mono_ms);
  rows.sort((a,b) => (stamp(a) ?? Infinity) - (stamp(b) ?? Infinity) || a.seq-b.seq);
  const origin = rows.length ? stamp(rows[0]) : null;
  const events = [], merged = new Set();
  let hiddenHeaders = 0, pending = 0;
  for (const r of rows) {
    if (r.decoded !== true || r.truncated || r.incomplete_segments) continue;
    const copies = r.layer === 'RRC' ? (r.embedded_nas || []).flatMap(v => [v.direct_seq,v.inner_seq]) : [r.inner_seq];
    for (const seq of copies) {
      const direct = bySeq.get(seq);
      if (direct && direct.parent_seq === r.seq && direct.rat === r.rat && direct.direction === r.direction && direct.decoded === true)
        merged.add(direct.seq);
    }
  }
  for (const r of rows) {
    if (r.diag_observed || r.opaque) { hiddenHeaders++; continue; }
    if (merged.has(r.seq)) continue;
    if (r.decoded == null && !r.incomplete_segments && !r.truncated) pending++;
    const ms = origin != null && stamp(r) != null ? stamp(r)-origin : null;
    const refs = [], hints = [];
    if (r.inferred_name) {
      hints.push((r.paired_plain_nas ? '时序关联，非解密：' : '流程推测：') + r.inferred_name);
      if (bySeq.has(r.inference_seq)) refs.push(r.inference_seq);
    }
    if (r.diag_ambiguous) hints.push('DIAG 关联有歧义，不影响正文解码');
    if (r.truncated) hints.push('已保留 ' + r.length + ' / ' + (r.declared_payload_len ?? '?') + ' B');
    function event(v, layer, name, depth, src, links) {
      const [label,level] = quality(v);
      const e = {seq:r.seq,ms,rat:r.rat,direction:r.direction,layer,depth,source:src,
        name:name || layer,level,quality:label,refs:links,channel:depth ? '' : r.channel,
        hint:depth ? '' : hints.join(' · ')};
      if (depth) e.parentSeq = r.seq;
      if (layer === 'RRC') {
        e.tx = num(v.rrc_tx);
        if (level === 'ok') {
          if (/^paging$/i.test(name)) e.group='寻呼';
          if (/^(mib|sib\d+|systemInformation.*)$/i.test(name)) e.group='广播';
          if (/^measurementReport$/i.test(name)) e.group='测量';
        }
      } else if (!v.inner_name || name === v.inner_name) {
        e.psi=num(v.psi);e.pti=num(v.pti);
        if (v.cause_code != null) e.cause = layer + ' #' + v.cause_code + ' ' + (v.cause_text || '');
      }
      events.push(e);
    }
    function nas(v,depth,src,links) {
      const layer = v.protocol || (['5GMM','5GSM','EMM','ESM'].includes(v.channel) ? v.channel : 'NAS');
      event(v,layer,v.outer_name || v.name || 'NAS',depth,src,links);
      if (v.decoded && !v.nas_encrypted && v.outer_name && v.inner_name) {
        const copy = merged.has(v.inner_seq) ? bySeq.get(v.inner_seq) : null;
        event(v,r.rat === 'NR' ? '5GSM' : 'ESM',v.inner_name,depth+1,
          copy ? 'NAS 容器 + ' + source(copy) + ' · 字节一致' : 'NAS 容器',copy ? links.concat(copy.seq) : links);
      }
    }
    if (r.layer === 'RRC') {
      event(r,'RRC',r.rrc_name || r.rrc_prefix_type || r.name,0,source(r),refs);
      if (r.decoded && !r.incomplete_segments && !r.truncated) for (const v of r.embedded_nas || []) {
        const direct = merged.has(v.direct_seq) ? bySeq.get(v.direct_seq) : null;
        nas(v,1,direct ? 'RRC 内嵌 + ' + source(direct) + ' · 字节一致' : 'RRC 内嵌',direct ? [direct.seq] : []);
      }
    } else nas(r,0,source(r),refs);
  }
  return {events,procedures:procedures(events),rawCount:rows.length,hiddenHeaders,pending,total:status.count || rows.length};
}

function renderFlow(root, model, openDetail) {
  if (!root) return;
  const doc = root.ownerDocument || document;
  if (!doc.getElementById('u60-p2-flow-style')) {
    const style = doc.createElement('style');
    style.id = 'u60-p2-flow-style';
    style.textContent = `
.u60-p2-flow{--paper:#fff;--soft:#f4f7fb;--ink:#182946;--dim:#536680;--line:#dbe3ee;--accent:#195cc2;--tint:#e9f1ff;--good:#06705b;--warn:#a04a09;--hint:#7945ae;--clock:96px;min-width:0;color:var(--ink);background:var(--paper);border:1px solid var(--line);border-radius:13px;font:13px/1.5 system-ui,sans-serif;overflow:hidden;container-type:inline-size;text-align:left;white-space:normal}
@media(prefers-color-scheme:dark){:root:not([data-darkmode="false"]):not([data-theme="light"]) .u60-p2-flow{--paper:#162237;--soft:#101a2d;--ink:#e8eefb;--dim:#a9bcd4;--line:#33445c;--accent:#8ebcff;--tint:#223d62;--good:#60dac1;--warn:#ffc080;--hint:#ccacff}}
:is([data-darkmode="true"],[data-theme="dark"],.dark) .u60-p2-flow{--paper:#162237;--soft:#101a2d;--ink:#e8eefb;--dim:#a9bcd4;--line:#33445c;--accent:#8ebcff;--tint:#223d62;--good:#60dac1;--warn:#ffc080;--hint:#ccacff}
.u60-p2-flow *{box-sizing:border-box;min-width:0;overflow-wrap:anywhere}
.u60-p2-flow .fp-top{padding:14px;display:grid;gap:10px}
.u60-p2-flow .fp-bar,.u60-p2-flow .fp-meta,.u60-p2-flow .fp-tools{display:flex;align-items:center;gap:6px 10px;flex-wrap:wrap}
.u60-p2-flow .fp-bar{justify-content:space-between}
.u60-p2-flow .fp-dim,.u60-p2-flow .fp-meta{font-size:12px;color:var(--dim)}
.u60-p2-flow .fp-heading{font-size:15px;font-weight:700}
.u60-p2-flow .fp-btn{appearance:none;box-shadow:none;cursor:pointer;display:inline-block;vertical-align:middle;margin:0;border:1px solid var(--line);background:var(--paper);color:var(--accent);padding:5px 9px;min-height:28px;border-radius:7px;font:600 12px/1.4 system-ui,sans-serif;white-space:normal;text-transform:none;letter-spacing:normal;max-width:100%;width:auto;height:auto;text-align:center}
.u60-p2-flow .fp-btn:hover:not(:disabled),.u60-p2-flow .fp-btn[aria-pressed=true]{background:var(--tint);border-color:var(--accent)}
.u60-p2-flow .fp-btn:disabled{opacity:.42;cursor:default}
.u60-p2-flow .fp-btn:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.u60-p2-flow .fp-btn.fp-ref{padding:1px 5px;min-height:24px;border-color:transparent;background:var(--tint);font-variant-numeric:tabular-nums}
.u60-p2-flow .fp-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,245px),1fr));gap:8px}
.u60-p2-flow .fp-card{display:flex;flex-direction:column;align-items:stretch;padding:10px;gap:5px;border:1px solid var(--line);border-radius:10px;background:var(--soft)}
.u60-p2-flow .fp-card.fp-active{border-color:var(--accent);background:var(--tint)}
.u60-p2-flow .fp-card .fp-tools{margin-top:auto;gap:5px}
.u60-p2-flow .fp-ok{color:var(--good)}.u60-p2-flow .fp-warn{color:var(--warn)}.u60-p2-flow .fp-hint{color:var(--hint)}.u60-p2-flow .fp-muted{color:var(--dim)}
.u60-p2-flow .fp-list{max-height:68vh;overflow:auto;overscroll-behavior:contain;position:relative;scrollbar-gutter:stable;overflow-anchor:none}
.u60-p2-flow .fp-row,.u60-p2-flow .fp-axis{display:grid;grid-template-columns:var(--clock) minmax(0,1fr);border-top:1px solid var(--line)}
.u60-p2-flow .fp-axis{position:sticky;top:0;z-index:2;text-align:center;background:var(--soft);border-bottom:1px solid var(--line);font-size:12px;font-weight:650;padding:9px 0;align-items:center}
.u60-p2-flow .fp-cols{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));align-items:center}
.u60-p2-flow .fp-time{background:var(--soft);font-size:12px;color:var(--dim);padding:8px;text-align:right;font-variant-numeric:tabular-nums;border-right:1px solid var(--line)}
.u60-p2-flow .fp-time strong{display:block;color:var(--ink);font-size:12px}
.u60-p2-flow .fp-time .fp-ref{margin-top:5px}
.u60-p2-flow .fp-track{position:relative;height:25px;background-image:linear-gradient(90deg,transparent calc(50% - .5px),var(--line) calc(50% - .5px),var(--line) calc(50% + .5px),transparent calc(50% + .5px));background-size:25% 100%}
.u60-p2-flow .fp-arrow{position:absolute;top:12px;left:12.5%;border-top:2px solid currentColor;color:var(--accent)}
.u60-p2-flow .fp-nas .fp-arrow{color:var(--good)}
.u60-p2-flow .fp-arrow::before,.u60-p2-flow .fp-arrow::after{content:'';position:absolute}
.u60-p2-flow .fp-arrow::before{left:-3px;top:-4px;width:6px;height:6px;background:currentColor;border-radius:50%}
.u60-p2-flow .fp-arrow::after{right:-1px;top:-5px;border-left:7px solid currentColor;border-block:4px solid transparent}
.u60-p2-flow .fp-downlink{transform:scaleX(-1)}
.u60-p2-flow .fp-arrow.fp-unknown{border-top-style:dashed;color:var(--dim)}
.u60-p2-flow .fp-unknown::before,.u60-p2-flow .fp-unknown::after{display:none}
.u60-p2-flow .fp-body{margin:0 12px 9px;padding-left:9px;border-left:3px solid var(--accent)}
.u60-p2-flow .fp-nas .fp-body{border-color:var(--good)}
.u60-p2-flow .fp-child .fp-body{border-left-style:dotted;margin-left:24px}
.u60-p2-flow .fp-title{font-weight:650;font-size:13px;line-height:1.45}
.u60-p2-flow .fp-layer{font-size:11px;color:var(--accent);font-weight:700}
.u60-p2-flow .fp-nas .fp-layer{color:var(--good)}
.u60-p2-flow .fp-meta{gap:3px 7px;margin-top:4px}
.u60-p2-flow .fp-footer{padding:10px 14px;border-top:1px solid var(--line)}
.u60-p2-flow .fp-empty{padding:32px 14px;text-align:center;background:var(--soft);color:var(--dim)}
@container(max-width:520px){.u60-p2-flow .fp-row,.u60-p2-flow .fp-axis{--clock:72px}.u60-p2-flow .fp-axis,.u60-p2-flow .fp-time,.u60-p2-flow .fp-time strong{font-size:11px}.u60-p2-flow .fp-time{padding:8px 4px}.u60-p2-flow .fp-body{margin-right:7px;margin-left:7px}.u60-p2-flow .fp-child .fp-body{margin-left:14px}.u60-p2-flow .fp-top{padding:10px}.u60-p2-flow .fp-cards{grid-template-columns:1fr}}
`;
    doc.head.appendChild(style);
  }
  const state = root.__u60FlowState || (root.__u60FlowState = {
    page: 0, procPage: 0, selected: '', fold: true, expanded: new Set()
  });
  const events = model.events || [], procedures = model.procedures || [];
  const pageSize = 32, cardSize = root.clientWidth < 560 ? 1 : root.clientWidth < 835 ? 2 : 3;
  function el(tag, cls, text) {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = String(text);
    return node;
  }
  function add(parent, tag, cls, text) {
    const node = el(tag, cls, text);
    parent.appendChild(node);
    return node;
  }
  function button(parent, text, action, key, pressed) {
    const b = add(parent, 'button', 'fp-btn', text);
    b.type = 'button';
    b.onclick = action;
    if (key) b.dataset.flowKey = key;
    if (pressed != null) b.setAttribute('aria-pressed', String(pressed));
    return b;
  }
  function ref(parent, seq, label, key) {
    if (!Number.isInteger(seq) || seq < 1) return;
    const b = button(parent, (label || '') + '#' + seq, () => openDetail(seq), key + ':' + seq);
    b.classList.add('fp-ref');
    b.title = '查看原始记录 #' + seq;
  }
  function refs(parent, ids, key) {
    const unique = [...new Set(ids || [])];
    if (!unique.length) return;
    const expanded = state.expanded.has(key);
    for (const id of unique.slice(0, expanded ? unique.length : 4)) ref(parent, id, '', key);
    if (unique.length > 4) button(parent, expanded ? '收起关联' : '另 ' + (unique.length - 4) + ' 条', () => toggle(key), key);
  }
  function toggle(key) {
    if (state.expanded.has(key)) state.expanded.delete(key); else state.expanded.add(key);
    draw();
  }
  function procKey(p) { return JSON.stringify([p.rat, p.title, p.key, (p.refs || [])[0]]); }
  function ms(n) { return Number.isFinite(n) ? n + ' ms' : '—'; }
  function nav(parent, prop, pages) {
    const bar = add(parent, 'div', 'fp-tools');
    const go = delta => { state[prop] += delta; draw(prop === 'page'); };
    button(bar, '上一页', () => go(-1), prop + '-prev').disabled = !state[prop];
    add(bar, 'span', 'fp-dim', (state[prop] + 1) + ' / ' + pages);
    button(bar, '下一页', () => go(1), prop + '-next').disabled = state[prop] >= pages - 1;
  }
  function draw(resetScroll) {
    const oldList = root.querySelector('.fp-list');
    const y = !resetScroll && oldList ? oldList.scrollTop : 0;
    const focus = root.contains(doc.activeElement) && doc.activeElement.dataset.flowKey;
    const box = el('div', 'u60-p2-flow');
    const top = add(box, 'div', 'fp-top');
    const selected = state.selected && procedures.find(p => procKey(p) === state.selected);
    if (!selected) state.selected = '';
    const head = add(top, 'div', 'fp-bar');
    add(head, 'span', 'fp-heading', '流程摘要 · ' + procedures.length);
    const pages = Math.max(1, Math.ceil(procedures.length / cardSize));
    state.procPage = Math.min(state.procPage, pages - 1);
    if (pages > 1) nav(head, 'procPage', pages);
    if (procedures.length) {
      const cards = add(top, 'div', 'fp-cards');
      for (const p of procedures.slice(state.procPage * cardSize, (state.procPage + 1) * cardSize)) {
        const key = procKey(p), active = p === selected;
        const card = add(cards, 'div', 'fp-card' + (active ? ' fp-active' : ''));
        const bar = add(card, 'div', 'fp-bar');
        add(bar, 'strong', '', [p.rat, p.title, p.key].filter(x => x != null && x !== '').join(' · '));
        const status = p.status === 'complete' ? ['ok', '步骤齐全'] : p.status === 'rejected' ? ['warn', '观测到拒绝或失败'] : ['hint', '部分可见'];
        add(bar, 'span', 'fp-' + status[0], status[1]);
        if (p.steps?.length) add(card, 'div', '', p.steps.join(' → '));
        if (p.cause) add(card, 'div', 'fp-warn', p.cause);
        if (p.missing?.length) add(card, 'div', 'fp-dim', '未观测：' + p.missing.join('、'));
        if (Number.isFinite(p.duration)) add(card, 'div', 'fp-dim', '观测跨度 ' + ms(p.duration));
        const controls = add(card, 'div', 'fp-tools');
        button(controls, active ? '显示全部' : '只看此流程', () => {
          state.selected = active ? '' : key; state.page = 0; draw(true);
        }, 'filter:' + key, active);
        refs(controls, p.refs, 'proc:' + key);
      }
    } else if (events.length) add(top, 'div', 'fp-dim', '还没有可识别的流程，以下按接收时间展示。');
    const filter = selected ? new Set(selected.refs || []) : null;
    const rows = [];
    let prev = null, visible = 0, run = null;
    for (const e of events) {
      if (filter && !filter.has(e.seq) && !filter.has(e.parentSeq) && !(e.refs || []).some(id => filter.has(id))) continue;
      visible++;
      const group = state.fold && e.group && !e.depth && !e.parentSeq ? [e.group,e.rat,e.layer,e.channel,e.direction,e.name,e.quality,e.source].join('|') : '';
      const item = { e, prev, group, foldKey: 'batch:' + e.seq, count: 1, end: e.ms };
      if (group && run && run.group === group) {
        run.count++; run.end = e.ms;
        if (run.expanded) rows.push(item);
      } else {
        run = item;
        run.expanded = group && state.expanded.has(item.foldKey);
        rows.push(item);
      }
      prev = e.ms;
    }
    const notes = ['原始记录 ' + (model.rawCount || 0) + (model.total > model.rawCount ? ' / ' + model.total : ''), '流程事件 ' + visible];
    if (model.hiddenHeaders) notes.push('仅日志头 ' + model.hiddenHeaders + ' 条未绘制');
    if (model.pending) notes.push('待解码 ' + model.pending);
    add(top, 'div', 'fp-dim', notes.join(' · '));
    add(top, 'div', 'fp-dim', '按本窗口接收时间排列，Δ 为相邻事件间隔。核心网列为逻辑对端，非接口实测。摘要按观测归组，缺步骤不等于失败。');
    const tools = add(top, 'div', 'fp-tools');
    if (selected) button(tools, '取消筛选 · ' + selected.title, () => { state.selected = ''; state.page = 0; draw(true); }, 'clear');
    button(tools, state.fold ? '展开重复消息' : '折叠寻呼、广播与测量', () => {
      state.fold = !state.fold; state.page = 0; state.expanded.clear(); draw(true);
    }, 'fold', state.fold);
    const count = Math.max(1, Math.ceil(rows.length / pageSize));
    state.page = Math.min(state.page, count - 1);
    if (count > 1) nav(tools, 'page', count);
    if (!rows.length) add(box, 'div', 'fp-empty', selected ? '当前窗口未找到关联消息，请取消筛选。' : model.pending ? '正在解码，稍后会显示时序。' : model.hiddenHeaders ? '只有 DIAG 日志头，无法还原信令正文。' : '暂无可绘制的信令，请先开始采集。');
    const list = add(box, 'div', 'fp-list');
    if (rows.length) {
      const axis = add(list, 'div', 'fp-axis');
      add(axis, 'span', '', '相对时间');
      const cols = add(axis, 'div', 'fp-cols');
      for (const h of ['UE','gNB / eNB','AMF / MME','SMF']) add(cols, 'span', '', h);
    }
    for (const row of rows.slice(state.page * pageSize, (state.page + 1) * pageSize)) {
      const e = row.e, rrc = e.layer === 'RRC', nr = e.rat === 'NR';
      const target = rrc ? 1 : nr && e.layer === '5GSM' ? 3 : 2;
      const peer = rrc ? (nr ? 'gNB' : 'eNB') : target === 3 ? 'SMF' : nr ? 'AMF' : 'MME';
      const dir = e.direction === 'uplink' ? 'uplink' : e.direction === 'downlink' ? 'downlink' : 'unknown';
      const arrow = dir === 'uplink' ? 'UE → ' + peer : dir === 'downlink' ? peer + ' → UE' : '方向未知';
      const line = add(list, 'div', 'fp-row' + (rrc ? '' : ' fp-nas') + (e.depth ? ' fp-child' : ''));
      const time = add(line, 'div', 'fp-time');
      add(time, 'strong', '', ms(e.ms));
      if (Number.isFinite(row.prev) && Number.isFinite(e.ms)) add(time, 'div', '', 'Δ ' + ms(e.ms - row.prev));
      ref(time, e.seq, '', 'seq:' + e.layer + ':' + e.depth);
      const right = add(line, 'div', '');
      const track = add(right, 'div', 'fp-track');
      const shaft = add(track, 'div', 'fp-arrow fp-' + dir);
      shaft.style.width = (target * 25) + '%';
      const body = add(right, 'div', 'fp-body');
      if (e.depth > 1) body.style.marginLeft = '34px';
      add(body, 'div', 'fp-layer', [e.rat, e.layer, arrow, e.channel].filter(Boolean).join(' · '));
      add(body, 'div', 'fp-title', (e.depth ? '↳ ' : '') + e.name);
      const meta = add(body, 'div', 'fp-meta');
      if (e.quality) add(meta, 'strong', 'fp-' + (['ok','warn','hint','muted'].includes(e.level) ? e.level : 'muted'), e.quality);
      if (e.source) add(meta, 'span', '', e.source);
      for (const [key, label] of [['tx','事务'],['psi','PSI'],['pti','PTI']]) if (e[key] != null) add(meta, 'span', '', label + ' ' + e[key]);
      if (e.cause != null) add(meta, 'span', 'fp-warn', '原因：' + e.cause);
      ref(meta, e.parentSeq, '父记录 ', 'parent:' + e.seq);
      refs(meta, (e.refs || []).filter(id => id !== e.seq && id !== e.parentSeq), 'refs:' + e.seq + ':' + e.depth);
      if (row.count > 1) button(meta, row.expanded ? '收起本组' : '×' + row.count + ' · 至 ' + ms(row.end) + ' · 展开', () => toggle(row.foldKey), row.foldKey);
      if (e.hint) add(body, 'div', 'fp-hint', e.hint);
    }
    if (count > 1) nav(add(box, 'div', 'fp-footer'), 'page', count);
    root.replaceChildren(box);
    list.scrollTop = y;
    if (focus) {
      const target = Array.from(root.querySelectorAll('[data-flow-key]')).find(b => b.dataset.flowKey === focus);
      if (target && !target.disabled) target.focus({ preventScroll: true });
    }
  }
  draw();
}

// Switch views without issuing any per-record detail requests. The existing
// raw list owns its own filters; the diagram uses the whole current window.
function mount(root, raw, items, status, openDetail) {
  if (!root || !raw) return;
  let ui = root.__flowUI;
  if (!ui) {
    const doc = root.ownerDocument;
    const bar = doc.createElement('div');
    bar.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;margin:8px 0 12px';
    const plot = doc.createElement('div');
    ui = root.__flowUI = {plot, buttons:[], tab:0};
    ['信令时序图','原始记录'].forEach((name, index) => {
      const button = doc.createElement('button');
      button.type = 'button'; button.textContent = name;
      button.style.cssText = 'cursor:pointer;flex:1;min-width:100px;max-width:180px;border:1px solid #7187a6;border-radius:8px;padding:7px;font:600 13px system-ui;height:auto';
      button.onclick = () => { ui.tab = index; ui.update(); };
      ui.buttons.push(button); bar.appendChild(button);
    });
    root.append(bar,plot);
  }
  ui.update = () => {
    const show = ui.tab === 0;
    ui.buttons.forEach((b,i) => {
      b.style.background = i === ui.tab ? '#2158ad' : 'transparent';
      b.style.color = i === ui.tab ? 'white' : 'inherit';
      b.setAttribute('aria-pressed', String(i === ui.tab));
    });
    raw.style.display = show ? 'none' : '';
    ui.plot.hidden = !show;
    if (!show) return;
    const cid = status.capture_id || items[0]?.capture_id;
    if (ui.cid !== cid) { ui.cid = cid; delete ui.plot.__u60FlowState; ui.signature = null; }
    const signature = JSON.stringify([cid,status.count,items]);
    if (signature === ui.signature) return;
    const model = buildFlow(items, status);
    renderFlow(ui.plot,model,seq => openDetail(seq,cid));
    ui.signature = signature;
  };
  ui.update();
}
const api = {buildFlow,source,quality,evidence,mount,renderFlow};
if (typeof module !== 'undefined' && module.exports) module.exports = api;
else global.U60SignalFlow = api;
})(typeof window === 'undefined' ? globalThis : window);
