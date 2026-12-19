// Run with node tests/sig-flow.test.js from the repository root.
'use strict';
const assert = require('node:assert/strict');
const {buildFlow,quality,source} = require('../rootfs-overlay/www/u60/sig-flow.js');
const r = (seq, name, dir='uplink', more={}) => ({seq, capture_id:'one', recv_mono_ms:1000+seq,
  rat:'NR', layer:'RRC', direction:dir, decoded:true, name, ...more});
const nas = (seq, name, direction='uplink', more={}) => r(seq,name,direction,{layer:'NAS',channel:'5GMM',...more});
const a = r(1,'rrcSetupRequest');
const b = r(2,'rrcSetup','downlink',{rrc_tx:0});
const c = r(4,'rrcSetupComplete / Registration request','uplink',{rrc_name:'rrcSetupComplete',rrc_tx:0,
  embedded_nas:[{name:'Registration request',protocol:'5GMM',decoded:true,direct_seq:3}]});
const direct = nas(3,'Registration request','uplink',{parent_seq:4});
const accept = nas(5,'Registration accept','downlink');
const complete = nas(6,'Registration complete');
const header = r(9,'RRC','unknown',{diag_observed:true});
let model = buildFlow([complete,header,b,c,accept,direct,a]);
assert.deepEqual(model.events.map(e=>e.seq),[1,2,4,4,5,6]);
assert.deepEqual(model.procedures.map(p=>p.status),['complete','complete']);
assert.equal(model.events[3].parentSeq,4);
assert.deepEqual(model.events[3].refs,[3]);
assert.equal(model.events[0].ms,0);
assert.equal(model.hiddenHeaders,1);
assert.equal(model.procedures[1].duration,2);
assert.equal(buildFlow([direct]).events.length,1); // parent fell outside the list
assert(!buildFlow([a,b,{...c,rrc_tx:1}]).procedures.some(p=>p.status==='complete'));
assert(!buildFlow([a,b,r(3,'rrcRelease','downlink'),c]).procedures.some(p=>p.status==='complete'));
assert(!buildFlow([direct,accept,{...complete,recv_mono_ms:22000}]).procedures.some(p=>p.status==='complete'));
assert(!buildFlow([direct,{...accept,capture_id:'two'},complete]).procedures.some(p=>p.status==='complete'));
assert(!buildFlow([direct,{...accept,direction:'uplink'},complete]).procedures.some(p=>p.status==='complete'));
for (const bad of [{truncated:true},{incomplete_segments:true},{decoded:false},{nas_encrypted:true},{diag_observed:true}])
  assert(!buildFlow([direct,{...accept,...bad},complete]).procedures.some(p=>p.status==='complete'));
assert.equal(buildFlow([direct,nas(5,'Registration reject','downlink')]).procedures[0].status,'rejected');
const enc = r(12,'ulInformationTransfer','uplink',{nas_encrypted:true,paired_plain_nas:true,inferred_name:'Registration complete',
  embedded_nas:[{name:'NAS',decoded:true,nas_encrypted:true,protocol:'5GMM'}]});
