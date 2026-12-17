#!/bin/sh
. /usr/share/openclash/log.sh
. /lib/functions.sh

# Executed automatically by /etc/init.d/openclash at the end of set_firewall()
# and invoked with --no-sync by u60-ctl oc-mode when switching proxy modes live.
# Upgrades IPv4 TCP from stateful NAT REDIRECT (:7892) to pure stateless mangle TPROXY (:7895),
# unifies IPv4/IPv6 TCP+UDP on TPROXY with kernel socket transparent fastpath & WAN ingress guard,
# enforces true full-tunnel routing in Global mode, and provides sub-millisecond DoH/DoT fallback in Direct mode.

NO_SYNC="${1:-}"

LOG_TIP "Start Add Custom Firewall Rules (Full-Stack TCP+UDP TPROXY)..."

command -v fw4 >/dev/null 2>&1 || exit 0
nft list table inet fw4 >/dev/null 2>&1 || exit 0

en_mode="$(uci -q get openclash.config.en_mode || echo fake-ip)"
case "$en_mode" in
   *-tun|*-mix)
      # User explicitly selected TUN/Mix mode in UI; skip pure-TPROXY override
      exit 0
      ;;
esac

PROXY_FWMARK="0x162"
PROXY_ROUTE_TABLE="354"
tproxy_port="$(uci -q get openclash.config.tproxy_port)"
[ -n "$tproxy_port" ] || tproxy_port="7895"

fakeip_range="$(uci -q get openclash.config.fakeip_range)"
if [ -z "$fakeip_range" ] || [ "$fakeip_range" = "0" ]; then
   fakeip_range="198.18.0.1/16"
fi
fakeip_range6="$(uci -q get openclash.config.fakeip_range6)"
if [ -z "$fakeip_range6" ] || [ "$fakeip_range6" = "0" ]; then
   fakeip_range6="2001:2::1/64"
fi

proxy_mode="$(uci -q get openclash.config.proxy_mode || echo rule)"
china_ip_route="$(uci -q get openclash.config.china_ip_route || echo 0)"
china_ip6_route="$(uci -q get openclash.config.china_ip6_route || echo 0)"
ipv6_enable="$(uci -q get openclash.config.ipv6_enable || echo 0)"
ipv6_mode="$(uci -q get openclash.config.ipv6_mode || echo 0)"
enable_v6_udp_proxy="$(uci -q get openclash.config.enable_v6_udp_proxy || echo 1)"
enable_redirect_dns="$(uci -q get openclash.config.enable_redirect_dns || echo 1)"
router_self_proxy="$(uci -q get openclash.config.router_self_proxy || echo 1)"
wisp_enabled="$(uci -q get u60_wifi.repeater.enabled || echo 0)"

# 1. Ensure IPv4 policy routing rule & local table 354 exist for fwmark 0x162
ip rule list | grep -q "lookup $PROXY_ROUTE_TABLE" || ip rule add fwmark "$PROXY_FWMARK" table "$PROXY_ROUTE_TABLE" 2>/dev/null
ip route show table "$PROXY_ROUTE_TABLE" 2>/dev/null | grep -q "^local default" || ip route add local 0.0.0.0/0 dev lo table "$PROXY_ROUTE_TABLE" 2>/dev/null

# 2. Remove IPv4 TCP NAT REDIRECT hooks (dstnat -> openclash, nat_output -> openclash_output)
#    while keeping DNS port 53 hijack in dstnat intact for LAN ONLY (never hijack WAN rmnet* port 53!).
for h in $(nft -a list chain inet fw4 dstnat 2>/dev/null | awk '/jump openclash / {print $NF}'); do
   nft delete rule inet fw4 dstnat handle "$h" 2>/dev/null || true
done
nft flush chain inet fw4 openclash 2>/dev/null || true
for h in $(nft -a list chain inet fw4 dstnat 2>/dev/null | awk '/OpenClash Skip (WAN|WISP WAN) DNS Hijack/ {print $NF}'); do
   nft delete rule inet fw4 dstnat handle "$h" 2>/dev/null || true
