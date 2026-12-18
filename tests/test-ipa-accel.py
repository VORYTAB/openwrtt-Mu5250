#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""
Offline regression test suite for Qualcomm SDX75 IPAv5.5 + WCN7851 WDI3 hardware acceleration
and OpenClash / Mihomo TPROXY coexistence:
  1. XML & config validation for /etc/data/ipa/* and /etc/config/openclash
  2. POSIX sh syntax + WCNSS_qcom_cfg.ini gIPAConfig=0x6d / 0 inode-preserving rewrite test
  3. Mock nft/uci firewall verification of openclash_custom_firewall_rules.sh across Rule / Direct / Global modes
  4. Linux C11 ASan/UBSan test of src/u60-ipacm-shim.c (RTM_NEWADDR ULA scrubbing) & src/u60-ipa-ctl.c (hwstats ABI)
"""

import os
import platform
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent


class TestIpaAccelOffline(unittest.TestCase):
    def test_01_ipa_xml_configs_and_openclash_defaults(self):
        ipa_dir = REPO_ROOT / "rootfs-overlay" / "etc" / "data" / "ipa"
        for name in (
            "IPACM_cfg.xml",
            "factory_IPACM_cfg.xml",
            "IPACM_cfg_ext.xml",
            "factory_IPACM_cfg_ext.xml",
            "ipa_filter_cfg.xml",
            "factory_ipa_filter_cfg.xml",
        ):
            p = ipa_dir / name
            self.assertTrue(p.is_file(), f"Missing {p}")
            ET.parse(p)

        root = ET.parse(ipa_dir / "IPACM_cfg.xml").getroot()
        ifaces = {}
        for el in root.findall("./IPACM/IPACMIface/Iface"):
            nm = el.findtext("Name", "").strip()
            cat = el.findtext("Category", "").strip()
            mode = el.findtext("Mode", "").strip()
            wmode = el.findtext("WlanMode", "").strip()
            ifaces[nm] = (cat, mode, wmode)

        self.assertEqual(ifaces.get("rmnet_data0"), ("WAN", "ROUTER", ""))
        self.assertEqual(ifaces.get("rmnet_eth0"), ("WAN", "ROUTER", ""))
        self.assertEqual(ifaces.get("wlan0"), ("UNKNOWN", "", "full"))
        self.assertEqual(ifaces.get("wlan2"), ("UNKNOWN", "", "full"))
        self.assertEqual(ifaces.get("br-lan"), ("VIRTUAL", "", ""))

        # Software ConfigFS USB & USB-Ethernet ports must NOT be listed as GSI/ODU hardware endpoints
        for sw_dev in ("usb0", "ncm0", "ecm0", "rndis0", "eth0", "eth1"):
            self.assertNotIn(sw_dev, ifaces, f"{sw_dev} must stay software-bridged on br-lan")

        self.assertEqual(root.findtext("./IPACM/IPACMNAT/MaxNatEntries", "").strip(), "4096")
        self.assertEqual(root.findtext("./IPACM/IPACMIPV6CT/IPv6CTEnabled", "").strip(), "1")
        self.assertEqual(root.findtext("./IPACM/IPACMIPV6NAT/IPV6NATEnabled", "").strip(), "0")

        oc_cfg = (REPO_ROOT / "rootfs-overlay" / "etc" / "config" / "openclash").read_text(encoding="utf-8")
        self.assertIn("option china_ip_route '1'", oc_cfg)
        self.assertIn("option china_ip6_route '1'", oc_cfg)
        self.assertIn("option china_ip_route_domain_source 'mrs'", oc_cfg)

        sysctl_cfg = (REPO_ROOT / "rootfs-overlay" / "etc" / "sysctl.d" / "99-u60-perf.conf").read_text(encoding="utf-8")
        self.assertIn("net.netfilter.nf_conntrack_acct = 1", sysctl_cfg)
        self.assertIn("net.netfilter.nf_conntrack_pkt_threshold = 5", sysctl_cfg)

    def test_02_shell_syntax_and_ini_gipaconfig_switching(self):
        scripts = [
            REPO_ROOT / "boot-takeover" / "launch-custom.sh",
            REPO_ROOT / "rootfs-overlay" / "usr" / "libexec" / "u60-perf-tune.sh",
            REPO_ROOT / "rootfs-overlay" / "usr" / "libexec" / "mihomo-tproxy.sh",
            REPO_ROOT / "rootfs-overlay" / "etc" / "init.d" / "u60-ipacm",
            REPO_ROOT / "rootfs-overlay" / "usr" / "sbin" / "u60-ipa-accel",
            REPO_ROOT / "rootfs-overlay" / "usr" / "sbin" / "bridge",
            REPO_ROOT / "rootfs-overlay" / "usr" / "libexec" / "u60-wifi-hapd.sh",
            REPO_ROOT / "rootfs-overlay" / "etc" / "openclash" / "custom" / "openclash_custom_firewall_rules.sh",
        ]
        for s in scripts:
            res = subprocess.run(["sh", "-n", str(s)], capture_output=True, text=True)
            self.assertEqual(res.returncode, 0, f"sh -n failed for {s}: {res.stderr}")

        mihomo_sh = (REPO_ROOT / "rootfs-overlay" / "usr" / "libexec" / "mihomo-tproxy.sh").read_text(encoding="utf-8")
        v4_part, v6_part = mihomo_sh.split("table ip6 ", 1)
        self.assertNotIn("@reserved6", v4_part)
        self.assertIn("raw_prerouting_notrack", v6_part)
        self.assertIn("raw_output_notrack", v6_part)

        with tempfile.TemporaryDirectory() as td:
            ini = Path(td) / "WCNSS_qcom_cfg.ini"
            ini.write_text("gIPAConfig=0\nBandCapability=3\nTSOEnable=1\nEND\n", encoding="utf-8")
            orig_ino = ini.stat().st_ino
            tune_sh = REPO_ROOT / "rootfs-overlay" / "usr" / "libexec" / "u60-perf-tune.sh"

            for forced in ("0", "0x6d", "0"):
                cmd = f'. "{tune_sh}" none >/dev/null 2>&1 || true; U60_FORCE_GIPACONFIG="{forced}" tune_ini_file "{ini}"'
                # Run tune_ini_file directly by sourcing up to tune_ini_all
                src_lines = []
                for ln in tune_sh.read_text(encoding="utf-8").splitlines():
                    if ln.startswith("case "):
                        break
                    src_lines.append(ln)
                helper = Path(td) / "run_tune.sh"
                helper.write_text("\n".join(src_lines) + f'\ntune_ini_file "{ini}"\n', encoding="utf-8")
                env = dict(os.environ, U60_FORCE_GIPACONFIG=forced)
                r = subprocess.run(["sh", str(helper)], env=env, capture_output=True, text=True)
                self.assertEqual(r.returncode, 0, r.stderr)
                self.assertEqual(ini.stat().st_ino, orig_ino, "tune_ini_file must preserve bind-mounted inode")
                content = ini.read_text(encoding="utf-8")
                self.assertIn(f"gIPAConfig={forced}\n", content)
                self.assertIn("gEnableTxSUBeamformer=1\n", content)
                self.assertIn("BandCapability=7\n", content)
                self.assertIn("TSOEnable=0\n", content)
                self.assertIn("TxPower2g=30\n", content)
                self.assertIn("TxPower5g=30\n", content)
                exp_fisa = "1" if forced != "0" else "0"
                self.assertIn(f"dp_rx_fisa_enable={exp_fisa}\n", content)
                self.assertIn(f"dp_rx_fst_in_cmem={exp_fisa}\n", content)
                self.assertIn(f"dp_rx_fisa_lru_del_enable={exp_fisa}\n", content)
                if forced != "0":
                    self.assertIn("dp_tx_desc=512\n", content)
                    self.assertIn("dp_max_clients=16\n", content)
                    self.assertNotIn("RX_THREAD_CPU_AFFINITY_MASK=", content)
                    self.assertNotIn("gBusBandwidthHighThreshold=", content)
                else:
                    self.assertIn("dp_tx_desc=2048\n", content)
                    self.assertIn("dp_max_clients=64\n", content)
                    self.assertIn("RX_THREAD_CPU_AFFINITY_MASK=14\n", content)
                self.assertTrue(content.strip().endswith("END"))

    def test_03_openclash_firewall_modes_and_ipv6_ipa_notrack_guard(self):
        fw_script = REPO_ROOT / "rootfs-overlay" / "etc" / "openclash" / "custom" / "openclash_custom_firewall_rules.sh"
        backup_script = REPO_ROOT / "rootfs-overlay" / "usr" / "share" / "openclash" / "backup" / "openclash_custom_firewall_rules.sh"
        self.assertEqual(fw_script.read_bytes(), backup_script.read_bytes())

        for mode in ("rule", "direct", "global"):
            with tempfile.TemporaryDirectory() as td:
                tdir = Path(td)
                bin_dir = tdir / "bin"
                bin_dir.mkdir()
                nft_log = tdir / "nft.log"

                # Stub /usr/share/openclash/log.sh & /lib/functions.sh via temp copy of script
                patched = tdir / "fw.sh"
                txt = fw_script.read_text(encoding="utf-8")
                txt = txt.replace(". /usr/share/openclash/log.sh", "LOG_TIP() { :; }")
                txt = txt.replace(". /lib/functions.sh", ":")
                patched.write_text(txt, encoding="utf-8")
                patched.chmod(0o755)

                (bin_dir / "fw4").write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
                (bin_dir / "ip").write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
                (bin_dir / "uci").write_text(
                    f"""#!/bin/sh
key=""
for a in "$@"; do key="$a"; done
case "$key" in
  openclash.config.en_mode) echo "fake-ip" ;;
  openclash.config.proxy_mode) echo "{mode}" ;;
  openclash.config.tproxy_port) echo "7895" ;;
  openclash.config.fakeip_range) echo "198.18.0.1/16" ;;
  openclash.config.fakeip_range6) echo "2001:2::1/64" ;;
  openclash.config.china_ip_route) echo "1" ;;
  openclash.config.china_ip6_route) echo "1" ;;
  openclash.config.ipv6_enable) echo "1" ;;
  openclash.config.ipv6_mode) echo "0" ;;
  openclash.config.enable_v6_udp_proxy) echo "1" ;;
  openclash.config.enable_redirect_dns) echo "1" ;;
  openclash.config.router_self_proxy) echo "1" ;;
  u60_wifi.repeater.enabled) echo "0" ;;
  *) exit 1 ;;
esac
""",
                    encoding="utf-8",
                )
                (bin_dir / "nft").write_text(
                    f"""#!/bin/sh
printf '%s\\n' "$*" >> "{nft_log}"
case "$*" in
  "list table inet fw4") exit 0 ;;
  *"list chain inet fw4 openclash_mangle_v6"*)
    echo "table inet fw4 {{"
    echo "  chain openclash_mangle_v6 {{"
    echo "    ct direction reply counter return # handle 11"
    echo "    ip6 nexthdr tcp mark set 0x00000162 tproxy ip6 to :7895 counter accept comment \\"OpenClash TCP Tproxy\\" # handle 22"
    echo "  }}"
    echo "}}"
    exit 0 ;;
  *"list chain inet fw4 openclash_mangle_output_v6"*)
    echo "  ct direction reply counter return # handle 31"
    echo "  meta mark set 0x00000162 counter accept # handle 32"
    exit 0 ;;
  *"list chain inet fw4 raw_prerouting"*|*"list chain inet fw4 raw_output"*)
    exit 0 ;;
  "list set inet fw4 china_ip_route"|"list set inet fw4 china_ip6_route"|"list set inet fw4 localnetwork6")
    exit 0 ;;
  "list set "*|"list chain "*)
    exit 1 ;;
esac
exit 0
""",
                    encoding="utf-8",
                )
                for b in ("fw4", "ip", "uci", "nft"):
                    (bin_dir / b).chmod(0o755)

                env = dict(os.environ, PATH=f"{bin_dir}:{os.environ.get('PATH', '')}")
                r = subprocess.run(["sh", str(patched), "--no-sync"], env=env, capture_output=True, text=True)
                self.assertEqual(r.returncode, 0, f"mode={mode} failed: {r.stderr}")
                logged = nft_log.read_text(encoding="utf-8")

                # Verify raw_prerouting & raw_output IPv6 IPA NoTrack guards are installed in all modes
                self.assertIn("insert rule inet fw4 raw_prerouting position 0 meta nfproto ipv6", logged)
                self.assertIn("insert rule inet fw4 raw_output position 0 meta nfproto ipv6", logged)
                self.assertIn("OpenClash v6 FakeIP TCP NoTrack", logged)

                if mode == "rule":
                    self.assertIn("add rule inet fw4 openclash_mangle ip daddr @china_ip_route counter return", logged)
                    self.assertIn("add rule inet fw4 openclash_raw_v6 ip6 daddr @china_ip6_route counter return", logged)
                    self.assertIn("OpenClash v6 TCP TProxy NoTrack", logged)
                    self.assertNotIn("OpenClash Direct Real-IP IPA Bypass", logged)
                elif mode == "direct":
                    self.assertIn("OpenClash Direct Real-IP IPA Bypass", logged)
                    self.assertIn("OpenClash Direct v6 Real-IP IPA Bypass", logged)
                    self.assertIn("OpenClash Direct v6 Track for IPA", logged)
                    self.assertNotIn("OpenClash v6 TCP TProxy NoTrack", logged)
                elif mode == "global":
                    self.assertNotIn("add rule inet fw4 openclash_mangle ip daddr @china_ip_route", logged)
                    self.assertNotIn("add rule inet fw4 openclash_raw_v6 ip6 daddr @china_ip6_route", logged)
                    self.assertIn("OpenClash v6 TCP TProxy NoTrack", logged)

    @unittest.skipUnless(platform.system() == "Linux", "Linux netlink C11 ASan/UBSan test")
    def test_04_linux_c_ipacm_ula_shim_and_hwstats_abi(self):
        cc = shutil.which("gcc") or shutil.which("clang")
        self.assertIsNotNone(cc)
        with tempfile.TemporaryDirectory() as td:
            tdir = Path(td)
            harness = tdir / "shim_test.c"
            harness.write_text(
                r"""
#include <arpa/inet.h>
#include <assert.h>
#include <linux/netlink.h>
#include <linux/rtnetlink.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <unistd.h>

extern void u60_ipacm_scrub_rtnl_ula(void *buf, size_t len);
extern void u60_ipacm_cleanup_stale_tables(void);
extern void u60_ipacm_query_wlan_clients(void);

struct msg_v6 {
    struct nlmsghdr nlh;
    struct ifaddrmsg ifa;
    struct rtattr rta;
    uint8_t addr[16];
};

static void pack_v6_msg(struct msg_v6 *m, uint16_t type, const char *ip6_str)
{
    memset(m, 0, sizeof(*m));
    m->nlh.nlmsg_len = NLMSG_LENGTH(sizeof(struct ifaddrmsg)) + RTA_SPACE(16);
    m->nlh.nlmsg_type = type;
    m->nlh.nlmsg_flags = NLM_F_MULTI;
    m->ifa.ifa_family = AF_INET6;
    m->ifa.ifa_prefixlen = 64;
    m->ifa.ifa_index = 5;
    m->rta.rta_type = IFA_ADDRESS;
    m->rta.rta_len = RTA_LENGTH(16);
    assert(inet_pton(AF_INET6, ip6_str, m->addr) == 1);
}

int main(void)
{
    /* Constructor must have cleared LD_PRELOAD */
    assert(getenv("LD_PRELOAD") == NULL);

    struct msg_v6 msgs[3];
    pack_v6_msg(&msgs[0], RTM_NEWADDR, "fd60:b31:5250::1");
    pack_v6_msg(&msgs[1], RTM_NEWADDR, "2409:8a55:1234:5678::1");
    pack_v6_msg(&msgs[2], RTM_DELADDR, "2001:2::1");

    uint32_t len0 = msgs[0].nlh.nlmsg_len;
    uint32_t len1 = msgs[1].nlh.nlmsg_len;
    uint32_t len2 = msgs[2].nlh.nlmsg_len;

    u60_ipacm_scrub_rtnl_ula(msgs, sizeof(msgs));

    /* Lengths untouched */
    assert(msgs[0].nlh.nlmsg_len == len0);
    assert(msgs[1].nlh.nlmsg_len == len1);
    assert(msgs[2].nlh.nlmsg_len == len2);

    /* ULA fd60:: and Fake-IP6 2001:2:: scrubbed to fe80:: link-local */
    assert(msgs[0].addr[0] == 0xfe && msgs[0].addr[1] == 0x80);
    assert(msgs[2].addr[0] == 0xfe && msgs[2].addr[1] == 0x80);

    /* Real 3GPP global 2409:8a55:: preserved byte-for-byte */
    uint8_t expect_global[16];
    assert(inet_pton(AF_INET6, "2409:8a55:1234:5678::1", expect_global) == 1);
    assert(memcmp(msgs[1].addr, expect_global, 16) == 0);

    /* Live NETLINK_ROUTE bind() + select() + recvmsg() hot-start state bootstrap check */
    int nlfd = socket(AF_NETLINK, SOCK_RAW, NETLINK_ROUTE);
    assert(nlfd >= 0);
    struct sockaddr_nl sa;
    memset(&sa, 0, sizeof(sa));
    sa.nl_family = AF_NETLINK;
    sa.nl_groups = RTMGRP_LINK | RTMGRP_IPV4_IFADDR | RTMGRP_IPV4_ROUTE;
    assert(bind(nlfd, (struct sockaddr *)&sa, sizeof(sa)) == 0);

    int got_link = 0, got_addr = 0;
    uint8_t rbuf[65536];
    for (int iter = 0; iter < 128; iter++) {
        fd_set rfds;
        FD_ZERO(&rfds);
        FD_SET(nlfd, &rfds);
        struct timeval tv = { .tv_sec = 0, .tv_usec = 0 };
        int s = select(nlfd + 1, &rfds, NULL, NULL, &tv);
        if (s <= 0 || !FD_ISSET(nlfd, &rfds))
            break;
        struct sockaddr_nl peer;
        struct iovec iov = { .iov_base = rbuf, .iov_len = sizeof(rbuf) };
        struct msghdr mh;
        memset(&mh, 0, sizeof(mh));
        mh.msg_name = &peer;
        mh.msg_namelen = sizeof(peer);
        mh.msg_iov = &iov;
        mh.msg_iovlen = 1;
        ssize_t n = recvmsg(nlfd, &mh, 0);
        assert(n >= (ssize_t)sizeof(struct nlmsghdr));
        assert(mh.msg_namelen == sizeof(struct sockaddr_nl));
        const struct nlmsghdr *nh = (const struct nlmsghdr *)rbuf;
        if (nh->nlmsg_type == RTM_NEWLINK) {
            const struct ifinfomsg *ifi = (const struct ifinfomsg *)NLMSG_DATA(nh);
            assert(ifi->ifi_change == 0xFFFFFFFFU);
            got_link++;
        } else if (nh->nlmsg_type == RTM_NEWADDR) {
            got_addr++;
        }
    }
    close(nlfd);
    assert(got_link >= 1 && got_addr >= 1);

    /* Safe no-op / regular-file ioctl resilience for NAT cleanup & WLAN client replay helpers */
    u60_ipacm_cleanup_stale_tables();
    u60_ipacm_query_wlan_clients();
    return 0;
}
""",
                encoding="utf-8",
            )
            shim_bin = tdir / "shim_test"
            subprocess.check_call([
                cc, "-O2", "-g", "-Wall", "-Wextra", "-Werror",
                "-fsanitize=address,undefined",
                str(REPO_ROOT / "src" / "u60-ipacm-shim.c"),
                str(harness),
                "-ldl", "-lpthread", "-o", str(shim_bin),
            ])
            env = dict(os.environ, LD_PRELOAD="")
            subprocess.check_call([str(shim_bin)], env=env)

            ipa_bin = tdir / "u60-ipa-ctl"
            subprocess.check_call([
                cc, "-O2", "-g", "-Wall", "-Wextra", "-Werror",
                "-fsanitize=address,undefined",
                str(REPO_ROOT / "src" / "u60-ipa-ctl.c"),
                "-o", str(ipa_bin),
            ])
            fake_tether = tdir / "tethering"
            fake_tether.write_text(
                "IPA_CLIENT_A5_WLAN_AMPDU_PROD->IPA_CLIENT_Q6_WAN_CONS:\n"
                "num_ipv4_bytes=1048576\nnum_ipv6_bytes=2097152\n"
                "num_ipv4_pkts=1000\nnum_ipv6_pkts=2000\n\n"
                "IPA_CLIENT_Q6_WAN_PROD->IPA_CLIENT_WLAN2_CONS:\n"
                "num_ipv4_bytes=10485760\nnum_ipv6_bytes=20971520\n"
                "num_ipv4_pkts=8000\nnum_ipv6_pkts=16000\n",
                encoding="utf-8",
            )
            hw_env = dict(os.environ, U60_IPA_TETHER_STATS_PATH=str(fake_tether))
            out = subprocess.check_output([str(ipa_bin), "hwstats", "rmnet_data0"], env=hw_env, text=True)
            self.assertIn("upstream=rmnet_data0\n", out)
            self.assertIn("hw_rx_bytes=31457280\n", out)
            self.assertIn("hw_tx_bytes=3145728\n", out)
            self.assertIn("hw_rx_pkts=24000\n", out)
            self.assertIn("hw_tx_pkts=3000\n", out)
            subprocess.check_call([str(ipa_bin), "hwstats-poll", "0"])

            fake_ipa_dev = tdir / "fake_ipa"
            fake_ipa_dev.write_text("", encoding="utf-8")
            clean_env = dict(os.environ, U60_IPA_DEV_PATH=str(fake_ipa_dev))
            c_out = subprocess.check_output([str(ipa_bin), "cleanup"], env=clean_env, text=True)
            self.assertIn("ipa_cleanup_ok rc=", c_out)
            w_out = subprocess.check_output([str(ipa_bin), "sync-wlan"], env=clean_env, text=True)
            self.assertIn("ipa_sync_wlan_ok rc=", w_out)


if __name__ == "__main__":
    unittest.main()
