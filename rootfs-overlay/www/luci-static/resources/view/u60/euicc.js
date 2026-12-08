'use strict';
'require view';
'require dom';
'require poll';
'require rpc';
'require ui';

var callProfiles = rpc.declare({
	object: 'u60.euicc',
	method: 'profiles',
	expect: { '': {} }
});

var callCardInfo = rpc.declare({
	object: 'u60.euicc',
	method: 'card_info',
	params: [ 'full_eid' ],
	expect: { '': {} }
});

var callJob = rpc.declare({
	object: 'u60.euicc',
	method: 'job',
	reject: true,
	expect: { '': {} }
});

var callDownload = rpc.declare({
	object: 'u60.euicc',
	method: 'download',
	params: [ 'activation_code', 'confirm_code', 'imei', 'trust_profile' ],
	reject: true,
	expect: { '': {} }
});

var callEnable = rpc.declare({
	object: 'u60.euicc',
	method: 'enable',
	params: [ 'iccid' ],
	reject: true,
	expect: { '': {} }
});

var callDisable = rpc.declare({
	object: 'u60.euicc',
	method: 'disable',
	params: [ 'iccid' ],
	reject: true,
	expect: { '': {} }
});

var callDelete = rpc.declare({
	object: 'u60.euicc',
	method: 'delete',
	params: [ 'iccid', 'trust_profile' ],
	reject: true,
	expect: { '': {} }
});

var callNickname = rpc.declare({
	object: 'u60.euicc',
	method: 'nickname',
	params: [ 'iccid', 'nickname' ],
	reject: true,
	expect: { '': {} }
});

var callNotifySync = rpc.declare({
	object: 'u60.euicc',
	method: 'notify_sync',
	params: [ 'trust_profile' ],
	reject: true,
	expect: { '': {} }
});

/* Use <div> / <span> instead of <button> or <h3> inside cards so Argon Theme's
 * global button/heading CSS rules never clip heights or distort flex layouts. */
var EUICC_CSS = [
	'.u60-eu-body { --eu-hero-bg:var(--surface-raised, var(--surface-color, #ffffff)); display:flex; flex-direction:column; gap:16px; }',
	'[data-darkmode="true"] .u60-eu-body { --eu-hero-bg:var(--surface-raised, var(--surface-color, #1e293b)); }',
	'.u60-eu-hero { padding:18px 22px; border-radius:14px; background-color:var(--eu-hero-bg); background-image:linear-gradient(135deg, rgba(37,99,235,0.10), rgba(16,185,129,0.07)); border:1px solid rgba(59,130,246,0.28); box-shadow:var(--section-shadow, 0 4px 12px rgba(15,23,42,0.04)); display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:14px; }',
	'.u60-eu-sec { margin:0 !important; padding:20px 22px !important; border-radius:14px !important; display:flex; flex-direction:column; gap:14px; }',
	'.u60-eu-sec-hdr { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; padding-bottom:10px; border-bottom:1px solid rgba(148,163,184,0.18); }',
	'.u60-eu-sec-title { font-size:16px; font-weight:700; line-height:1.35; display:flex; align-items:center; gap:8px; }',
	'.u60-eu-sub { margin:0; font-size:12.5px; opacity:0.74; line-height:1.55; }',
	'.u60-eu-meta-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(205px, 1fr)); gap:10px; }',
	'.u60-eu-meta-box { padding:11px 14px; border-radius:11px; border:1px solid rgba(148,163,184,0.22); background:rgba(148,163,184,0.05); display:flex; flex-direction:column; gap:4px; min-width:0; }',
	'.u60-eu-meta-lbl { font-size:11.5px; opacity:0.65; font-weight:600; }',
	'.u60-eu-meta-val { font-size:13px; font-weight:700; word-break:break-all; line-height:1.35; }',
	'.u60-eu-meta-val.is-row { display:flex; align-items:center; justify-content:space-between; gap:8px; }',
	'.u60-eu-pill { display:inline-flex; align-items:center; justify-content:center; gap:5px; padding:6px 13px; border-radius:999px; font-size:12.5px; font-weight:600; line-height:1.25; border:1px solid rgba(148,163,184,0.34); background:rgba(148,163,184,0.08); cursor:pointer; user-select:none; transition:all 0.16s ease; white-space:nowrap; }',
	'.u60-eu-pill:hover { border-color:#3b82f6; background:rgba(59,130,246,0.12); }',
	'.u60-eu-pill.is-primary { background:#2563eb; border-color:#2563eb; color:#ffffff !important; box-shadow:0 2px 8px rgba(37,99,235,0.24); }',
	'.u60-eu-pill.is-primary:hover { background:#1d4ed8; border-color:#1d4ed8; }',
	'.u60-eu-pill.is-success { background:rgba(16,185,129,0.14); border-color:rgba(16,185,129,0.42); color:#059669; }',
	'.u60-eu-pill.is-warn { background:rgba(245,158,11,0.14); border-color:rgba(245,158,11,0.45); color:#d97706; }',
	'.u60-eu-pill.is-danger { background:rgba(239,68,68,0.10); border-color:rgba(239,68,68,0.36); color:#dc2626; }',
	'.u60-eu-pill.is-danger:hover { background:#dc2626; border-color:#dc2626; color:#ffffff !important; }',
	'.u60-eu-pill.is-disabled { opacity:0.42; cursor:not-allowed; pointer-events:none; }',
	'.u60-eu-badge { display:inline-flex; align-items:center; gap:5px; padding:3px 10px; border-radius:999px; font-size:11.5px; font-weight:700; line-height:1.3; }',
	'.u60-eu-badge.ok { background:rgba(16,185,129,0.16); color:#059669; border:1px solid rgba(16,185,129,0.35); }',
	'.u60-eu-badge.off { background:rgba(148,163,184,0.14); opacity:0.78; border:1px solid rgba(148,163,184,0.28); }',
	'.u60-eu-badge.warn { background:rgba(245,158,11,0.16); color:#d97706; border:1px solid rgba(245,158,11,0.38); }',
	'.u60-eu-badge.busy { background:rgba(59,130,246,0.16); color:#2563eb; border:1px solid rgba(59,130,246,0.38); }',
	'.u60-eu-list { display:flex; flex-direction:column; gap:10px; }',
	'.u60-eu-prof { padding:14px 16px; border-radius:12px; border:1.5px solid rgba(148,163,184,0.24); background:rgba(148,163,184,0.04); display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:12px; transition:all 0.16s ease; }',
	'.u60-eu-prof.is-enabled { border-color:#10b981; background:linear-gradient(135deg, rgba(16,185,129,0.12), rgba(59,130,246,0.05)); box-shadow:0 3px 12px rgba(16,185,129,0.10); }',
	'.u60-eu-prof-main { display:flex; flex-direction:column; gap:4px; min-width:220px; flex:1; }',
	'.u60-eu-prof-title { font-size:14.5px; font-weight:700; display:flex; align-items:center; flex-wrap:wrap; gap:8px; }',
	'.u60-eu-prof-meta { font-size:12px; opacity:0.74; display:flex; align-items:center; flex-wrap:wrap; gap:10px; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; }',
	'.u60-eu-prof-acts { display:flex; align-items:center; flex-wrap:wrap; gap:8px; }',
	'.u60-eu-banner { padding:12px 16px; border-radius:11px; font-size:13px; line-height:1.55; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; }',
	'.u60-eu-banner.info { background:rgba(59,130,246,0.11); border:1px solid rgba(59,130,246,0.34); }',
	'.u60-eu-banner.warn { background:rgba(245,158,11,0.12); border:1px solid rgba(245,158,11,0.38); }',
	'.u60-eu-banner.err { background:rgba(239,68,68,0.11); border:1px solid rgba(239,68,68,0.36); }',
	'.u60-eu-form-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(240px, 1fr)); gap:14px; }',
	'.u60-eu-field { display:flex; flex-direction:column; gap:6px; }',
	'.u60-eu-label { font-size:12.5px; font-weight:600; opacity:0.86; display:flex; justify-content:space-between; align-items:center; gap:8px; }',
	'.u60-eu-input { width:100%; box-sizing:border-box; padding:9px 12px; border-radius:9px; border:1px solid rgba(148,163,184,0.36); background:rgba(148,163,184,0.05); color:inherit; font-size:13px; line-height:1.4; outline:none; }',
	'.u60-eu-input:focus { border-color:#3b82f6; box-shadow:0 0 0 2px rgba(59,130,246,0.16); }',
	'.u60-eu-trust-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(215px, 1fr)); gap:10px; }',
	'.u60-eu-trust-card { padding:11px 14px; border-radius:11px; border:1.5px solid rgba(148,163,184,0.26); background:rgba(148,163,184,0.04); cursor:pointer; user-select:none; display:flex; flex-direction:column; gap:4px; transition:all 0.15s ease; }',
	'.u60-eu-trust-card:hover { border-color:rgba(59,130,246,0.6); }',
	'.u60-eu-trust-card.is-active { border-color:#2563eb; background:linear-gradient(135deg, rgba(37,99,235,0.15), rgba(14,165,233,0.06)); box-shadow:0 3px 10px rgba(37,99,235,0.12); }'
].join('\n');

