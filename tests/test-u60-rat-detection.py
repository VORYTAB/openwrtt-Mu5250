from pathlib import Path
import subprocess
import sys

SRC = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[1] / 'rootfs-overlay/usr/sbin/u60-modemd'

class RatDetectionTest:
    def test_rat_evidence(self):
        text = SRC.read_text()
        snippet = text[text.index('\tlet s5_raw = split(sig,'):text.index('\tlet holding_grace = false;')]
        target = next(line for line in text.splitlines() if 'let target_sig =' in line)
        script = '''function detect(sig, srv, rfb, mode) {
            let cached_slow = { mode_pref: mode }, m;
            let carriers = match(rfb, /Radio Interface:\\s*'5gnr'/) ? [{rat:'5gnr'}] : [];
''' + snippet + target + '''
            return [!!has_5g, !!has_lte, target_sig];
        }
        let lte = "[0]: 'lte'";
        let empty = "LTE:\\nRSRP: '-84 dBm'\\n5G:\\nRSRP: 'n/a'";
        let nsa = "LTE:\\nRSRP: '-84 dBm'\\n5G:\\nRSRP: '-101 dBm'";
        for (let t in [[empty,lte,"",'auto',false,true], [nsa,lte,"",'4g_only',false,true],
                        [nsa,lte,"",'auto',true,true], [empty,lte,"Radio Interface: '5gnr'",'4g_only',true,true],
                        ["","[0]: '5gnr'","",'5g_sa',true,false], ["5G:\\nRSRP: '-32768 dBm'","","",'auto',false,false]]) {
            let r=detect(t[0],t[1],t[2],t[3]);
            if(r[0]!=t[4] || r[1]!=t[5]) die('unexpected RAT result');
            if(t[3]=='4g_only' && !t[4] && index(r[2], '-84 dBm')<0) die('expected LTE measurement');
        }
'''
        subprocess.run(['ucode', '-'], input=script, text=True, check=True)

if __name__ == '__main__':
    RatDetectionTest().test_rat_evidence()
    print('6 RAT detection cases passed')
