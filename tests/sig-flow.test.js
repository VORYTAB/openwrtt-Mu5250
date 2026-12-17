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
console.log('Signal flow tests passed');