done
nft 'insert rule inet fw4 dstnat position 0 iifname "rmnet*" counter return comment "OpenClash Skip WAN DNS Hijack"' 2>/dev/null || true
if [ "$wisp_enabled" = "1" ]; then
   nft 'insert rule inet fw4 dstnat position 0 iifname "wlan0" counter return comment "OpenClash Skip WISP WAN DNS Hijack"' 2>/dev/null || true
fi

for h in $(nft -a list chain inet fw4 nat_output 2>/dev/null | awk '/jump openclash_output / {print $NF}'); do
   nft delete rule inet fw4 nat_output handle "$h" 2>/dev/null || true
done
nft flush chain inet fw4 openclash_output 2>/dev/null || true

# Remove obsolete "ct status dnat accept" in input chain (no longer needed without TCP REDIRECT,
# and leaving it at position 0 would allow unsolicited WAN DNAT packets to bypass input_wan!)
for h in $(nft -a list chain inet fw4 input 2>/dev/null | awk '/OpenClash Redirect Accept/ {print $NF}'); do
   nft delete rule inet fw4 input handle "$h" 2>/dev/null || true
done

# 3. Ensure TPROXY accept rule exists in fw4 input chain
if [ -z "$(nft list chain inet fw4 input 2>/dev/null | grep 'OpenClash TPROXY Accept')" ]; then
   nft insert rule inet fw4 input position 0 meta mark "$PROXY_FWMARK" accept comment \"OpenClash TPROXY Accept\" 2>/dev/null || true
fi

# 3b. Direct-mode Blocked Foreign DoH/DoT Fast-Fallback Guard
#     Prevents Android Private DNS / Chrome Secure DNS from hanging 10-15s on GFW-blackholed
#     8.8.8.8 / 1.1.1.1 / dns.google (:443/:853) when in Global-Direct mode.
for h in $(nft -a list chain inet fw4 forward 2>/dev/null | awk '/jump openclash_direct_guard/ {print $NF}'); do
   nft delete rule inet fw4 forward handle "$h" 2>/dev/null || true
done
nft add chain inet fw4 openclash_direct_guard 2>/dev/null || true
nft flush chain inet fw4 openclash_direct_guard 2>/dev/null || true

if [ "$proxy_mode" = "direct" ]; then
   nft 'add rule inet fw4 openclash_direct_guard ip daddr { 1.0.0.1, 1.1.1.1, 8.8.4.4, 8.8.8.8, 9.9.9.9 } meta l4proto tcp th dport { 443, 853 } counter reject with tcp reset' 2>/dev/null || true
   nft 'add rule inet fw4 openclash_direct_guard ip daddr { 1.0.0.1, 1.1.1.1, 8.8.4.4, 8.8.8.8, 9.9.9.9 } meta l4proto udp th dport { 443, 853 } counter reject' 2>/dev/null || true
   nft 'add rule inet fw4 openclash_direct_guard ip6 daddr { 2001:4860:4860::8844, 2001:4860:4860::8888, 2606:4700:4700::1001, 2606:4700:4700::1111, 2620:fe::fe } meta l4proto tcp th dport { 443, 853 } counter reject with tcp reset' 2>/dev/null || true
   nft 'add rule inet fw4 openclash_direct_guard ip6 daddr { 2001:4860:4860::8844, 2001:4860:4860::8888, 2606:4700:4700::1001, 2606:4700:4700::1111, 2620:fe::fe } meta l4proto udp th dport { 443, 853 } counter reject' 2>/dev/null || true
   nft 'insert rule inet fw4 forward position 0 iifname "br-lan" counter jump openclash_direct_guard comment "OpenClash Direct DoH/DoT FastFallback"' 2>/dev/null || true
fi

