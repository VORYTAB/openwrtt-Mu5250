#!/bin/sh
# Runtime Environment & AudioReach / Modem Voice NV Manager for ZTE U60 Pro (SDX75 / B31)
set -u

STATE_DIR="/data/openwrt-custom/state"
CERT_FILE="$STATE_DIR/u60-tls.crt"
KEY_FILE="$STATE_DIR/u60-tls.key"
LOADER="/proc/1/root/lib/ld-musl-aarch64.so.1"
LIBPATH="/proc/1/root/usr/lib:/proc/1/root/lib"
QMI_DIAG="$LOADER --library-path $LIBPATH /usr/libexec/u60-qmi-diag"

mkdir -p "$STATE_DIR"

ensure_cert() {
	if [ -s "$CERT_FILE" ] && [ -s "$KEY_FILE" ]; then
		return 0
	fi
	OPENSSL_BIN="/proc/1/root/usr/bin/openssl"
	[ -x "$OPENSSL_BIN" ] || return 1

	TMP_CNF="/tmp/.u60-openssl-$$.cnf"
	cat > "$TMP_CNF" <<'EOF'
[req]
distinguished_name = req_dn
x509_extensions = v3_req
prompt = no

[req_dn]
CN = ZTE U60 Pro
O = U60 OpenWrt

[v3_req]
basicConstraints = CA:FALSE
keyUsage = digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = IP:192.168.0.1,IP:127.0.0.1,DNS:u60.lan,DNS:localhost
EOF

	$LOADER --library-path "$LIBPATH" "$OPENSSL_BIN" ecparam -name prime256v1 -genkey -noout -out "${KEY_FILE}.tmp" >/dev/null 2>&1 && \
	$LOADER --library-path "$LIBPATH" "$OPENSSL_BIN" req -new -x509 -key "${KEY_FILE}.tmp" -out "${CERT_FILE}.tmp" -days 3650 -config "$TMP_CNF" >/dev/null 2>&1 && \
	chmod 0600 "${KEY_FILE}.tmp" && chmod 0644 "${CERT_FILE}.tmp" && \
	mv -f "${KEY_FILE}.tmp" "$KEY_FILE" && mv -f "${CERT_FILE}.tmp" "$CERT_FILE"
	rm -f "$TMP_CNF" "${KEY_FILE}.tmp" "${CERT_FILE}.tmp"
}

modem_graceful_reload() {
	/usr/sbin/u60-nas-ctl at "AT+CFUN=0" >/dev/null 2>&1 || \
		qmicli -d qrtr://3 --dms-set-operating-mode=low-power >/dev/null 2>&1 || :
	sleep 2
	/usr/sbin/u60-nas-ctl at "AT+CFUN=1" >/dev/null 2>&1 || \
		qmicli -d qrtr://3 --dms-set-operating-mode=online >/dev/null 2>&1 || :
	for _i in $(seq 1 15); do
		op="$(qmicli -d qrtr://3 --dms-get-operating-mode 2>/dev/null || :)"
		if printf '%s\n' "$op" | grep -q "Mode: 'online'"; then
			break
		fi
		if [ ! -f "$STATE_DIR/airplane-mode.enabled" ] && \
		   printf '%s\n' "$op" | grep -qE "Mode: '(low-power|shutting-down|persistent-low-power)'"; then
			/usr/sbin/u60-nas-ctl at "AT+CFUN=1" >/dev/null 2>&1 || \
				qmicli -d qrtr://3 --dms-set-operating-mode=online >/dev/null 2>&1 || :
		fi
		sleep 1
	done
	/etc/init.d/u60-5g restart >/dev/null 2>&1 || :
}

is_hal_cmdline() {
	line="$1"
	pat="$2"
	case "$line" in
		"$pat "* | "/proc/1/root$pat "* | "ld-musl-aarch64.so.1 "*"$pat "* | "/proc/1/root/lib/ld-musl-aarch64.so.1 "*"$pat "*)
			return 0
			;;
	esac
	return 1
}