var TRUST_OPTIONS = [
	{
		id: 'gsma',
		title: 'GSMA 通用 CI + 公共 CA（推荐）',
		desc: '适用绝大多数海外漫游卡、RedteaGO、ClubSim、Airalo 等标准商用 eSIM'
	},
	{
		id: 'china',
		title: '中国 eSIM 根证书组',
		desc: '内置泰尔 (CIITC)、中国移动 (CMCA)、中国联通 CI，适用国内运营商写卡'
	},
	{
		id: 'entrust',
		title: 'Entrust eSIM 根证书',
		desc: '适用采用 Entrust SGP.22 Root CI 签发的部分海外运营商 Profile'
	},
	{
		id: 'system',
		title: '仅系统公共 Web CA',
		desc: '适用仅使用标准公网 HTTPS 证书的专网或测试 SM-DP+ 服务器'
	}
];

var ERROR_MESSAGES = {
	backend_missing: '内置 eUICC LPA 后端 (/usr/libexec/u60-lpac) 未就绪。',
	sim_absent: '外插实体卡槽未检测到 SIM 卡，请先插入可写卡的实体 eUICC（如 9eSIM / 5ber / eSTK.me / Xesim）。',
	not_euicc: '当前外插卡槽插入的是普通实体 SIM 卡（无 ISD-R eUICC 应用）。插入支持 SGP.22 的可插拔实体写卡即可在此管理与下载 eSIM。',
	busy: '后台正在执行另一项 eUICC 读写任务，请稍候完成后再试。',
	invalid_input: '激活码或参数格式无效，请检查是否形如 LPA:1$服务器域名$匹配码。',
	invalid_imei: '选填的 IMEI 需为 14～16 位纯数字。',
	invalid_trust: '所选 SM-DP+ 根证书组无效。',
	trust_unavailable: '设备上缺少对应的根证书文件，请检查 /usr/share/u60-euicc/trust。',
	tls_untrusted: 'SM-DP+ 服务器 TLS 证书校验未通过！请切换下方匹配的「SM-DP+ 根证书组」（如国内卡选「中国 eSIM 根证书组」）。',
	confirmation_required: '该激活码要求提供「确认码 (Confirmation Code)」，请展开下方高级选填项填入后重试。',
	server_connection: '无法连接 SM-DP+ 发卡服务器，请检查当前网络连接或代理分流规则。',
	server_rejected: 'SM-DP+ 服务器拒绝下发 Profile（激活码可能已被使用、已过期、确认码不符或需绑定指定 IMEI）。',
	card_unavailable: '无法打开外插卡槽 eUICC 逻辑通道，请确认卡片接触良好且未被其他程序占用。',
	card_install: 'Profile 下载完成但写入 eUICC 芯片失败（可能是卡片剩余存储空间不足）。',
	enable_failed: '启用 Profile 失败，请刷新列表后重试。',
	disable_failed: '停用 Profile 失败，请刷新列表后重试。',
	delete_failed: '删除 Profile 失败（请确认该 Profile 已处于停用状态）。',
	timeout: '读写卡片或连接 SM-DP+ 超时，请检查网络连通性后刷新列表确认状态。',
	job_failed: '无法启动后台写卡任务，请稍后重试。',
	rpc_failed: '未能确认 eUICC 管理服务的回复，请刷新列表并查看任务状态。',
	lpac_failed: 'eUICC 指令执行返回异常，请刷新列表查看最新状态。'
};

var ACTION_LABELS = {
	download: '下载并写入 Profile',
	enable: '启用 Profile',
	disable: '停用 Profile',
	delete: '删除 Profile',
	notify_sync: '同步待发通知'
};

function errText(code) {
	return ERROR_MESSAGES[code] || ('操作未成功（错误码：' + (code || 'unknown') + '）');
}