# 4. Rebuild openclash_mangle for unified IPv4 TCP + UDP TPROXY + socket fastpath
for h in $(nft -a list chain inet fw4 mangle_prerouting 2>/dev/null | awk '/jump openclash_mangle / {print $NF}'); do
   nft delete rule inet fw4 mangle_prerouting handle "$h" 2>/dev/null || true
done

nft add chain inet fw4 openclash_mangle 2>/dev/null || true
nft flush chain inet fw4 openclash_mangle

# Never TPROXY unsolicited inbound packets from cellular WAN or active WISP WAN interfaces
nft 'add rule inet fw4 openclash_mangle iifname "rmnet*" counter return'
[ "$wisp_enabled" = "1" ] && nft 'add rule inet fw4 openclash_mangle iifname "wlan0" counter return'
# Bypass LAN / RFC1918 / CGNAT / loopback / multicast destinations
nft 'add rule inet fw4 openclash_mangle ip daddr @localnetwork counter return'
# Bypass reply packets
nft 'add rule inet fw4 openclash_mangle ct direction reply counter return'
# Never TPROXY DNS port 53 (handled cleanly by dstnat / dnsmasq -> Mihomo :7874)
nft 'add rule inet fw4 openclash_mangle meta l4proto { tcp, udp } th dport 53 counter return'
if [ "$proxy_mode" = "direct" ]; then
   nft 'add rule inet fw4 openclash_mangle ip daddr { 1.0.0.1, 1.1.1.1, 8.8.4.4, 8.8.8.8, 9.9.9.9 } th dport { 443, 853 } counter return comment "OpenClash Direct DoH/DoT Bypass"' 2>/dev/null || true
fi
# O(1) kernel transparent socket fastpath for established TCP/UDP TPROXY flows
nft "add rule inet fw4 openclash_mangle meta l4proto { tcp, udp } socket transparent 1 meta mark set $PROXY_FWMARK counter accept comment \"OpenClash Socket Fastpath\""

if [ "$en_mode" = "fake-ip" ]; then
   nft "add rule inet fw4 openclash_mangle meta l4proto { tcp, udp } ip daddr { $fakeip_range } meta mark set $PROXY_FWMARK tproxy ip to 127.0.0.1:$tproxy_port counter accept comment \"OpenClash FakeIP TCP+UDP TProxy\""
fi

if [ "$proxy_mode" = "direct" ]; then
   nft 'add rule inet fw4 openclash_mangle counter return comment "OpenClash Direct Real-IP IPA Bypass"'
fi

nft list set inet fw4 wan_ac_black_ips >/dev/null 2>&1 && nft 'add rule inet fw4 openclash_mangle ip daddr @wan_ac_black_ips counter return'
nft list set inet fw4 wan_ac_black_ports >/dev/null 2>&1 && nft 'add rule inet fw4 openclash_mangle th dport @wan_ac_black_ports counter return'
nft list set inet fw4 lan_ac_black_ips >/dev/null 2>&1 && nft 'add rule inet fw4 openclash_mangle ip saddr @lan_ac_black_ips counter return'
nft list set inet fw4 lan_ac_black_macs >/dev/null 2>&1 && nft 'add rule inet fw4 openclash_mangle ether saddr @lan_ac_black_macs counter return'

if [ "$en_mode" = "redir-host" ] && nft list set inet fw4 common_ports >/dev/null 2>&1; then
   nft 'add rule inet fw4 openclash_mangle th dport != @common_ports counter return'
fi