count_proc_arg() {
	pat="$1"
	cnt=0
	for cmdf in /proc/[0-9]*/cmdline; do
		[ -r "$cmdf" ] || continue
		pid="${cmdf#/proc/}"
		pid="${pid%/cmdline}"
		[ "$pid" = "$$" ] && continue
		line="$(tr '\0' ' ' < "$cmdf" 2>/dev/null || :)"
		if is_hal_cmdline "$line" "$pat"; then
			cnt=$((cnt + 1))
		fi
	done
	printf '%d\n' "$cnt"
}

kill_proc_arg() {
	pat="$1"
	sig="${2:-TERM}"
	for cmdf in /proc/[0-9]*/cmdline; do
		[ -r "$cmdf" ] || continue
		pid="${cmdf#/proc/}"
		pid="${pid%/cmdline}"
		[ "$pid" = "$$" ] && continue
		line="$(tr '\0' ' ' < "$cmdf" 2>/dev/null || :)"
		if is_hal_cmdline "$line" "$pat"; then
			kill "-$sig" "$pid" 2>/dev/null || :
		fi
	done
}

spawn_clean_daemon() {
	(
		exec 3>&- 4>&- 5>&- 6>&- 7>&- 8>&- 9>&- 2>/dev/null || :
		exec $LOADER --library-path "$LIBPATH" "$@" </dev/null >/dev/null 2>&1
	) &
}