function toastMsg(msg, kind) {
	try {
		var note = ui.addNotification(null, E('p', msg), kind || 'info');
		if ((kind || 'info') === 'info') {
			window.setTimeout(function() {
				if (note && note.parentNode) note.parentNode.removeChild(note);
			}, 2800);
		}
		return note;
	} catch (e) {
		return null;
	}
}

function copyToClipboard(text, label) {
	if (!text) return;
	if (navigator.clipboard && navigator.clipboard.writeText) {
		navigator.clipboard.writeText(text).then(function() {
			toastMsg((label || '内容') + ' 已复制到剪贴板');
		}).catch(function() {
			window.prompt('请手动复制 ' + (label || ''), text);
		});
	} else {
		window.prompt('请手动复制 ' + (label || ''), text);
	}
}

function formatEid(eid) {
	var s = String(eid || '').replace(/\s+/g, '');
	if (!s) return '—';
	return s.replace(/(.{4})/g, '$1 ').trim();
}

function formatNvm(bytes) {
	var n = Number(bytes);
	if (!(n >= 0)) return '—';
	return (n / 1024).toFixed(1) + ' KB';
}

function maskIccid(iccid, revealed) {
	var s = String(iccid || '');
	if (!s) return '—';
	if (revealed) return s;
	return s.length > 6 ? ('•••• •••• •••• ' + s.slice(-6)) : s;
}

