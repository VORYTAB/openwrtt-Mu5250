#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Regression suite for Issue #52: per-destination SMS forwarding retry & safe auto-delete.
set -eu
cd "$(dirname "$0")/.."

if ! command -v ucode >/dev/null 2>&1; then
	echo "SKIP: ucode binary not installed on host"
	exit 0
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

export U60_STATE_DIR="$WORK/state"
export U60_TMP_DIR="$WORK/tmp"
export U60_NAS_CTL_BIN="$WORK/mock-nas-ctl"
export U60_CTL_BIN="$WORK/run-u60-ctl"
export U60_SMTP_SEND_BIN="$WORK/mock-smtp"
export U60_CURL_BIN="$WORK/mock-curl"
export U60_BARK_BOOT_ID="boot-1"
mkdir -p "$U60_STATE_DIR" "$U60_TMP_DIR"

cat >"$U60_CTL_BIN" <<'SH'
#!/bin/sh
exec ucode rootfs-overlay/usr/bin/u60-ctl "$@"
SH
chmod +x "$U60_CTL_BIN"

cat >"$U60_NAS_CTL_BIN" <<'SH'
#!/bin/sh
if [ "$1" = "sms-list-raw" ]; then
	cat "$U60_TMP_DIR/mock-raw.json"
	exit 0
fi
if [ "$1" = "sms-delete" ]; then
	echo "$2:$3" >>"$U60_TMP_DIR/deletes.log"
	cat "$U60_TMP_DIR/mock-del-resp.json"
	exit 0
fi
echo '{"ok":true}'
SH
chmod +x "$U60_NAS_CTL_BIN"

cat >"$U60_SMTP_SEND_BIN" <<'SH'
#!/bin/sh
echo "smtp" >>"$U60_TMP_DIR/smtp.log"
cat "$U60_TMP_DIR/mock-smtp-resp.json"
SH
chmod +x "$U60_SMTP_SEND_BIN"

cat >"$U60_CURL_BIN" <<'SH'
#!/bin/sh
echo "curl" >>"$U60_TMP_DIR/curl.log"
cat "$U60_TMP_DIR/mock-tg-body.json"
printf "\n__HTTP_CODE__:%s" "$(cat "$U60_TMP_DIR/mock-tg-code.txt")"
SH
chmod +x "$U60_CURL_BIN"

# Simple 7-bit SMS-DELIVER PDU ("Code 123456" from 10086)
PDU="000405810180F60000622191210000320BC3F79B0E8AC966B49B0D"
printf '{"ok":true,"items":[{"storage":"nv","index":1,"pdu":"%s"}]}\n' "$PDU" >"$U60_TMP_DIR/mock-raw.json"
printf '{"ok":true}\n' >"$U60_TMP_DIR/mock-del-resp.json"
printf '{"ok":true,"code":250,"message":"250 OK"}\n' >"$U60_TMP_DIR/mock-smtp-resp.json"

cat >"$U60_STATE_DIR/bark.json" <<'JSON'
{
  "enabled": true,
  "bark_enabled": false,
  "tg_enabled": true,
  "tg_api_base": "https://api.telegram.org",
  "tg_bot_token": "123456:ABCDEF",
  "tg_chat_id": "998877",
  "email_enabled": true,
  "email_smtp_host": "smtp.example.com",
  "email_smtp_port": 465,
  "email_security": "ssl",
  "email_user": "bot@example.com",
  "email_pass": "secret",
  "email_from": "bot@example.com",
  "email_to": "user@example.com",
  "auto_delete_pushed": true
}
JSON

# 1. TG 429 (Retry-After: 45) + SMTP 250 -> must NOT delete, must record retry >= 45s
echo "429" >"$U60_TMP_DIR/mock-tg-code.txt"
echo '{"ok":false,"error_code":429,"description":"Too Many Requests: retry after 45","parameters":{"retry_after":45}}' >"$U60_TMP_DIR/mock-tg-body.json"
ucode rootfs-overlay/usr/sbin/u60-bark check >/dev/null
[ ! -f "$U60_TMP_DIR/deletes.log" ]
[ "$(wc -l <"$U60_TMP_DIR/smtp.log" | tr -d ' ')" = "1" ]
[ "$(wc -l <"$U60_TMP_DIR/curl.log" | tr -d ' ')" = "1" ]
[ -f "$U60_TMP_DIR/u60-bark-retries.json" ]
[ -f "$U60_STATE_DIR/bark-partial.json" ]

# 2. Retry after expiring timer, simulate delete failure first -> only TG retried (no 2nd SMTP), delete fails cleanly
echo '{"10086|2026-12-19 12:00:00|11|Code 123456":{"tries":1,"next_ts":0}}' >"$U60_TMP_DIR/u60-bark-retries.json"
echo "200" >"$U60_TMP_DIR/mock-tg-code.txt"
echo '{"ok":true}' >"$U60_TMP_DIR/mock-tg-body.json"
echo '{"ok":false}' >"$U60_TMP_DIR/mock-del-resp.json"
ucode rootfs-overlay/usr/sbin/u60-bark check >/dev/null
[ "$(wc -l <"$U60_TMP_DIR/smtp.log" | tr -d ' ')" = "1" ]
[ "$(wc -l <"$U60_TMP_DIR/curl.log" | tr -d ' ')" = "2" ]

# 3. High-capacity (30 NV slots) --readonly & sms-read -> must NOT invoke sms-delete
rm -f "$U60_TMP_DIR/deletes.log"
{
	printf '{"ok":true,"items":['
	i=1
	while [ "$i" -le 30 ]; do
		[ "$i" -gt 1 ] && printf ','
		printf '{"storage":"nv","index":%d,"pdu":"%s"}' "$i" "$PDU"
		i=$((i + 1))
	done
	printf ']}\n'
} >"$U60_TMP_DIR/mock-raw.json"
"$U60_CTL_BIN" sms-list --readonly >/dev/null
"$U60_CTL_BIN" sms-read all >/dev/null
[ ! -f "$U60_TMP_DIR/deletes.log" ]

# 4. Slot reuse guard on sms-delete -> must reject mismatched fingerprint without deleting
printf '{"ok":true,"items":[{"storage":"nv","index":1,"pdu":"%s"}]}\n' "$PDU" >"$U60_TMP_DIR/mock-raw.json"
echo '{"ok":true}' >"$U60_TMP_DIR/mock-del-resp.json"
if "$U60_CTL_BIN" sms-delete "nv:1" "10086|2026-12-19 12:00:00|9|DIFFERENT" >/dev/null 2>&1; then
	echo "FAIL: expected slot mismatch rejection"
	exit 1
fi
[ ! -f "$U60_TMP_DIR/deletes.log" ]

echo "bark delivery regression: all cases passed"