if [ "$proxy_mode" != "global" ]; then
   if [ "$china_ip_route" = "1" ] && nft list set inet fw4 china_ip_route >/dev/null 2>&1; then
      if [ "$enable_redirect_dns" != "2" ] && nft list set inet fw4 china_ip_route_pass >/dev/null 2>&1; then
         nft 'add rule inet fw4 openclash_mangle ip daddr @china_ip_route ip daddr != @china_ip_route_pass counter return'
      else
         nft 'add rule inet fw4 openclash_mangle ip daddr @china_ip_route counter return'
      fi
   elif [ "$china_ip_route" = "2" ] && nft list set inet fw4 china_ip_route >/dev/null 2>&1; then
      if [ "$enable_redirect_dns" != "2" ] && nft list set inet fw4 china_ip_route_pass >/dev/null 2>&1; then
         nft 'add rule inet fw4 openclash_mangle ip daddr != @china_ip_route ip daddr != @china_ip_route_pass counter return'
      else
         nft 'add rule inet fw4 openclash_mangle ip daddr != @china_ip_route counter return'
      fi
   fi
fi

nft list chain inet fw4 openclash_upnp >/dev/null 2>&1 && nft 'add rule inet fw4 openclash_mangle ip protocol udp counter jump openclash_upnp'
nft "add rule inet fw4 openclash_mangle meta l4proto { tcp, udp } meta mark set $PROXY_FWMARK tproxy ip to 127.0.0.1:$tproxy_port counter accept comment \"OpenClash TCP+UDP TProxy\""
nft 'insert rule inet fw4 mangle_prerouting position 0 meta nfproto ipv4 meta l4proto { tcp, udp } counter jump openclash_mangle comment "OpenClash IPv4 TCP+UDP TProxy"'

# 5. Rebuild openclash_mangle_output for Router-Self IPv4 TCP + UDP TPROXY (reroute -> lo -> openclash_mangle)
for h in $(nft -a list chain inet fw4 mangle_output 2>/dev/null | awk '/jump openclash_mangle_output / {print $NF}'); do
   nft delete rule inet fw4 mangle_output handle "$h" 2>/dev/null || true
done

if [ "$router_self_proxy" = "1" ] || { [ "$enable_redirect_dns" != "2" ] && [ "$en_mode" = "fake-ip" ]; }; then
   nft add chain inet fw4 openclash_mangle_output 2>/dev/null || true
   nft flush chain inet fw4 openclash_mangle_output
   nft 'add rule inet fw4 openclash_mangle_output meta skgid 65534 counter return'
   nft 'add rule inet fw4 openclash_mangle_output ip daddr @localnetwork counter return'
   nft 'add rule inet fw4 openclash_mangle_output ct direction reply counter return'
   nft 'add rule inet fw4 openclash_mangle_output meta l4proto { tcp, udp } th dport 53 counter return'
   nft list set inet fw4 wan_ac_black_ips >/dev/null 2>&1 && nft 'add rule inet fw4 openclash_mangle_output ip daddr @wan_ac_black_ips counter return'
   nft list set inet fw4 wan_ac_black_ports >/dev/null 2>&1 && nft 'add rule inet fw4 openclash_mangle_output th dport @wan_ac_black_ports counter return'

   if [ "$en_mode" = "redir-host" ] && nft list set inet fw4 common_ports >/dev/null 2>&1; then
      nft 'add rule inet fw4 openclash_mangle_output th dport != @common_ports counter return'
   fi
   if [ "$en_mode" = "fake-ip" ]; then
      nft "add rule inet fw4 openclash_mangle_output meta l4proto { tcp, udp } ip daddr { $fakeip_range } meta mark set $PROXY_FWMARK counter accept"
   fi
   if [ "$router_self_proxy" = "1" ] && [ "$proxy_mode" != "direct" ]; then
      if [ "$proxy_mode" != "global" ]; then
         if [ "$china_ip_route" = "1" ] && nft list set inet fw4 china_ip_route >/dev/null 2>&1; then
            if [ "$enable_redirect_dns" != "2" ] && nft list set inet fw4 china_ip_route_pass >/dev/null 2>&1; then
               nft 'add rule inet fw4 openclash_mangle_output ip daddr @china_ip_route ip daddr != @china_ip_route_pass counter return'
            else
               nft 'add rule inet fw4 openclash_mangle_output ip daddr @china_ip_route counter return'
            fi
         elif [ "$china_ip_route" = "2" ] && nft list set inet fw4 china_ip_route >/dev/null 2>&1; then
            if [ "$enable_redirect_dns" != "2" ] && nft list set inet fw4 china_ip_route_pass >/dev/null 2>&1; then
               nft 'add rule inet fw4 openclash_mangle_output ip daddr != @china_ip_route ip daddr != @china_ip_route_pass counter return'
            else
               nft 'add rule inet fw4 openclash_mangle_output ip daddr != @china_ip_route counter return'
            fi
         fi
      fi
      nft "add rule inet fw4 openclash_mangle_output meta l4proto { tcp, udp } meta mark set $PROXY_FWMARK counter accept"
   fi
   nft 'insert rule inet fw4 mangle_output position 0 meta nfproto ipv4 meta l4proto { tcp, udp } counter jump openclash_mangle_output comment "OpenClash Router TCP+UDP TProxy"'
