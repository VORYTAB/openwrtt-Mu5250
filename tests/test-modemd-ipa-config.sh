#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Extract the actual fallback without starting a second daemon or reading hardware.
set -eu
cd "$(dirname "$0")/.."
{
    cat <<'UC'
let cached, contents, reads;
function read_first(path, def) { return cached; }
let fs = { readfile: function(path) { reads++; return contents; } };
function config() {
UC
    sed -n '/let wcfg = read_first(.*u60-wlan-gipaconfig/,/let wdi3_active/{ /let wdi3_active/!p; }' rootfs-overlay/usr/sbin/u60-modemd
    cat <<'UC'
    return wcfg;
}
let cases = [
    [ '', 'gIPAConfig=0x6d\n', '0x6d' ],
    [ '', '#gIPAConfig=5\nOther=1\r\ngIPAConfig= 109 \r\n', '109' ],
    [ '', 'PrefixgIPAConfig=9\n', '0' ],
    [ '', 'gIPAConfig=\n', '0' ],
    [ '', null, '0' ],
    [ '', 'gIPAConfig=0x00', '0' ],
    [ '', 'gIPAConfig=000', '0' ],
    [ '', 'gIPAConfig=broken', '0' ],
    [ '', 'gIPAConfig=0\ngIPAConfig=5\n', '0' ],
    [ '0x6d', 'gIPAConfig=0\n', '0x6d' ]
];
for (let test in cases) {
    cached = test[0]; contents = test[1]; reads = 0;
    assert(config() === test[2]);
    assert(reads === (cached == '' ? 1 : 0));
}
printf("IPA config: %d cases passed\n", length(cases));
UC
} | ucode -