start_hal() {
	# 1. Load Qualcomm AudioReach SPF / GPR / Stub Soundcard kernel modules idempotently
	if [ ! -d /sys/module/machine_dlkm ] || ! grep -q 'sdxtavili2ssndc' /proc/asound/cards 2>/dev/null; then
		chroot /proc/1/root /etc/initscripts/start_audio_le start >/dev/null 2>&1 || :
		for _w in 1 2 3 4 5; do
			grep -q 'sdxtavili2ssndc' /proc/asound/cards 2>/dev/null && break
			sleep 1
		done
	fi

	# 2. Mount binderfs in OpenWrt /dev/binderfs for servicemanager <-> agm_server IPC
	mkdir -p /dev/binderfs
	if ! grep -q ' /dev/binderfs ' /proc/mounts 2>/dev/null; then
		mount -t binder binder /dev/binderfs 2>/dev/null || :
	fi
	chmod 0666 /dev/binderfs/* 2>/dev/null || :
	[ -e /dev/binder ]    || ln -sf /dev/binderfs/binder /dev/binder
	[ -e /dev/hwbinder ]  || ln -sf /dev/binderfs/hwbinder /dev/hwbinder
	[ -e /dev/vndbinder ] || ln -sf /dev/binderfs/vndbinder /dev/vndbinder

	# 3. Symlink AudioReach PAL / AGM XML topologies, ACDB calibration & primary HAL .so
	for f in /proc/1/root/etc/*.xml /proc/1/root/etc/acdbdata; do
		[ -e "$f" ] || continue
		bn="${f##*/}"
		[ -e "/etc/$bn" ] || ln -sf "$f" "/etc/$bn"
	done
	mkdir -p /usr/lib/hw
	for so in /proc/1/root/usr/lib/audio.primary* /proc/1/root/usr/lib/libagm*plugin*.so; do
		[ -e "$so" ] || continue
		bn="${so##*/}"
		[ -e "/usr/lib/$bn" ] || ln -sf "$so" "/usr/lib/$bn"
	done
	if [ -e /proc/1/root/usr/lib/hw/audio.primary.default.so ] && [ ! -e /usr/lib/hw/audio.primary.default.so ]; then
		ln -sf /proc/1/root/usr/lib/hw/audio.primary.default.so /usr/lib/hw/audio.primary.default.so
	elif [ -e /proc/1/root/usr/lib/audio.primary.default.so ] && [ ! -e /usr/lib/hw/audio.primary.default.so ]; then
		ln -sf /proc/1/root/usr/lib/audio.primary.default.so /usr/lib/hw/audio.primary.default.so
	fi

	# 4. Ensure single stock-jailed diag-router (keeps agm_server libdiag socket connected
	#    at 0% CPU and avoids root MHI USB handle thread storm), servicemanager, agm_server, and csd_server
	if ubus call service list '{"name":"u60-voice"}' 2>/dev/null | grep -q '"diag_router"'; then
		for _dw in 1 2 3 4; do
			[ "$(count_proc_arg '/usr/bin/diag-router')" -ge 1 ] && break
			sleep 1
		done
	fi
	dr_cnt="$(count_proc_arg '/usr/bin/diag-router')"
	if [ "$dr_cnt" -gt 1 ]; then
		cleanup_stray_diag
		sleep 1
		dr_cnt="$(count_proc_arg '/usr/bin/diag-router')"
	fi
	if [ "$dr_cnt" -eq 0 ]; then
		if [ -x /proc/1/root/sbin/ujail ] && [ -e /proc/1/root/etc/capabilities/diag-router.json ]; then
			(
				exec 3>&- 4>&- 5>&- 6>&- 7>&- 8>&- 9>&- 2>/dev/null || :
				exec /usr/sbin/chroot /proc/1/root /sbin/ujail -n diag-router -U system -G system -C /etc/capabilities/diag-router.json -- /usr/bin/diag-router </dev/null >/dev/null 2>&1
			) &
		else
			spawn_clean_daemon /proc/1/root/usr/bin/diag-router
		fi
		sleep 1
	fi

	sm_cnt="$(count_proc_arg '/usr/bin/servicemanager')"
	if [ "$sm_cnt" -gt 1 ]; then
		kill_proc_arg '/usr/bin/servicemanager' KILL
		sleep 1
		sm_cnt="$(count_proc_arg '/usr/bin/servicemanager')"
	fi
	if [ "$sm_cnt" -eq 0 ]; then
		spawn_clean_daemon /proc/1/root/usr/bin/servicemanager
		sleep 1
	fi

	agm_cnt="$(count_proc_arg '/usr/bin/agm_server')"
	if [ "$agm_cnt" -gt 1 ]; then
		kill_proc_arg '/usr/bin/agm_server' KILL
		rm -f /tmp/mbb_agm_server_ready
		sleep 1
		agm_cnt="$(count_proc_arg '/usr/bin/agm_server')"
	fi
	if [ "$agm_cnt" -eq 0 ]; then
		rm -f /tmp/mbb_agm_server_ready
		spawn_clean_daemon /proc/1/root/usr/bin/agm_server
	fi
	for _w in 1 2 3 4 5 6 7 8; do
		[ -e /tmp/mbb_agm_server_ready ] && break
		sleep 1
	done

	csd_cnt="$(count_proc_arg '/usr/bin/csd_server')"
	if [ "$csd_cnt" -gt 1 ]; then
		kill_proc_arg '/usr/bin/csd_server' KILL
		sleep 1
		csd_cnt="$(count_proc_arg '/usr/bin/csd_server')"
	fi
	if [ "$csd_cnt" -eq 0 ]; then
		spawn_clean_daemon /proc/1/root/usr/bin/csd_server
		sleep 1
	fi

	# 5. Ensure modem NV 5280 (voice call type), Thin_UI=0, sms_only=0, ue_usage_setting=0 & IMS VoNR/VoLTE Sub0 config
	nv_out="$($QMI_DIAG set-voice-nv 1 2>/dev/null || :)"
	case "$nv_out" in
		*'"changed":true'*)
			modem_graceful_reload
			;;
		*)
			if [ ! -f "$STATE_DIR/airplane-mode.enabled" ] && \
			   qmicli -d qrtr://3 --dms-get-operating-mode 2>/dev/null | grep -qE "Mode: '(low-power|shutting-down|persistent-low-power)'"; then
				/usr/sbin/u60-nas-ctl at "AT+CFUN=1" >/dev/null 2>&1 || \
					qmicli -d qrtr://3 --dms-set-operating-mode=online >/dev/null 2>&1 || :
			fi
			;;
	esac
	return 0
}