fi

# 6. Harden & accelerate IPv6 TPROXY chains (WAN ingress guard + DNS bypass + socket fastpath + mode-aware CN bypass)
if nft list chain inet fw4 openclash_mangle_v6 >/dev/null 2>&1; then
   for h in $(nft -a list chain inet fw4 openclash_mangle_v6 2>/dev/null | awk '/OpenClash Direct v6 (DoH\/DoT|Real-IP IPA) Bypass/ {print $NF}'); do
      nft delete rule inet fw4 openclash_mangle_v6 handle "$h" 2>/dev/null || true
   done

   if [ "$proxy_mode" = "global" ]; then
      for h in $(nft -a list chain inet fw4 openclash_mangle_v6 2>/dev/null | awk '/@china_ip6_route / {print $NF}'); do
         nft delete rule inet fw4 openclash_mangle_v6 handle "$h" 2>/dev/null || true
      done
   elif [ "$proxy_mode" = "direct" ]; then
      h_v6_tcp="$(nft -a list chain inet fw4 openclash_mangle_v6 2>/dev/null | awk '/OpenClash TCP Tproxy/ {print $NF; exit}')"
      if [ -n "$h_v6_tcp" ]; then
         nft "insert rule inet fw4 openclash_mangle_v6 position $h_v6_tcp counter return comment \"OpenClash Direct v6 Real-IP IPA Bypass\"" 2>/dev/null || true
      fi
   elif [ "$china_ip6_route" = "1" ] && nft list set inet fw4 china_ip6_route >/dev/null 2>&1; then
      if ! nft list chain inet fw4 openclash_mangle_v6 2>/dev/null | grep -q '@china_ip6_route '; then
         h_v6_tcp="$(nft -a list chain inet fw4 openclash_mangle_v6 2>/dev/null | awk '/OpenClash TCP Tproxy/ {print $NF; exit}')"
         if [ -n "$h_v6_tcp" ]; then
            if [ "$enable_redirect_dns" != "2" ] && nft list set inet fw4 china_ip6_route_pass >/dev/null 2>&1; then
               nft "insert rule inet fw4 openclash_mangle_v6 position $h_v6_tcp ip6 daddr @china_ip6_route ip6 daddr != @china_ip6_route_pass counter return" 2>/dev/null || true
            else
               nft "insert rule inet fw4 openclash_mangle_v6 position $h_v6_tcp ip6 daddr @china_ip6_route counter return" 2>/dev/null || true
            fi
         fi
      fi
   fi

   v6_rules="$(nft list chain inet fw4 openclash_mangle_v6 2>/dev/null)"
   h_v6_reply="$(nft -a list chain inet fw4 openclash_mangle_v6 2>/dev/null | awk '/ct direction reply/ {print $NF; exit}')"
   if [ -n "$h_v6_reply" ]; then
      echo "$v6_rules" | grep -q 'OpenClash v6 Socket Fastpath' || \
         nft "add rule inet fw4 openclash_mangle_v6 position $h_v6_reply meta l4proto { tcp, udp } socket transparent 1 meta mark set $PROXY_FWMARK counter accept comment \"OpenClash v6 Socket Fastpath\"" 2>/dev/null || true
      echo "$v6_rules" | grep -q 'th dport 53' || \
         nft "add rule inet fw4 openclash_mangle_v6 position $h_v6_reply meta l4proto { tcp, udp } th dport 53 counter return" 2>/dev/null || true
      if [ "$proxy_mode" = "direct" ]; then
         nft "add rule inet fw4 openclash_mangle_v6 position $h_v6_reply ip6 daddr { 2001:4860:4860::8844, 2001:4860:4860::8888, 2606:4700:4700::1001, 2606:4700:4700::1111, 2620:fe::fe } th dport { 443, 853 } counter return comment \"OpenClash Direct v6 DoH/DoT Bypass\"" 2>/dev/null || true
      fi
   fi
   echo "$v6_rules" | grep -q 'iifname "rmnet\*"' || \
      nft 'insert rule inet fw4 openclash_mangle_v6 position 0 iifname "rmnet*" counter return' 2>/dev/null || true
   if [ "$wisp_enabled" = "1" ]; then
      echo "$v6_rules" | grep -q 'iifname "wlan0"' || \
         nft 'insert rule inet fw4 openclash_mangle_v6 position 0 iifname "wlan0" counter return' 2>/dev/null || true
   fi
