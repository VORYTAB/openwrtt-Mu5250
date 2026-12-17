#!/bin/sh
# Unified Single-Process Multi-Interface Wi-Fi 7 (2.4G / 5G / 6G 320MHz EHT) hostapd launcher
# Passing wlan0.conf + wlan2.conf to ONE hostapd instance enables IEEE 802.11ax/be Co-Located RNR
# (Reduced Neighbor Report, Element 201) so 2.4G/5G beacons advertise 6 GHz AP out-of-band!
set -u

mkdir -p /var/run/hostapd

CONFS=""
NEED_WLAN2=0
if [ -f /var/run/hostapd-u60/wlan2.conf ]; then
	NEED_WLAN2=1
	CONFS="/var/run/hostapd-u60/wlan2.conf"
fi
if [ -f /var/run/hostapd-u60/wlan0.conf ]; then
	CONFS="$CONFS /var/run/hostapd-u60/wlan0.conf"
fi

[ -n "$CONFS" ] || exit 0

attempt=0
while [ ! -d /sys/class/net/wlan0 ] || [ ! -d /sys/class/net/br-lan ]; do
	attempt=$((attempt + 1))
	[ "$attempt" -lt 30 ] || exit 1
	sleep 1
done

PHY="$(ls /sys/class/ieee80211 2>/dev/null | head -n 1 || echo phy0)"
CC="$(uci -q get u60_wifi.global.country_code 2>/dev/null || echo US)"
if [ "$NEED_WLAN2" = "1" ] && grep -q '^op_class=13' /var/run/hostapd-u60/wlan2.conf 2>/dev/null; then
	case "$CC" in ""|CN|00) CC="US" ;; esac
fi
[ -n "$CC" ] && iw reg set "$CC" 2>/dev/null || :
# Ensure WCN7851 self-managed phy#0 regulatory domain matches CC before hostapd opens 6 GHz channels
if [ -n "$CC" ] && [ -x /usr/sbin/u60-ipa-ctl ] && [ -d /sys/class/net/wlan0 ]; then
	PHY_CC="$(iw reg get 2>/dev/null | awk '/^phy#/{p=1; next} p && /^country /{sub(/:.*/,"",$2); print $2; exit}')"
	if [ "$PHY_CC" != "$CC" ] && [ ! -f /var/run/hostapd-u60/wpa_supplicant-wlan0.conf ]; then
		ip link set dev wlan0 down 2>/dev/null || :
		ip link set dev wlan0 nomaster 2>/dev/null || :
		iw dev wlan0 set type managed 2>/dev/null || :
		ip link set dev wlan0 up 2>/dev/null || :
		/usr/sbin/u60-ipa-ctl country wlan0 "$CC" >/dev/null 2>&1 || :
		sleep 1
		ip link set dev wlan0 down 2>/dev/null || :
		iw dev wlan0 set type __ap 2>/dev/null || :
	fi
fi
if [ "$NEED_WLAN2" = "1" ] && [ ! -d /sys/class/net/wlan2 ]; then
	iw phy "$PHY" interface add wlan2 type __ap 2>/dev/null || :
	_m5="$(sed -n "/config wifi-iface 'main_5g'/,/^config /s/.*option macaddr '\([^']*\)'.*/\1/p" /proc/1/root/etc/config/wireless 2>/dev/null | head -n 1 | tr 'A-F' 'a-f')"
	[ -n "$_m5" ] || _m5="5c:7d:ae:2f:ab:fe"
	ip link set dev wlan2 address "$_m5" 2>/dev/null || :
fi

for IFACE in wlan2 wlan0; do
	rm -f "/var/run/hostapd/${IFACE}" 2>/dev/null || :
	if [ -f "/var/run/hostapd-u60/${IFACE}.conf" ] && [ -d "/sys/class/net/${IFACE}" ]; then
		ip link set dev "$IFACE" down 2>/dev/null || :
		ip link set dev "$IFACE" nomaster 2>/dev/null || :
		iw dev "$IFACE" set type __ap 2>/dev/null || :
	elif [ -d "/sys/class/net/${IFACE}" ]; then
		if [ "$IFACE" != "wlan0" ] || [ ! -f "/var/run/hostapd-u60/wpa_supplicant-wlan0.conf" ]; then
			ip link set dev "$IFACE" down 2>/dev/null || :
			ip link set dev "$IFACE" nomaster 2>/dev/null || :
		fi
	fi
