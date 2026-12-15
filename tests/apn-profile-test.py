"""Run with python3 and OpenWrt ucode; no modem or network access."""
from pathlib import Path
import sys
import subprocess

source = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[1] / 'rootfs-overlay/usr/bin/u60-ctl'
text = source.read_text(encoding='utf-8')
code = text[text.index('function apnProfilePlan('):text.index('function readNasMode()')]
prelude = r'''
let slot='external', role='default', token='test', apn='ctnet', attach='1', pdp='IPV4V6';
function simToken(s) { return token; }
function plmnAT(cmd) { return `+CGDCONT: 1,"${pdp}","${apn}"`; }
function sq(s) { return s; }
function sh(cmd) {
    if (cmd == '/usr/sbin/u60-sim current') return slot;
    if (index(cmd, '--wds-get-lte-attach') >= 0) return `Current list: '${attach}'`;
    if (index(cmd, '--wds-modify') >= 0) return 'APN_WRITE_OK';
    return `[1] 3gpp -\nAPN: '${apn}'\nAPN type: '${role}'\nPDP context number: '1'\nAPN disabled: 'no'\n[2] 3gpp -\nAPN type: 'default'`;
}
'''
tests = r'''
let cfg = { mode:'manual', apn:'cmnet', pdp_type:'IPV4V6' };
let plan = apnProfilePlan(cfg, {});
if (!plan.changed || cfg.profile_restore.apn != 'ctnet') die('missing original');
if (writeApnProfile(cfg, token)) die('stale AT readback');
apn='cmnet';
if (apnProfilePlan({...cfg}, cfg).changed) die('redundant write');
if (apnProfilePlan({mode:'auto',pdp_type:'IPV4V6'}, cfg).target.apn != 'ctnet') die('reset');
token='changed'; apn='3gnet';
let swapped_cfg={mode:'auto',pdp_type:'IPV4V6'};
let swapped=apnProfilePlan(swapped_cfg,cfg);
if (swapped.error || swapped.target.apn!='3gnet' || swapped.changed || !swapped.config_changed || swapped_cfg.profile_restore)
    die('SIM swap must drop stale restore without overwriting new SIM or locking out APN changes');
slot='internal';
let esim_cfg={mode:'manual',apn:'esim.apn',pdp_type:'IPV4V6'};
let esim_plan=apnProfilePlan(esim_cfg,cfg);
if (esim_plan.status!='session_only' || esim_cfg.profile_restore?.apn!='ctnet')
    die('eSIM switch must use session_only while preserving external SIM restore state');
slot='external'; token='test'; apn='cmnet';
for (let kind in ['ims','emergency','none','default, ims']) {
    role=kind;
    if (apnProfilePlan(cfg,{}).status != 'session_only') die('reserved role');
}
role='default'; slot='internal';
if (apnProfilePlan(cfg,{}).status!='session_only') die('secondary SIM');
slot='external'; attach='2';
if (apnProfilePlan(cfg,{}).status!='session_only') die('unknown attach profile');
attach='1'; token='test'; apn='ctnet';
let prior = {};
for (let kind in ['IP','IPV6','IPV4V6']) {
    let next = { mode:'auto',pdp_type:kind };
    let p = apnProfilePlan(next,prior);
    if (!p.changed || p.target.apn != 'ctnet' || p.target.pdp_type != kind) die('automatic APN PDP transition');
    pdp=kind;
    if (!writeApnProfile(p.target,token)) die('PDP readback');
    prior=next;
}
if (prior.profile_restore) die('baseline should not require restoration');
let modified={mode:'manual',apn:'cmnet',pdp_type:'IPV6'};
if (!apnProfilePlan(modified,{}).changed) die('manual IPv6');
apn='cmnet'; pdp='IPV6';
let eth=apnProfilePlan({mode:'manual',apn:'tsntest5g',pdp_type:'Ethernet'},modified);
if (eth.status!='session_only' || !eth.changed || eth.target.apn!='ctnet' || eth.target.pdp_type!='IPV4V6') die('Leaving IP mode must restore CID 1');
'''
subprocess.run(['ucode', '-'], input=prelude + code + tests, text=True, check=True)
print('APN profile guard tests passed')
