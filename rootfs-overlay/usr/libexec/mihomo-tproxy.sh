#!/bin/sh
# Pure nftables IPv4 + IPv6 TCP & UDP TPROXY controller for Custom Mihomo v1.19.34
# Uses separate `ip` and `ip6` tables because B31 kernel builds in CONFIG_NFT_FIB_IPV4=y and
# CONFIG_NFT_FIB_IPV6=y (while CONFIG_NFT_FIB_INET is not set).
set -eu

ACTION="${1:-setup}"
MIHOMO_DIR="/etc/mihomo"
LAN_IF="br-lan"
TPROXY_PORT="7893"
DNS_PORT="1053"
ROUTING_MARK="7894"
FWMARK="0x162"
TABLE_ID="2022"
RULE_PREF="8999"
NFT_TABLE4="mihomo_tproxy4"
NFT_TABLE6="mihomo_tproxy6"
NFT_FILE="/tmp/run/mihomo-tproxy.nft"

clean_tproxy() {
	nft delete table ip "$NFT_TABLE4" 2>/dev/null || :
	nft delete table ip6 "$NFT_TABLE6" 2>/dev/null || :
	while ip -4 rule del pref "$RULE_PREF" 2>/dev/null; do :; done
	while ip -6 rule del pref "$RULE_PREF" 2>/dev/null; do :; done
	ip -4 route flush table "$TABLE_ID" 2>/dev/null || :
	ip -6 route flush table "$TABLE_ID" 2>/dev/null || :
}

setup_tproxy() {
	clean_tproxy
	mkdir -p /tmp/run

	ip -4 rule add fwmark "$FWMARK" lookup "$TABLE_ID" pref "$RULE_PREF"
	ip -4 route replace local 0.0.0.0/0 dev lo table "$TABLE_ID"

	ip -6 rule add fwmark "$FWMARK" lookup "$TABLE_ID" pref "$RULE_PREF"
	ip -6 route replace local ::/0 dev lo table "$TABLE_ID"

	chn4_elems=""
	if [ -s "$MIHOMO_DIR/chnroute.txt" ]; then
		chn4_elems="$(awk '!/^[[:space:]]*($|#)/ { gsub(/[[:space:]]+/, ""); printf "%s, ", $0 }' "$MIHOMO_DIR/chnroute.txt" | sed 's/, $//')"
	fi

	chn6_elems=""
	if [ -s "$MIHOMO_DIR/chnroute6.txt" ]; then
		chn6_elems="$(awk '!/^[[:space:]]*($|#)/ { gsub(/[[:space:]]+/, ""); printf "%s, ", $0 }' "$MIHOMO_DIR/chnroute6.txt" | sed 's/, $//')"
	fi

	{
		cat <<EOF
table ip $NFT_TABLE4 {
	set reserved4 {
		type ipv4_addr
		flags interval
		auto-merge
		elements = {
			0.0.0.0/8,
			10.0.0.0/8,
			100.64.0.0/10,
			127.0.0.0/8,
			169.254.0.0/16,
			172.16.0.0/12,
			192.168.0.0/16,
			224.0.0.0/4,
			240.0.0.0/4
		}
	}

	set chnroute4 {
		type ipv4_addr
		flags interval
		auto-merge
EOF
		if [ -n "$chn4_elems" ]; then
			printf '\t\telements = { %s }\n' "$chn4_elems"
		fi
		cat <<EOF
	}

	chain dstnat_dns {
		type nat hook prerouting priority dstnat - 5; policy accept;
		iifname "$LAN_IF" meta l4proto { tcp, udp } th dport 53 redirect to :$DNS_PORT
	}

	chain prerouting_tproxy {
		type filter hook prerouting priority mangle; policy accept;
		meta mark $ROUTING_MARK return
		meta l4proto != { tcp, udp } return
		th dport 53 return
		fib daddr type { local, broadcast, multicast, anycast } return
		ip daddr @reserved4 return
		socket transparent 1 meta mark set $FWMARK accept
		iifname != "$LAN_IF" return
		ip daddr @chnroute4 return
		meta l4proto { tcp, udp } tproxy to 127.0.0.1:$TPROXY_PORT meta mark set $FWMARK accept
	}
}

table ip6 $NFT_TABLE6 {
	set reserved6 {
		type ipv6_addr
		flags interval
		auto-merge
		elements = {
			::/128,
			::1/128,
			fe80::/10,
			fc00::/7,
			ff00::/8
		}
	}

	set chnroute6 {
		type ipv6_addr
		flags interval
		auto-merge
EOF
		if [ -n "$chn6_elems" ]; then
			printf '\t\telements = { %s }\n' "$chn6_elems"
		fi
		cat <<EOF
	}

	chain dstnat_dns {
		type nat hook prerouting priority dstnat - 5; policy accept;
		iifname "$LAN_IF" meta l4proto { tcp, udp } th dport 53 redirect to :$DNS_PORT
	}

	chain raw_prerouting_notrack {
		type filter hook prerouting priority raw; policy accept;
		meta mark $ROUTING_MARK return
		meta l4proto != { tcp, udp } return
		th dport 53 return
		fib daddr type { local, broadcast, multicast, anycast } return
		ip6 daddr @reserved6 return
		socket transparent 1 notrack accept
		iifname != "$LAN_IF" return
		ip6 daddr @chnroute6 return
		meta l4proto { tcp, udp } notrack accept
	}

	chain raw_output_notrack {
		type filter hook output priority raw; policy accept;
		oif "lo" return
		meta l4proto { tcp, udp } socket transparent 1 notrack accept
	}

	chain prerouting_tproxy {
		type filter hook prerouting priority mangle; policy accept;
		meta mark $ROUTING_MARK return
		meta l4proto != { tcp, udp } return
		th dport 53 return
		fib daddr type { local, broadcast, multicast, anycast } return
		ip6 daddr @reserved6 return
		socket transparent 1 meta mark set $FWMARK accept
		iifname != "$LAN_IF" return
		ip6 daddr @chnroute6 return
		meta l4proto { tcp, udp } tproxy to [::1]:$TPROXY_PORT meta mark set $FWMARK accept
	}
}
EOF
	} > "$NFT_FILE"

	nft -f "$NFT_FILE"
	rm -f "$NFT_FILE"
}

case "$ACTION" in
	setup) setup_tproxy ;;
	clean) clean_tproxy ;;
	*) echo "Usage: $0 {setup|clean}" >&2; exit 2 ;;
esac
