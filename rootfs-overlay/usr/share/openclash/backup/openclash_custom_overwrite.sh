#!/bin/sh
. /usr/share/openclash/ruby.sh
. /usr/share/openclash/log.sh
. /lib/functions.sh

# Executed automatically by /etc/init.d/openclash during YAML generation.
# Ensures Fake-IP mode always uses directly-reachable domestic DoH/UDP DNS for
# non-FakeIP and Direct-mode lookups, preventing GFW DNS blackholes when switching
# between Rule, Global, and Direct modes on cellular WAN.

CONFIG_FILE="$1"
en_mode="$(uci -q get openclash.config.en_mode || echo fake-ip)"

case "$en_mode" in
   fake-ip*)
      LOG_TIP "Applying U60 Fake-IP Multi-Mode DNS & Dual-Stack PCDN Safeguards..."
      ruby_edit "$CONFIG_FILE" "['dns']['respect-rules']" "false"
      ruby_edit "$CONFIG_FILE" "['dns']['default-nameserver']" "['223.5.5.5', '119.29.29.29', '2400:3200::1']"
      ruby_edit "$CONFIG_FILE" "['dns']['direct-nameserver']" "['https://dns.alidns.com/dns-query', 'https://doh.pub/dns-query', '223.5.5.5', '119.29.29.29']"
      ruby_edit "$CONFIG_FILE" "['dns']['nameserver']" "['https://dns.alidns.com/dns-query', 'https://doh.pub/dns-query', '223.5.5.5', '119.29.29.29']"
      filter_mode="$(uci -q get openclash.config.fakeip_filter_mode || echo blacklist)"
      if [ "$filter_mode" != "whitelist" ]; then
         # Return real CN IPs for domestic speedtest/carrier domains so they take the zero-copy
         # kernel NAT @china_ip_route fastpath instead of Fake-IP TPROXY (prevents uplink jitter).
         ruby_arr_insert_arr "$CONFIG_FILE" "['dns']['fake-ip-filter']" "'99999'" \
            "['+.caict.ac.cn', '+.cnspeedtest.cn', '+.cnspeed.cn', '+.speedtest.cn', '+.10086.cn', '+.10010.com', '+.189.cn', '+.wo.cn', '+.chinamobile.com', '+.chinaunicom.cn', '+.chinatelecom.cn']"
      fi
      sed -i '/^[[:space:]]*fake-ip-range6:/d' "$CONFIG_FILE"
      ;;
esac

exit 0