fi

if nft list chain inet fw4 openclash_mangle_output_v6 >/dev/null 2>&1; then
   if [ "$proxy_mode" = "global" ]; then
      for h in $(nft -a list chain inet fw4 openclash_mangle_output_v6 2>/dev/null | awk '/@china_ip6_route / {print $NF}'); do
         nft delete rule inet fw4 openclash_mangle_output_v6 handle "$h" 2>/dev/null || true
      done
   elif [ "$china_ip6_route" = "1" ] && nft list set inet fw4 china_ip6_route >/dev/null 2>&1; then
      if ! nft list chain inet fw4 openclash_mangle_output_v6 2>/dev/null | grep -q '@china_ip6_route '; then
         h_v6_out_tail="$(nft -a list chain inet fw4 openclash_mangle_output_v6 2>/dev/null | awk '/meta mark set/ && !/ip6 daddr/ {print $NF; exit}')"
         if [ -n "$h_v6_out_tail" ]; then
            if [ "$enable_redirect_dns" != "2" ] && nft list set inet fw4 china_ip6_route_pass >/dev/null 2>&1; then
               nft "insert rule inet fw4 openclash_mangle_output_v6 position $h_v6_out_tail ip6 daddr @china_ip6_route ip6 daddr != @china_ip6_route_pass counter return" 2>/dev/null || true
            else
               nft "insert rule inet fw4 openclash_mangle_output_v6 position $h_v6_out_tail ip6 daddr @china_ip6_route counter return" 2>/dev/null || true
            fi
         fi
      fi
   fi

   v6_out_rules="$(nft list chain inet fw4 openclash_mangle_output_v6 2>/dev/null)"
   h_v6_out="$(nft -a list chain inet fw4 openclash_mangle_output_v6 2>/dev/null | awk '/ct direction reply/ {print $NF; exit}')"
   if [ -n "$h_v6_out" ] && ! echo "$v6_out_rules" | grep -q 'th dport 53'; then
      nft "add rule inet fw4 openclash_mangle_output_v6 position $h_v6_out meta l4proto { tcp, udp } th dport 53 counter return" 2>/dev/null || true
   fi
fi