model=buildFlow([enc]);
assert.equal(model.events[0].level,'ok');
assert.equal(model.events[1].level,'warn');
assert.equal(model.procedures.length,0);
assert.match(model.events[0].hint,/非解密/);
const request = nas(1,'UL NAS transport','uplink',{outer_name:'UL NAS transport',inner_name:'PDU session establishment request',psi:1,pti:7});
const answer = nas(3,'DL NAS transport','downlink',{outer_name:'DL NAS transport',inner_name:'PDU session establishment accept',psi:1,pti:7,inner_seq:4});
const copy = nas(4,answer.inner_name,'downlink',{channel:'5GSM',psi:1,pti:7,parent_seq:3});
model = buildFlow([request,answer,copy]);
assert.equal(model.procedures.length,1);
assert.equal(model.procedures[0].status,'complete');
assert.equal(model.events[3].layer,'5GSM');
assert.deepEqual(model.events[3].refs,[4]);
assert(!buildFlow([request,{...answer,pti:9}]).procedures.some(p=>p.status==='complete'));
assert(!buildFlow([request,{...answer,psi:3}]).procedures.some(p=>p.status==='complete'));
assert(!buildFlow([request,{...answer,pti:null}]).procedures.some(p=>p.status==='complete'));
assert.deepEqual(buildFlow([r(7,'paging'),r(9,'measurementReport')]).events.map(e=>e.group),['寻呼','测量']);
assert.equal(source({source:'diag_dci'}),'DCI');
assert.equal(quality({truncated:true,rrc_prefix_type:'ueCapabilityInformation'})[0],'仅前缀识别');
const lte = [nas(1,'Attach request'),nas(2,'Attach accept','downlink'),nas(3,'Attach complete')].map(e=>({...e,rat:'LTE',channel:'EMM'}));
assert.equal(buildFlow(lte).procedures[0].status,'complete');
const {timeline,evidence} = require('../rootfs-overlay/www/u60/sig-flow.js');
const precise = buildFlow([
  {...a,recv_mono_us:1084321,clock_status:'estimated',modem_relative_us:3000,clock_epoch:0,clock_domain:'NR:zlog'},
  {...b,recv_mono_us:1084011,clock_status:'estimated',modem_relative_us:2000,clock_epoch:1,clock_domain:'NR:zlog'},
  {...c,recv_mono_us:1084100,qxdm_backstep:true,embedded_nas:[{...c.embedded_nas[0],
    direct_seq:undefined,evidence:'embedded',observation_seq:9,observation_link:'candidate'}]},
  {...header,recv_mono_us:1084900,candidate_parent_seq:4,candidate_name:'Registration request'}
]);
assert.deepEqual(precise.events.map(e=>e.seq),[2,4,4,1]);
assert.equal(precise.events[1].ms,0.089);
assert.match(precise.events[1].hint,/回退/);
assert.equal(precise.events[2].observationSeq,9);
assert.equal(precise.hiddenHeaders,1);
assert.equal(precise.counts.candidates,1);
assert.equal(precise.counts.embedded,1);
assert.deepEqual(timeline(precise.events,'seq').map(e=>e.seq),[1,2,4,4]);
assert.deepEqual(timeline(precise.events,'NR:zlog / 0').map(e=>e.seq),[1]);
assert.equal(timeline(precise.events,'NR:zlog / 1')[0].ms,2);
assert.match(evidence({...header,candidate_parent_seq:4,candidate_name:'Registration request'}),/非正文匹配/);
const netModel = buildFlow([{...header,network_events:[
  {source:'state_sample',at_us:1008000,baseline:true,changes:{registered:true,wan_up:false,wds_session:'ready46',pci:0}},
  {source:'wds_indication',at_us:1010000,status:'disconnected',family:4,reason:7}
]}]);
assert.equal(netModel.events.length,0);
assert.equal(netModel.procedures.length,0);
assert.deepEqual(netModel.network.map(n=>n.ms),[-1,1]);
assert.match(netModel.network[0].label,/已注册.*PCI 0.*双栈.*WAN 未就绪/);
assert.match(netModel.network[1].label,/已断开.*原因码 7/);
const radio = {summary:'measId 3',measurement:{id:3,cells:[]},match:{report_seq:1,event:'A3'}};
model = buildFlow([r(1,'rrcReconfiguration','downlink'),r(2,'measurementReport','uplink',{radio})]);
assert.equal(model.events[1].radio.match.event,'A3');
assert.match(evidence({...a,radio}),/measId 3/);
assert(!buildFlow([{...a,radio,truncated:true}]).events[0].radio);
const edge = {psi:2,qfi:1,drb:2,lcid:5,group_id:0,drb_seq:1,lcid_seq:1};
model=buildFlow([{...a,bearer_chain:[edge],network_events:[
  {at_us:1000000,source:'nas_snapshot',registration:'not-registered-searching',ps_attach:'detached'},
  {at_us:1000010,source:'wds_indication',family:6,status:'disconnected',verbose_text:'低功耗或关机'}]}]);
assert.equal(model.events.length,1);
assert.match(model.network[0].label,/搜索中.*已分离/);
assert.match(model.network[1].label,/低功耗或关机/);
assert.match(evidence({...a,bearer_chain:[edge]}),/PDU 2 → QFI 1 → DRB 2 → LCID 5/);
assert.equal(model.events[0].chain[0].lcid,5);
const ctxA={index:1,pci:0,arfcn:620000,plmn:'46011'};
const ctxB={index:2,pci:1,arfcn:500000,plmn:'46000'};
const multi=buildFlow([{...a,radio_context:ctxB},{...b,radio_context:ctxA},{...c,radio_context:ctxB},
  r(5,'dlInformationTransfer','downlink',{radio_context:ctxB,embedded_nas:[{name:'Registration reject',protocol:'5GMM',cause_code:27,decoded:true}]}),
  {...accept,seq:6,radio_context:ctxA}]);
assert(!multi.procedures.some(p=>p.status==='complete'));
assert.deepEqual(multi.procedures.find(p=>p.status==='rejected').refs,[4,5]);
assert.equal(multi.procedures.find(p=>p.status==='rejected').cell.plmn,'46000');
assert.match(evidence({...a,radio_context:ctxA}),/C1 · 46011 · PCI 0/);
console.log('Signal flow tests passed');