stop_hal() {
	# On daemon restart (--no-nv), keep servicemanager/agm_server/csd_server alive so Binder handles never race or orphan
	if [ "${1:-}" = "--no-nv" ]; then
		return 0
	fi

	kill_proc_arg '/usr/bin/csd_server' TERM
	kill_proc_arg '/usr/bin/agm_server' TERM
	sleep 1
	kill_proc_arg '/usr/bin/csd_server' KILL
	kill_proc_arg '/usr/bin/agm_server' KILL
	rm -f /tmp/mbb_agm_server_ready

	# Restore pure data-centric / IoT-SIM friendly sms_only=1, ue_usage_setting=1 & Sub0 IMS SMS-only config if changed
	nv_out="$($QMI_DIAG set-voice-nv 0 2>/dev/null || :)"
	case "$nv_out" in
		*'"changed":true'*)
			modem_graceful_reload
			;;
	esac
	return 0
}

cleanup_stray_diag() {
	# Kill only unmanaged diag-router instances (whose PID and PPid do NOT match procd's
	# u60-voice.diag_router ujail supervisor) before/after procd registers diag_router.
	managed_pid="$(ubus call service list '{"name":"u60-voice"}' 2>/dev/null | \
		jsonfilter -e '@["u60-voice"].instances.diag_router.pid' 2>/dev/null || :)"
	killed_any=0
	for cmdf in /proc/[0-9]*/cmdline; do
		[ -r "$cmdf" ] || continue
		pid="${cmdf#/proc/}"
		pid="${pid%/cmdline}"
		[ "$pid" = "$$" ] && continue
		[ -n "$managed_pid" ] && [ "$pid" = "$managed_pid" ] && continue
		ppid="$(awk '/^PPid:/{print $2}' "/proc/$pid/status" 2>/dev/null || :)"
		[ -n "$managed_pid" ] && [ "$ppid" = "$managed_pid" ] && continue
		line="$(tr '\0' ' ' < "$cmdf" 2>/dev/null || :)"
		if is_hal_cmdline "$line" '/usr/bin/diag-router'; then
			kill -TERM "$pid" 2>/dev/null || :
			killed_any=1
		fi
	done
	if [ "$killed_any" = "1" ]; then
		usleep 150000 2>/dev/null || sleep 1
		for cmdf in /proc/[0-9]*/cmdline; do
			[ -r "$cmdf" ] || continue
			pid="${cmdf#/proc/}"
			pid="${pid%/cmdline}"
			[ "$pid" = "$$" ] && continue
			[ -n "$managed_pid" ] && [ "$pid" = "$managed_pid" ] && continue
			ppid="$(awk '/^PPid:/{print $2}' "/proc/$pid/status" 2>/dev/null || :)"
			[ -n "$managed_pid" ] && [ "$ppid" = "$managed_pid" ] && continue
			line="$(tr '\0' ' ' < "$cmdf" 2>/dev/null || :)"
			if is_hal_cmdline "$line" '/usr/bin/diag-router'; then
				kill -KILL "$pid" 2>/dev/null || :
			fi
		done
	fi
	return 0
}

case "${1:-}" in
	ensure-cert)        ensure_cert ;;
	cleanup-stray-diag) cleanup_stray_diag ;;
	start-hal)          ensure_cert; start_hal ;;
	stop-hal)           stop_hal "${2:-}" ;;
	*)
		echo "Usage: $0 {ensure-cert|cleanup-stray-diag|start-hal|stop-hal [--no-nv]}" >&2
		exit 1
		;;
esac