done

if [ -f /var/run/hostapd-u60/wpa_supplicant-wlan0.conf ]; then
	# WCN7851 WISP STA+SAP mode: let wlan0 STA associate first so qcacld-3.0 never deadlocks
	# trying to CSA an already-beaconing SAP, then align 5 GHz wlan2 SAP onto STA's exact channel (SCC).
	w_try=0
	while [ "$w_try" -lt 7 ]; do
		if iw dev wlan0 link 2>/dev/null | grep -q "Connected to "; then
			break
		fi
		w_try=$((w_try + 1))
		sleep 1
	done
	if [ -f /var/run/hostapd-u60/wlan2.conf ] && grep -q '^hw_mode=a$' /var/run/hostapd-u60/wlan2.conf && ! grep -q '^op_class=13' /var/run/hostapd-u60/wlan2.conf; then
		STA_FREQ="$(iw dev wlan0 link 2>/dev/null | awk '/freq:/ {print int($2); exit}')"
		if [ -n "$STA_FREQ" ] && { { [ "$STA_FREQ" -ge 5180 ] && [ "$STA_FREQ" -le 5240 ]; } || { [ "$STA_FREQ" -ge 5745 ] && [ "$STA_FREQ" -le 5805 ]; }; }; then
			STA_CH=$(( (STA_FREQ - 5000) / 5 ))
			if [ "$STA_CH" -le 48 ]; then
				STA_SEG0=42
				PLUS=$(( ((STA_CH - 36) / 4) % 2 ))
			else
				STA_SEG0=155
				PLUS=$(( ((STA_CH - 149) / 4) % 2 ))
			fi
			if [ "$PLUS" -eq 0 ]; then
				HT_CAP='[HT40+][HT40-][SHORT-GI-20][SHORT-GI-40]'
			else
				HT_CAP='[HT40-][HT40+][SHORT-GI-20][SHORT-GI-40]'
			fi
			sed -i \
				-e "s/^channel=.*/channel=${STA_CH}/" \
				-e "s/^ht_capab=.*/ht_capab=${HT_CAP}/" \
				-e "s/^vht_oper_chwidth=.*/vht_oper_chwidth=1/" \
				-e "s/^he_oper_chwidth=.*/he_oper_chwidth=1/" \
				-e "s/^eht_oper_chwidth=.*/eht_oper_chwidth=1/" \
				-e "s/^vht_oper_centr_freq_seg0_idx=.*/vht_oper_centr_freq_seg0_idx=${STA_SEG0}/" \
				-e "s/^he_oper_centr_freq_seg0_idx=.*/he_oper_centr_freq_seg0_idx=${STA_SEG0}/" \
				-e "s/^eht_oper_centr_freq_seg0_idx=.*/eht_oper_centr_freq_seg0_idx=${STA_SEG0}/" \
				/var/run/hostapd-u60/wlan2.conf 2>/dev/null || :
		fi
	fi
else
	sleep 2
fi
# Prefer Qualcomm's official WCN7851 / qcacld-3.0 vendor hostapd (properly handles 160MHz DFS CAC,
# firmware probe-response offload, EHT RSNXE & iOS WPA3-SAE/PMF handshake without getting stuck in UNINITIALIZED).
# Safety net: if dual-band startup fails (e.g. wlan2.conf rejected by regdb/channel), immediately fall back
# to wlan0.conf alone so 2.4 GHz management Wi-Fi never goes completely dark!
run_hapd() {
	if [ -x /proc/1/root/usr/sbin/hostapd ] && [ -x /proc/1/root/lib/ld-musl-aarch64.so.1 ]; then
		# shellcheck disable=SC2086
		/proc/1/root/lib/ld-musl-aarch64.so.1 --library-path /proc/1/root/usr/lib:/proc/1/root/lib /proc/1/root/usr/sbin/hostapd "$@"
		return $?
	fi
	# shellcheck disable=SC2086
	/usr/sbin/hostapd "$@"
}