function extractActivationCode(raw) {
	var s = String(raw || '').trim();
	if (!s) return '';
	var m = s.match(/LPA:1\$[^\s"'<>]+/i);
	if (m) return 'LPA:' + m[0].slice(4);
	var m2 = s.match(/\b1\$[A-Za-z0-9.:-]+\$[A-Za-z0-9._$-]+/);
	if (m2) return 'LPA:' + m2[0];
	if (s.indexOf('$') > 0 && !/^LPA:/i.test(s))
		return 'LPA:1$' + s;
	return s;
}

var STRICT_LPA_RE = /^LPA:1\$[A-Za-z0-9.:-]{1,253}\$[A-Za-z0-9._-]{0,128}(\$[A-Za-z0-9.:_-]{0,128}){0,3}$/;

function decodeActivationImage(file) {
	if (!file || file.size === 0 || file.size > 8 * 1024 * 1024 ||
	    !/^image\/(png|jpeg|webp)$/.test(file.type || ''))
		return Promise.reject(new Error('invalid_image'));

	return L.require('u60.jsqr').then(function(decoder) {
		return createImageBitmap(file).then(function(bitmap) {
			try {
				var canvas = document.createElement('canvas');
				var scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
				canvas.width = Math.max(1, Math.round(bitmap.width * scale));
				canvas.height = Math.max(1, Math.round(bitmap.height * scale));
				var ctx = canvas.getContext('2d', { willReadFrequently: true });
				ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
				var px = ctx.getImageData(0, 0, canvas.width, canvas.height);
				var qr = decoder.decode(px.data, px.width, px.height);
				var raw = qr && qr.data ? qr.data.trim() : '';
				if (!raw) throw new Error('no_qr');
				var norm = /^1\$/.test(raw) ? ('LPA:' + raw) : (/^lpa:1\$/i.test(raw) ? ('LPA:' + raw.slice(4)) : raw);
				if (!STRICT_LPA_RE.test(norm))
					throw new Error('not_lpa');
				return norm;
			} finally {
				if (bitmap && bitmap.close) bitmap.close();
			}
		});
	});
}

return view.extend({
	dataState: null,
	jobState: null,
	selectedTrust: 'gsma',
	revealedIccids: {},
	fullEidCache: '',
	eidRevealed: false,
	showChipDetail: false,
	showSecret: false,
	showAdvanced: false,
	qrImportSeq: 0,
	lastHandledJobTs: 0,
	switchRefreshUntil: 0,

	load: function() {
		return Promise.all([
			L.resolveDefault(callProfiles(), { ok: false, error: 'lpac_failed' }),
			L.resolveDefault(callJob(), { phase: 'idle' })
		]);
	},

	refreshAll: function(silent) {
		var self = this;
		return Promise.all([
			L.resolveDefault(callProfiles(), { ok: false, error: 'lpac_failed' }),
			L.resolveDefault(callJob(), { phase: 'idle' })
		]).then(function(res) {
			self.dataState = res[0] || {};
			self.jobState = res[1] || { phase: 'idle' };
			if (self.dataState && self.dataState.ok)
				self.switchRefreshUntil = 0;
			self.fullEidCache = (self.dataState && self.dataState.eid) || '';
			self.eidRevealed = false;
			if (self.jobState.updated)
				self.lastHandledJobTs = self.jobState.updated;
			self.rerenderSections();
			if (!silent)
				toastMsg('已刷新外插 eUICC 卡片状态');
		});
	},

	pollJobTick: function() {
		var self = this;
		return L.resolveDefault(callJob(), null).then(function(job) {
			if (!job || !job.phase) {
				if (self.switchRefreshUntil && Date.now() >= self.switchRefreshUntil) {
					self.switchRefreshUntil = 0;
					self.dataState = { ok: false, error: 'rpc_failed' };
					self.rerenderSections();
				}
				return;
			}
			var prevPhase = (self.jobState && self.jobState.phase) || 'idle';
			self.jobState = job || { phase: 'idle' };
			var curPhase = self.jobState.phase || 'idle';

			if (curPhase === 'queued' || curPhase === 'running') {
				self.renderBannerArea();
				self.updateButtonsBusyState();
				return;
			}

			if (self.switchRefreshUntil)
				return self.refreshAfterSwitch();

			if ((prevPhase === 'queued' || prevPhase === 'running') ||
			    (self.jobState.updated && self.jobState.updated !== self.lastHandledJobTs && (curPhase === 'done' || curPhase === 'error'))) {
				self.lastHandledJobTs = self.jobState.updated || Date.now();
				var actLbl = ACTION_LABELS[self.jobState.action] || 'eUICC 操作';
				if (curPhase === 'done') {
					if (self.jobState.action === 'enable' || self.jobState.action === 'disable') {
						self.switchRefreshUntil = Date.now() + 45000;
						self.rerenderSections();
						return self.refreshAfterSwitch();
					}
					toastMsg(actLbl + '已完成！');
					if (self.actInputEl && self.jobState.action === 'download') {
						self.actInputEl.value = '';
						if (self.ccInputEl) self.ccInputEl.value = '';
					}
				} else if (curPhase === 'error') {
					toastMsg(actLbl + '失败：' + errText(self.jobState.error), 'warning');
				}
				return L.resolveDefault(callProfiles(), { ok: false, error: 'lpac_failed' }).then(function(prof) {
					self.dataState = prof || {};
					self.rerenderSections();
				});
			}
		});
	},

	refreshAfterSwitch: function() {
		var self = this;
		return L.resolveDefault(callProfiles(), { ok: false, error: 'rpc_failed' }).then(function(prof) {
			if (prof && prof.ok) {
				self.switchRefreshUntil = 0;
				self.dataState = prof;
				self.rerenderSections();
				toastMsg('已重新读取 eUICC Profile。');
			} else if (Date.now() >= self.switchRefreshUntil) {
				self.switchRefreshUntil = 0;
				self.dataState = { ok: false, error: (prof && prof.error) || 'rpc_failed' };
				self.rerenderSections();
			}
		});
	},

	isJobBusy: function() {
		var ph = (this.jobState && this.jobState.phase) || 'idle';
		return !!this.switchRefreshUntil || ph === 'queued' || ph === 'running';
	},

	startQueuedAction: function(promise, startHint) {
		var self = this;
		return promise.then(function(res) {
			if (!res || !res.ok) {
				toastMsg(errText((res && res.error) || 'rpc_failed'), 'warning');
				return;
			}
			self.jobState = {
				phase: 'running',
				step: startHint || '正在启动后台读写任务…',
				updated: Math.floor(Date.now() / 1000)
			};
			self.rerenderSections();
		}).catch(function() {
			toastMsg(errText('rpc_failed'), 'warning');
		});
	},

	openConfirmModal: function(title, paragraphs, confirmLabel, danger, onConfirm) {
		var body = [ E('h4', {}, title) ];
		(paragraphs || []).forEach(function(txt) {
			body.push(E('p', { 'style': 'margin:8px 0; line-height:1.6; font-size:13.5px;' }, txt));
		});
		body.push(E('div', { 'style': 'display:flex; justify-content:flex-end; gap:10px; margin-top:16px;' }, [
			E('span', {
				'class': 'u60-eu-pill',
				'click': function() { ui.hideModal(); }
			}, '取消'),
			E('span', {
				'class': 'u60-eu-pill ' + (danger ? 'is-danger' : 'is-primary'),
				'click': function() {
					ui.hideModal();
					onConfirm();
				}
			}, confirmLabel || '确认')
		]));
		ui.showModal(null, body);
	},

	openNicknameModal: function(prof) {
		var self = this;
		var inp = E('input', {
			'class': 'u60-eu-input',
			'type': 'text',
			'maxlength': '64',
			'value': prof.nickname || '',
			'placeholder': prof.name || prof.provider || '输入自定义备注名称（留空则恢复默认名称）'
		});
		ui.showModal(null, [
			E('h4', {}, '修改 Profile 备注名称'),
			E('p', { 'style': 'margin:6px 0 10px; font-size:12.5px; opacity:0.75;' },
				'ICCID：' + prof.id + (prof.provider ? (' · 运营商：' + prof.provider) : '')),
			inp,
			E('div', { 'style': 'display:flex; justify-content:flex-end; gap:10px; margin-top:16px;' }, [
				E('span', { 'class': 'u60-eu-pill', 'click': function() { ui.hideModal(); } }, '取消'),
				E('span', {
					'class': 'u60-eu-pill is-primary',
					'click': function() {
						var val = (inp.value || '').trim();
						ui.hideModal();
						callNickname(prof.id, val).then(function(res) {
							if (res && res.ok) {
								toastMsg('备注名称已写入 eUICC 芯片');
								self.refreshAll(true);
							} else {
								toastMsg(errText((res && res.error) || 'rpc_failed'), 'warning');
							}
						}).catch(function() {
							toastMsg(errText('rpc_failed'), 'warning');
						});
					}
				}, '保存备注')
			])
		]);
	},

	buildHeroContent: function() {
		var self = this;
		var d = this.dataState || {};
		var busy = this.isJobBusy();
		var profiles = Array.isArray(d.profiles) ? d.profiles : [];
		var activeProf = profiles.filter(function(p) { return p.enabled; })[0];

		var statusBadge;
		if (busy) {
			statusBadge = E('span', { 'class': 'u60-eu-badge busy' }, '读写任务进行中');
		} else if (d.ok) {
			statusBadge = E('span', { 'class': 'u60-eu-badge ok' },
				'eUICC 已就绪 · 共 ' + profiles.length + ' 张配置' + (activeProf ? ('（当前启用：' + activeProf.label + '）') : ''));
		} else if (d.error === 'not_euicc') {
			statusBadge = E('span', { 'class': 'u60-eu-badge warn' }, '当前为普通实体 SIM 卡');
		} else if (d.error === 'sim_absent') {
			statusBadge = E('span', { 'class': 'u60-eu-badge off' }, '外插卡槽未插卡');
		} else {
			statusBadge = E('span', { 'class': 'u60-eu-badge warn' }, '待检测 / 暂不可用');
		}

		var rightActs = [];
		if (d.ok && Number(d.pending_notifications) > 0) {
			rightActs.push(E('span', {
				'class': 'u60-eu-pill is-warn' + (busy ? ' is-disabled' : ''),
				'title': '向发卡运营商 SM-DP+ 回报待处理的安装/启用/删除通知，释放激活码重下额度',
				'click': function() {
					if (self.isJobBusy()) return;
					self.startQueuedAction(
						callNotifySync(self.selectedTrust || 'gsma'),
						'正在向 SM-DP+ 同步待发通知…'
					);
				}
			}, '同步通知 (' + d.pending_notifications + ')'));
		}
		if (d.ok) {
			rightActs.push(E('span', {
				'class': 'u60-eu-pill',
				'click': function() {
					self.showChipDetail = !self.showChipDetail;
					if (self.heroWrap) dom.content(self.heroWrap, self.buildHeroContent());
				}
			}, self.showChipDetail ? '收起芯片与 CI 详情 ▴' : '芯片与 CI 详情 ▾'));
		}
		rightActs.push(E('span', {
			'class': 'u60-eu-pill' + (busy ? ' is-disabled' : ''),
			'click': function() {
				if (!self.isJobBusy()) self.refreshAll(false);
			}
		}, '刷新列表'));

		var fetchFullEidThen = function(cb) {
			if (self.fullEidCache && /^[0-9]{32}$/.test(self.fullEidCache)) {
				cb(self.fullEidCache);
				return;
			}
			if (self.isJobBusy()) return;
			callCardInfo(true).then(function(res) {
				if (res && res.ok && /^[0-9]{32}$/.test(res.eid || '')) {
					self.fullEidCache = res.eid;
					cb(res.eid);
				} else {
					toastMsg(errText(res && res.error), 'warning');
				}
			}).catch(function() {
				toastMsg('读取完整 EID 失败', 'warning');
			});
		};

		var eidDisplay = '—';
		if (d.eid_tail || this.fullEidCache) {
			eidDisplay = (this.eidRevealed && this.fullEidCache)
				? formatEid(this.fullEidCache)
				: ('•••• •••• •••• ' + (d.eid_tail || this.fullEidCache.slice(-4)));
		}

		var eidActs = [];
		if (d.eid_tail || this.fullEidCache) {
			eidActs.push(E('span', {
				'class': 'u60-eu-pill',
				'style': 'padding:2px 8px; font-size:11px;',
				'click': function() {
					if (self.eidRevealed) {
						self.eidRevealed = false;
						if (self.heroWrap) dom.content(self.heroWrap, self.buildHeroContent());
						return;
					}
					fetchFullEidThen(function() {
						self.eidRevealed = true;
						if (self.heroWrap) dom.content(self.heroWrap, self.buildHeroContent());
					});
				}
			}, this.eidRevealed ? '隐藏' : '显示'));
			eidActs.push(E('span', {
				'class': 'u60-eu-pill',
				'style': 'padding:2px 8px; font-size:11px;',
				'click': function() {
					fetchFullEidThen(function(full) { copyToClipboard(full, 'EID'); });
				}
			}, '复制'));
		}

		var makerLabel = d.ok
			? ((d.manufacturer || '未知厂商') + (d.issuer_prefix ? (' (' + d.issuer_prefix + ')') : ''))
			: '—';

		var metaCards = [
			E('div', { 'class': 'u60-eu-meta-box' }, [
				E('span', { 'class': 'u60-eu-meta-lbl' }, '卡片 EID（默认遮蔽防泄漏）'),
				E('div', { 'class': 'u60-eu-meta-val is-row' }, [
					E('span', { 'style': 'font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12px;' }, eidDisplay),
					E('div', { 'style': 'display:flex; gap:4px; flex-shrink:0;' }, eidActs)
				])
			]),
			E('div', { 'class': 'u60-eu-meta-box' }, [
				E('span', { 'class': 'u60-eu-meta-lbl' }, '芯片方案商（依 EID 目录）'),
				E('div', { 'class': 'u60-eu-meta-val' }, makerLabel)
			]),
			E('div', { 'class': 'u60-eu-meta-box' }, [
				E('span', { 'class': 'u60-eu-meta-lbl' }, '芯片剩余存储空间'),
				E('div', { 'class': 'u60-eu-meta-val' }, formatNvm(d.free_nvm_bytes))
			]),
			E('div', { 'class': 'u60-eu-meta-box' }, [
				E('span', { 'class': 'u60-eu-meta-lbl' }, '当前写卡下载出口'),
				E('div', { 'class': 'u60-eu-meta-val' }, d.egress || '自动路由')
			])
		];

		var heroChildren = [
			E('div', { 'style': 'display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:12px;' }, [
				E('div', { 'style': 'display:flex; flex-direction:column; gap:6px;' }, [
					E('div', { 'style': 'display:flex; align-items:center; flex-wrap:wrap; gap:10px;' }, [
						E('span', { 'style': 'font-size:16.5px; font-weight:800;' }, '外插实体写卡槽状态（卡槽 1）'),
						statusBadge
					]),
					E('p', { 'class': 'u60-eu-sub' },
						'通过高通 QMI UIM 逻辑通道直连外插实体卡槽，内置 LPAC 2.3.0 与 OpenSSL 3 证书链校验（仅针对可插拔实体写卡，不触碰主板焊接贴片卡）。')
				]),
				E('div', { 'style': 'display:flex; align-items:center; flex-wrap:wrap; gap:8px;' }, rightActs)
			]),
			E('div', { 'class': 'u60-eu-meta-grid' }, metaCards)
		];

		if (d.ok && this.showChipDetail) {
			var renderCiTags = function(arr) {
				if (!Array.isArray(arr) || !arr.length)
					return E('span', { 'style': 'opacity:0.65; font-size:12px;' }, '无记录');
				return E('div', { 'style': 'display:flex; flex-wrap:wrap; gap:6px;' }, arr.map(function(k) {
					var known = !!k.name;
					return E('span', {
						'class': 'u60-eu-badge ' + (known ? 'ok' : 'off'),
						'style': 'font-weight:600; font-family:ui-monospace,SFMono-Regular,Menlo,monospace;',
						'title': 'PKID: ' + k.id
					}, (k.name ? (k.name + ' · ') : '') + k.id.slice(0, 10) + '…');
				}));
			};

			var extraSpecs = [
				[ '固件版本 / RSP 规范', [ d.fw_ver || '—', d.rsp_version ? ('SGP.22 v' + d.rsp_version) : '' ].filter(Boolean).join(' · ') ],
				[ 'Profile 版本 / 平台', [ d.profile_version || '—', d.platform || '' ].filter(Boolean).join(' · ') ],
				[ 'SAS 安全认证编号', d.sas_accreditation || '—' ],
				[ '默认 SM-DP+ / Root SM-DS', [ d.default_smdp || '', d.root_smds || '' ].filter(Boolean).join(' / ') || '未预置' ]
			];

			heroChildren.push(E('div', {
				'style': 'padding:12px 14px; border-radius:11px; border:1px solid rgba(148,163,184,0.24); background:rgba(148,163,184,0.05); display:flex; flex-direction:column; gap:10px;'
			}, [
				E('div', { 'class': 'u60-eu-meta-grid' }, extraSpecs.map(function(pair) {
					return E('div', { 'style': 'display:flex; flex-direction:column; gap:2px;' }, [
						E('span', { 'class': 'u60-eu-meta-lbl' }, pair[0]),
						E('span', { 'style': 'font-size:12.5px; font-weight:600; word-break:break-all;' }, pair[1])
					]);
				})),
				E('div', { 'style': 'display:flex; flex-direction:column; gap:5px;' }, [
					E('span', { 'class': 'u60-eu-meta-lbl' }, '卡片内置验签根证书公钥 (Verification CI PKIDs · 决定该卡硬件支持哪些发卡体系)'),
					renderCiTags(d.ci_verification)
				]),
				E('div', { 'style': 'display:flex; flex-direction:column; gap:5px;' }, [
					E('span', { 'class': 'u60-eu-meta-lbl' }, '卡片内置签名根证书公钥 (Signing CI PKIDs)'),
					renderCiTags(d.ci_signing)
				])
			]));
		}

		return E('div', { 'style': 'display:flex; flex-direction:column; gap:12px; width:100%;' }, heroChildren);
	},

	renderBannerArea: function() {
		if (!this.bannerWrap) return;
		var d = this.dataState || {};
		var job = this.jobState || { phase: 'idle' };
		var nodes = [];

		if (job.phase === 'queued' || job.phase === 'running') {
			var actName = ACTION_LABELS[job.action] || '写卡任务';
			nodes.push(E('div', { 'class': 'u60-eu-banner info' }, [
				E('div', { 'style': 'display:flex; flex-direction:column; gap:3px;' }, [
					E('strong', {}, '⏳ 正在执行：' + actName),
					E('span', { 'style': 'font-size:12.5px; opacity:0.86;' },
						job.step || '正在与 eUICC 芯片或 SM-DP+ 服务器通信，请勿拔出 SIM 卡…')
				]),
				E('span', { 'class': 'u60-eu-badge busy' }, '后台运行中')
			]));
		} else if (this.switchRefreshUntil) {
			nodes.push(E('div', { 'class': 'u60-eu-banner info', 'role': 'status' },
				'切换完成，正在重新读取 eUICC Profile…'));
		} else if (job.phase === 'error' && job.error) {
			nodes.push(E('div', { 'class': 'u60-eu-banner err' }, [
				E('span', {}, '⚠️ 上次任务未成功：' + errText(job.error)),
				E('span', {
					'class': 'u60-eu-pill',
					'style': 'padding:3px 10px; font-size:11.5px;',
					'click': L.bind(function() {
						this.jobState = { phase: 'idle' };
						this.renderBannerArea();
					}, this)
				}, '知道了')
			]));
		}

		if (d.current_sim === 'internal') {
			nodes.push(E('div', { 'class': 'u60-eu-banner info' }, [
				E('span', {}, '💡 当前蜂窝上网使用的是「内置贴片卡」，您仍可直接利用当前网络为外插卡槽 (Slot 1) 中的空卡下载并写入 eSIM Profile；写卡完成后前往「SIM / 锁频锁小区」切回外插卡即可使用。')
			]));
		}

		if (!d.ok && d.error && d.error !== 'busy') {
			var cls = (d.error === 'not_euicc' || d.error === 'sim_absent') ? 'warn' : 'err';
			nodes.push(E('div', { 'class': 'u60-eu-banner ' + cls }, [
				E('span', {}, errText(d.error))
			]));
		}

		dom.content(this.bannerWrap, nodes);
	},

	buildProfilesContent: function() {
		var self = this;
		var d = this.dataState || {};
		var busy = this.isJobBusy();
		var profiles = Array.isArray(d.profiles) ? d.profiles : [];

		var hdr = E('div', { 'class': 'u60-eu-sec-hdr' }, [
			E('div', { 'class': 'u60-eu-sec-title' }, '已安装 Profile 列表'),
			E('span', { 'style': 'font-size:12px; opacity:0.68;' },
				d.ok ? ('点击 ICCID 可显示或隐藏完整卡号 · 删除前需先停用对应 Profile') : '等待检测外插 eUICC 芯片')
		]);

		if (!d.ok) {
			return [
				hdr,
				E('div', { 'style': 'padding:22px 14px; text-align:center; font-size:13px; opacity:0.68;' },
					d.error === 'not_euicc'
						? '外插卡槽当前为普通实体 SIM 卡，插入支持 eUICC 的实体写卡并点击右上角「刷新列表」后即可查看卡内 Profile。'
						: '暂未读取到外插 eUICC 芯片数据。')
			];
		}

		if (profiles.length === 0) {
			return [
				hdr,
				E('div', { 'style': 'padding:22px 14px; text-align:center; font-size:13px; opacity:0.72;' },
					'当前 eUICC 芯片内尚无已安装的 Profile，可在下方输入激活码下载第一张 eSIM 配置。')
			];
		}

		var rows = profiles.map(function(p) {
			var isRevealed = !!self.revealedIccids[p.id];
			var subParts = [];
			if (p.provider) subParts.push('运营商：' + p.provider);
			if (p.name && p.name !== p.label) subParts.push('原始名：' + p.name);

			var iccidNode = E('span', {
				'style': 'cursor:pointer; text-decoration:underline dotted; text-underline-offset:3px;',
				'title': isRevealed ? '点击隐藏完整 ICCID' : '点击显示完整 ICCID',
				'click': function() {
					self.revealedIccids[p.id] = !self.revealedIccids[p.id];
					self.renderProfilesSection();
				}
			}, 'ICCID: ' + maskIccid(p.id, isRevealed));

			var copyIccidBtn = E('span', {
				'class': 'u60-eu-pill',
				'style': 'padding:2px 8px; font-size:11px;',
				'click': function() { copyToClipboard(p.id, 'ICCID'); }
			}, '复制卡号');

			var actBtns = [];
			if (p.enabled) {
				actBtns.push(E('span', {
					'class': 'u60-eu-pill is-warn' + (busy ? ' is-disabled' : ''),
					'click': function() {
						if (self.isJobBusy()) return;
						var warnLines = [ '即将停用 Profile「' + p.label + '」（尾号 ' + p.id.slice(-4) + '）。' ];
						if (d.current_sim !== 'internal')
							warnLines.push('注意：当前外插卡槽处于激活状态，停用后蜂窝移动网络将立即断开，请确认您正在通过 USB 或 Wi-Fi 局域网访问后台。');
						self.openConfirmModal('确认停用当前 Profile？', warnLines, '确认停用', false, function() {
							self.startQueuedAction(callDisable(p.id), '正在停用当前 Profile…');
						});
					}
				}, '停用'));
			} else {
				actBtns.push(E('span', {
					'class': 'u60-eu-pill is-primary' + (busy ? ' is-disabled' : ''),
					'click': function() {
						if (self.isJobBusy()) return;
						var infoLines = [ '即将启用 Profile「' + p.label + '」（尾号 ' + p.id.slice(-4) + '），原启用配置将自动切换为未启用。' ];
						if (d.current_sim !== 'internal')
							infoLines.push('切换完成后系统将自动重连 5G 驻网拨号，期间蜂窝网络会短暂重连几秒钟。');
						self.openConfirmModal('确认切换并启用该 Profile？', infoLines, '立即启用', false, function() {
							self.startQueuedAction(callEnable(p.id), '正在启用 Profile 并刷新驻网…');
						});
					}
				}, '启用'));
			}

			actBtns.push(E('span', {
				'class': 'u60-eu-pill' + (busy ? ' is-disabled' : ''),
				'click': function() {
					if (!self.isJobBusy()) self.openNicknameModal(p);
				}
			}, '备注'));

			actBtns.push(E('span', {
				'class': 'u60-eu-pill is-danger' + ((busy || p.enabled) ? ' is-disabled' : ''),
				'title': p.enabled ? 'SGP.22 规范要求必须先停用 Profile 后才能删除' : '从芯片永久删除该 Profile 并同步发卡端通知',
				'click': function() {
					if (self.isJobBusy() || p.enabled) return;
					self.openConfirmModal(
						'确认永久删除该 eSIM Profile？',
						[
							'即将从 eUICC 芯片永久擦除「' + p.label + '」（ICCID: ' + p.id + '）。',
							'绝大多数运营商的 eSIM 二维码/激活码仅限单次下载，删除后若未重新申请新码将无法恢复！删除成功后系统会自动尝试向 SM-DP+ 同步删除通知。'
						],
						'确认永久删除',
						true,
						function() {
							self.startQueuedAction(
								callDelete(p.id, self.selectedTrust || 'gsma'),
								'正在从 eUICC 芯片擦除 Profile…'
							);
						}
					);
				}
			}, '删除'));

			return E('div', { 'class': 'u60-eu-prof' + (p.enabled ? ' is-enabled' : '') }, [
				E('div', { 'class': 'u60-eu-prof-main' }, [
					E('div', { 'class': 'u60-eu-prof-title' }, [
						E('span', {}, p.label),
						p.enabled
							? E('span', { 'class': 'u60-eu-badge ok' }, '已启用')
							: E('span', { 'class': 'u60-eu-badge off' }, '未启用')
					]),
					E('div', { 'class': 'u60-eu-prof-meta' }, [
						iccidNode,
						copyIccidBtn,
						subParts.length ? E('span', { 'style': 'font-family:inherit;' }, subParts.join(' · ')) : E('span')
					])
				]),
				E('div', { 'class': 'u60-eu-prof-acts' }, actBtns)
			]);
		});

		return [ hdr, E('div', { 'class': 'u60-eu-list' }, rows) ];
	},

	renderProfilesSection: function() {
		if (this.profilesSec)
			dom.content(this.profilesSec, this.buildProfilesContent());
	},

	updateButtonsBusyState: function() {
		var busy = this.isJobBusy();
		var canDownload = !busy && this.dataState && this.dataState.ok;
		if (this.downloadBtnEl) {
			this.downloadBtnEl.classList.toggle('is-disabled', !canDownload);
		}
	},

	rerenderSections: function() {
		if (this.heroWrap)
			dom.content(this.heroWrap, this.buildHeroContent());
		this.renderBannerArea();
		this.renderProfilesSection();
		this.updateButtonsBusyState();
	},

	buildDownloadSection: function() {
		var self = this;

		this.actInputEl = E('input', {
			'class': 'u60-eu-input',
			'type': this.showSecret ? 'text' : 'password',
			'autocomplete': 'off',
			'spellcheck': 'false',
			'placeholder': '粘贴激活码，例如 LPA:1$rsp.truphone.com$MATCHING-ID'
		});

		var toggleMaskPill = E('span', {
			'class': 'u60-eu-pill',
			'style': 'padding:3px 10px; font-size:11.5px;',
			'click': function() {
				self.showSecret = !self.showSecret;
				self.actInputEl.type = self.showSecret ? 'text' : 'password';
				toggleMaskPill.textContent = self.showSecret ? '隐藏激活码' : '显示激活码';
			}
		}, '显示激活码');

		var qrHintEl = E('span', { 'style': 'font-size:11.5px; color:#2563eb; display:none;' });
		var qrFileInput = E('input', {
			'type': 'file',
			'accept': 'image/png,image/jpeg,image/webp',
			'style': 'display:none;'
		});
		qrFileInput.addEventListener('change', function() {
			var file = qrFileInput.files && qrFileInput.files[0];
			qrFileInput.value = '';
			if (!file || self.isJobBusy()) return;
			var reqId = ++self.qrImportSeq;
			var origVal = self.actInputEl.value;
			qrHintEl.style.display = 'inline';
			qrHintEl.style.color = '#2563eb';
			qrHintEl.textContent = '正在浏览器本地离线解析二维码图片…';
			decodeActivationImage(file).then(function(code) {
				if (reqId !== self.qrImportSeq || self.isJobBusy() || self.actInputEl.value !== origVal)
					return;
				self.actInputEl.value = code;
				qrHintEl.style.color = '#059669';
				qrHintEl.textContent = '✓ 已从二维码图片识别填入 LPA 激活码（请核对根证书组后点击「下载并安装 Profile」）';
				toastMsg('二维码解析成功，已填入 eSIM 激活码');
			}).catch(function(err) {
				if (reqId !== self.qrImportSeq || self.isJobBusy())
					return;
				qrHintEl.style.color = '#dc2626';
				var msg = (err && err.message === 'invalid_image')
					? '请选择 8 MiB 以内的 PNG、JPEG 或 WebP 图片文件'
					: ((err && err.message === 'not_lpa')
						? '识别到的二维码不是有效的 eSIM LPA:1$ 激活码'
						: '未能从图片中识别出清晰的 eSIM 二维码');
				qrHintEl.textContent = '⚠ ' + msg;
				toastMsg(msg, 'warning');
			});
		});

		var qrImportPill = E('span', {
			'class': 'u60-eu-pill',
			'style': 'padding:3px 10px; font-size:11.5px;',
			'title': '选择运营商邮件或截图中的 PNG / JPEG / WebP 二维码图片，由浏览器本地 jsQR 离线解码填入（图片不上传服务器）',
			'click': function() {
				if (!self.isJobBusy()) qrFileInput.click();
			}
		}, '导入二维码图片');

		var pastePill = E('span', {
			'class': 'u60-eu-pill',
			'style': 'padding:3px 10px; font-size:11.5px;',
			'click': function() {
				if (navigator.clipboard && navigator.clipboard.readText) {
					navigator.clipboard.readText().then(function(txt) {
						var code = extractActivationCode(txt);
						if (code) {
							self.actInputEl.value = code;
							toastMsg('已从剪贴板识别并填入激活码');
						} else {
							toastMsg('剪贴板内容为空', 'warning');
						}
					}).catch(function() {
						toastMsg('浏览器未授权读取剪贴板，请在输入框内手动粘贴 (Ctrl+V / 长按粘贴)', 'warning');
					});
				} else {
					self.actInputEl.focus();
					toastMsg('请在输入框内直接粘贴激活码');
				}
			}
		}, '从剪贴板粘贴');

		this.ccInputEl = E('input', {
			'class': 'u60-eu-input',
			'type': 'text',
			'autocomplete': 'off',
			'maxlength': '64',
			'placeholder': '无确认码请留空（仅部分发卡商单独提供）'
		});

		this.imeiInputEl = E('input', {
			'class': 'u60-eu-input',
			'type': 'text',
			'autocomplete': 'off',
			'maxlength': '16',
			'placeholder': '默认留空（仅强制校验终端 IMEI 的运营商需填 15 位数字）'
		});

		var advWrap = E('div', {
			'class': 'u60-eu-form-grid',
			'style': this.showAdvanced ? '' : 'display:none;'
		}, [
			E('div', { 'class': 'u60-eu-field' }, [
				E('div', { 'class': 'u60-eu-label' }, '确认码（选填）'),
				this.ccInputEl
			]),
			E('div', { 'class': 'u60-eu-field' }, [
				E('div', { 'class': 'u60-eu-label' }, '上报终端 IMEI（选填）'),
				this.imeiInputEl
			])
		]);

		var advToggle = E('span', {
			'class': 'u60-eu-pill',
			'style': 'padding:4px 11px; font-size:12px;',
			'click': function() {
				self.showAdvanced = !self.showAdvanced;
				advWrap.style.display = self.showAdvanced ? '' : 'none';
				advToggle.textContent = self.showAdvanced ? '收起选填参数 ▴' : '展开确认码 / IMEI 选填项 ▾';
			}
		}, '展开确认码 / IMEI 选填项 ▾');

		var trustCards = [];
		var syncTrustUI = function() {
			trustCards.forEach(function(item) {
				item.el.classList.toggle('is-active', item.id === self.selectedTrust);
			});
		};

		TRUST_OPTIONS.forEach(function(opt) {
			var cardEl = E('div', {
				'class': 'u60-eu-trust-card' + (opt.id === self.selectedTrust ? ' is-active' : ''),
				'click': function() {
					self.selectedTrust = opt.id;
					syncTrustUI();
				}
			}, [
				E('div', { 'style': 'font-size:13px; font-weight:700;' }, opt.title),
				E('div', { 'style': 'font-size:11.5px; opacity:0.74; line-height:1.45;' }, opt.desc)
			]);
			trustCards.push({ id: opt.id, el: cardEl });
		});

		var canDownload = !this.isJobBusy() && this.dataState && this.dataState.ok;
		this.downloadBtnEl = E('span', {
			'class': 'u60-eu-pill is-primary' + (canDownload ? '' : ' is-disabled'),
			'style': 'padding:9px 20px; font-size:13.5px;',
			'click': function() {
				if (self.isJobBusy() || !(self.dataState && self.dataState.ok)) return;
				var code = extractActivationCode(self.actInputEl.value);
				if (!code) {
					toastMsg('请先输入或粘贴 eSIM 激活码（LPA:1$...）', 'warning');
					self.actInputEl.focus();
					return;
				}
				self.actInputEl.value = code;
				var cc = (self.ccInputEl.value || '').trim();
				var imei = (self.imeiInputEl.value || '').trim();
				if (imei && !/^[0-9]{14,16}$/.test(imei)) {
					toastMsg('选填的 IMEI 必须为 14～16 位数字', 'warning');
					return;
				}
				self.startQueuedAction(
					callDownload(code, cc, imei, self.selectedTrust || 'gsma'),
					'正在连接卡片与 SM-DP+ 服务器握手…'
				);
			}
		}, '下载并安装 Profile');

		return E('div', { 'class': 'cbi-section u60-eu-sec' }, [
			E('div', { 'class': 'u60-eu-sec-hdr' }, [
				E('div', { 'class': 'u60-eu-sec-title' }, '下载并写入新 Profile'),
				advToggle
			]),
			E('div', { 'class': 'u60-eu-field' }, [
				E('div', { 'class': 'u60-eu-label' }, [
					E('span', {}, 'eSIM 激活码'),
					E('div', { 'style': 'display:flex; flex-wrap:wrap; gap:6px;' }, [ qrFileInput, qrImportPill, pastePill, toggleMaskPill ])
				]),
				this.actInputEl,
				qrHintEl,
				E('span', { 'style': 'font-size:11.5px; opacity:0.68;' },
					'支持直接导入二维码图片（浏览器本地 jsQR 解析不上传）或粘贴 LPA:1$域名$匹配码；激活码仅通过受保护标准输入传给本地 lpac，不会出现在进程命令行或日志中。')
			]),
			advWrap,
			E('div', { 'class': 'u60-eu-field' }, [
				E('div', { 'class': 'u60-eu-label' }, 'SM-DP+ 根证书组（双向兼容海外 GSMA 与国内三大运营商 CI）'),
				E('div', { 'class': 'u60-eu-trust-grid' }, trustCards.map(function(x) { return x.el; }))
			]),
			E('div', { 'style': 'display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; padding-top:4px;' }, [
				E('span', { 'style': 'font-size:12px; opacity:0.72;' },
					'提示：下载完成后默认处于「未启用」安全态，确认无误后在上方列表点击「启用」即可切换驻网。'),
				this.downloadBtnEl
			])
		]);
	},

	render: function(loaded) {
		this.dataState = (loaded && loaded[0]) || {};
		this.jobState = (loaded && loaded[1]) || { phase: 'idle' };
		if (this.jobState.updated)
			this.lastHandledJobTs = this.jobState.updated;

		this.heroWrap = E('div', { 'class': 'u60-eu-hero' }, this.buildHeroContent());
		this.bannerWrap = E('div', { 'style': 'display:flex; flex-direction:column; gap:10px;' });
		this.profilesSec = E('div', { 'class': 'cbi-section u60-eu-sec' }, this.buildProfilesContent());
		this.renderBannerArea();

		var downloadSec = this.buildDownloadSection();

		poll.add(L.bind(this.pollJobTick, this), 2);

		/* First child of div.cbi-map MUST be <h2> so Argon Theme renders the page header cleanly above the body cards. */
		return E('div', {
			'class': 'cbi-map notranslate',
			'translate': 'no',
			'data-immersive-translate-effect': 'excluded'
		}, [
			E('h2', {}, [ '外插 eSIM 写卡管理' ]),
			E('style', {}, EUICC_CSS),
			E('div', { 'class': 'u60-eu-body' }, [
				this.heroWrap,
				this.bannerWrap,
				this.profilesSec,
				downloadSec
			])
		]);
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