# 6b. IPAv5.5 Hardware IPv6CT Coexistence Guard (raw_prerouting / raw_output notrack for IPv6 TPROXY ONLY):
#     Qualcomm ipacm (ProcessTCPorUDPMsg_v6) offloads any IPv6 nf_conntrack entry matching br-lan's /64 prefix
#     because IPv6 has no IPS_SRC_NAT flag. Marking foreign TPROXY-intercepted IPv6 flows (and Mihomo's spoofed
#     IP_TRANSPARENT replies) as `notrack` at priority raw (-300) keeps them out of nf_conntrack so ipacm never
#     hijacks proxied foreign IPv6 streams into /dev/ipaIpv6CTTable, while domestic CN IPv6 (@china_ip6_route)
#     and Direct-mode Real-IPv6 remain tracked and achieve full IPAv5.5 + WCN7851 WDI3 hardware acceleration.
for h in $(nft -a list chain inet fw4 raw_prerouting 2>/dev/null | awk '/jump openclash_raw_v6 / {print $NF}'); do
   nft delete rule inet fw4 raw_prerouting handle "$h" 2>/dev/null || true
done
for h in $(nft -a list chain inet fw4 raw_output 2>/dev/null | awk '/jump openclash_raw_out_v6 / {print $NF}'); do
   nft delete rule inet fw4 raw_output handle "$h" 2>/dev/null || true
done
nft flush chain inet fw4 openclash_raw_v6 2>/dev/null || true
nft flush chain inet fw4 openclash_raw_out_v6 2>/dev/null || true