# WCN7851 qcacld-3.0 (wma_set_tx_power / wma_set_max_tx_power) silently ignores cfg80211 set_txpower
# until hostapd brings the AP vdev UP ("vdev id %d is not up"). Spawn a post-up helper on every start
# (including cold boot!) that waits for state=ENABLED (and DFS CAC completion) and pushes `txpower fixed`
# (updating both wmi_vdev_param_tx_pwrlimit 0x38 and beacon TX power, auto-clamped to channel reg max).
apply_post_up_txpower_bg() {
	(
		HCLI="/usr/sbin/hostapd_cli"
		if [ -x /proc/1/root/usr/sbin/hostapd_cli ] && [ -x /proc/1/root/lib/ld-musl-aarch64.so.1 ]; then
			HCLI="/proc/1/root/lib/ld-musl-aarch64.so.1 --library-path /proc/1/root/usr/lib:/proc/1/root/lib /proc/1/root/usr/sbin/hostapd_cli"
		fi
		for _ifn in wlan0 wlan2; do
			[ -f "/var/run/hostapd-u60/${_ifn}.conf" ] || continue
			(
				_txp=30
				if [ -s "/var/run/hostapd-u60/${_ifn}.meta" ] && command -v jsonfilter >/dev/null 2>&1; then
					_mt="$(jsonfilter -i "/var/run/hostapd-u60/${_ifn}.meta" -e '@.txpower' 2>/dev/null || :)"
					case "$_mt" in ''|*[!0-9]*) ;; *) [ "$_mt" -ge 8 ] && [ "$_mt" -le 30 ] && _txp="$_mt" ;; esac
				fi
				_mbm=$((_txp * 100))
				_t=0
				while [ "$_t" -lt 75 ]; do
					if [ -e "/var/run/hostapd/${_ifn}" ]; then
						# shellcheck disable=SC2086
						_st="$($HCLI -p /var/run/hostapd -i "$_ifn" status 2>/dev/null || :)"
						case "$_st" in
							*"state=ENABLED"*)
								sleep 1
								ip link set dev "$_ifn" master br-lan 2>/dev/null || :
								iw dev "$_ifn" set txpower fixed "$_mbm" 2>/dev/null || \
									iw dev "$_ifn" set txpower limit "$_mbm" 2>/dev/null || :
								rm -f /tmp/u60-wifi-status.json 2>/dev/null || :
								exit 0
								;;
						esac
					fi
					_t=$((_t + 1))
					sleep 1
				done
			) </dev/null >/dev/null 2>&1 &
		done
	) </dev/null >/dev/null 2>&1 &
}

apply_post_up_txpower_bg

if [ "$NEED_WLAN2" = "1" ] && [ -f /var/run/hostapd-u60/wlan0.conf ]; then
	# shellcheck disable=SC2086
	run_hapd $CONFS
	rc=$?
	if [ "$rc" -ne 0 ]; then
		logger -t u60-wifi "Warning: dual-AP hostapd exited ($rc); keeping wlan0 AP online as failsafe"
		rm -f /var/run/hostapd/wlan2 /var/run/hostapd/wlan0 2>/dev/null || :
		[ -d /sys/class/net/wlan2 ] && ip link set dev wlan2 down 2>/dev/null || :
		exec /bin/sh -c '
			if [ -x /proc/1/root/usr/sbin/hostapd ] && [ -x /proc/1/root/lib/ld-musl-aarch64.so.1 ]; then
				exec /proc/1/root/lib/ld-musl-aarch64.so.1 --library-path /proc/1/root/usr/lib:/proc/1/root/lib /proc/1/root/usr/sbin/hostapd /var/run/hostapd-u60/wlan0.conf
			fi
			exec /usr/sbin/hostapd /var/run/hostapd-u60/wlan0.conf
		'
	fi
	exit 0
fi

if [ -x /proc/1/root/usr/sbin/hostapd ] && [ -x /proc/1/root/lib/ld-musl-aarch64.so.1 ]; then
	# shellcheck disable=SC2086
	exec /proc/1/root/lib/ld-musl-aarch64.so.1 --library-path /proc/1/root/usr/lib:/proc/1/root/lib /proc/1/root/usr/sbin/hostapd $CONFS
fi
# shellcheck disable=SC2086
exec /usr/sbin/hostapd $CONFS