if [ "$ipv6_enable" = "1" ] && [ "$ipv6_mode" = "0" ] && \
   nft list chain inet fw4 openclash_mangle_v6 >/dev/null 2>&1 && \
   nft list chain inet fw4 raw_prerouting >/dev/null 2>&1; then
   nft add chain inet fw4 openclash_raw_v6 2>/dev/null || true
   nft flush chain inet fw4 openclash_raw_v6

   nft 'add rule inet fw4 openclash_raw_v6 iifname "rmnet*" counter return'
   [ "$wisp_enabled" = "1" ] && nft 'add rule inet fw4 openclash_raw_v6 iifname "wlan0" counter return'
   nft 'add rule inet fw4 openclash_raw_v6 iif "lo" counter return'
   nft list set inet fw4 localnetwork6 >/dev/null 2>&1 && nft 'add rule inet fw4 openclash_raw_v6 ip6 daddr @localnetwork6 counter return'
   nft 'add rule inet fw4 openclash_raw_v6 meta l4proto { tcp, udp } th dport 53 counter return'
   nft 'add rule inet fw4 openclash_raw_v6 meta l4proto { tcp, udp } socket transparent 1 counter notrack accept comment "OpenClash v6 Raw Socket Fastpath"'

   nft list set inet fw4 lan_ac_black_ipv6s >/dev/null 2>&1 && nft 'add rule inet fw4 openclash_raw_v6 ip6 saddr @lan_ac_black_ipv6s counter return'
   nft list set inet fw4 lan_ac_black_macs >/dev/null 2>&1 && nft 'add rule inet fw4 openclash_raw_v6 ether saddr @lan_ac_black_macs counter return'

   if [ "$en_mode" = "fake-ip" ]; then
      nft "add rule inet fw4 openclash_raw_v6 meta l4proto tcp ip6 daddr { $fakeip_range6 } counter notrack accept comment \"OpenClash v6 FakeIP TCP NoTrack\""
      [ "$enable_v6_udp_proxy" = "1" ] && \
         nft "add rule inet fw4 openclash_raw_v6 meta l4proto udp ip6 daddr { $fakeip_range6 } counter notrack accept comment \"OpenClash v6 FakeIP UDP NoTrack\""
   fi

   nft list set inet fw4 wan_ac_black_ipv6s >/dev/null 2>&1 && nft 'add rule inet fw4 openclash_raw_v6 ip6 daddr @wan_ac_black_ipv6s counter return'
   nft list set inet fw4 wan_ac_black_ports >/dev/null 2>&1 && nft 'add rule inet fw4 openclash_raw_v6 th dport @wan_ac_black_ports counter return'
   if [ "$en_mode" = "redir-host" ] && nft list set inet fw4 common_ports >/dev/null 2>&1; then
      nft 'add rule inet fw4 openclash_raw_v6 th dport != @common_ports counter return'
   fi

   if [ "$proxy_mode" = "direct" ]; then
      nft 'add rule inet fw4 openclash_raw_v6 counter return comment "OpenClash Direct v6 Track for IPA"'
   else
      if [ "$proxy_mode" != "global" ]; then
         if [ "$china_ip6_route" = "1" ] && nft list set inet fw4 china_ip6_route >/dev/null 2>&1; then
            if [ "$enable_redirect_dns" != "2" ] && nft list set inet fw4 china_ip6_route_pass >/dev/null 2>&1; then
               nft 'add rule inet fw4 openclash_raw_v6 ip6 daddr @china_ip6_route ip6 daddr != @china_ip6_route_pass counter return'
            else
               nft 'add rule inet fw4 openclash_raw_v6 ip6 daddr @china_ip6_route counter return'
            fi
         elif [ "$china_ip6_route" = "2" ] && nft list set inet fw4 china_ip6_route >/dev/null 2>&1; then
            if [ "$enable_redirect_dns" != "2" ] && nft list set inet fw4 china_ip6_route_pass >/dev/null 2>&1; then
               nft 'add rule inet fw4 openclash_raw_v6 ip6 daddr != @china_ip6_route ip6 daddr != @china_ip6_route_pass counter return'
            else
               nft 'add rule inet fw4 openclash_raw_v6 ip6 daddr != @china_ip6_route counter return'
            fi
         fi
      fi
      nft 'add rule inet fw4 openclash_raw_v6 meta l4proto tcp counter notrack accept comment "OpenClash v6 TCP TProxy NoTrack"'
      [ "$enable_v6_udp_proxy" = "1" ] && \
         nft 'add rule inet fw4 openclash_raw_v6 meta l4proto udp counter notrack accept comment "OpenClash v6 UDP TProxy NoTrack"'
   fi

   nft 'insert rule inet fw4 raw_prerouting position 0 meta nfproto ipv6 meta l4proto { tcp, udp } counter jump openclash_raw_v6 comment "OpenClash IPv6 IPA NoTrack Guard"'

   if nft list chain inet fw4 raw_output >/dev/null 2>&1; then
      nft add chain inet fw4 openclash_raw_out_v6 2>/dev/null || true
      nft flush chain inet fw4 openclash_raw_out_v6
      nft 'add rule inet fw4 openclash_raw_out_v6 oif "lo" counter return'
      nft 'add rule inet fw4 openclash_raw_out_v6 meta l4proto { tcp, udp } socket transparent 1 counter notrack accept comment "OpenClash v6 TProxy Reply NoTrack"'
      nft 'insert rule inet fw4 raw_output position 0 meta nfproto ipv6 meta l4proto { tcp, udp } counter jump openclash_raw_out_v6 comment "OpenClash IPv6 Reply IPA NoTrack Guard"'
   fi
fi

# 7. Ensure buggy out-of-tree shortcut-fe stays unloaded (matches Stock B31; prevents Raw-IP CHECKSUM_PARTIAL ACK corruption)
if [ -d /sys/module/shortcut_fe_cm ] && [ -x /proc/1/root/sbin/rmmod ]; then
   chroot /proc/1/root /sbin/rmmod shortcut_fe_cm >/dev/null 2>&1 || true
fi

# 8. Auto-sync GLOBAL selector on OpenClash startup so Global mode works immediately even from Zashboard/LuCI
if [ "$NO_SYNC" != "--no-sync" ] && [ -x /usr/bin/u60-ctl ]; then
   (/usr/bin/u60-ctl oc-sync-global >/dev/null 2>&1) &
fi

LOG_TIP "Full-Stack TCP+UDP TPROXY Firewall Rules Applied (mode=$proxy_mode, port=$tproxy_port, fwmark=$PROXY_FWMARK)."
exit 0
