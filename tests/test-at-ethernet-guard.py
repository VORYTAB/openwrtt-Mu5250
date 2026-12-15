"""Exercise CGACT parsing and context checks without opening a modem."""
from pathlib import Path
import os
import shlex
import subprocess
import sys
import tempfile

src = Path(sys.argv[1]).read_text(encoding='utf-8')
a = src.index('static gboolean parse_cgact(')
b = src.index('static int run_at_command(', a)
entry = src[b:src.index('    /* Normalize CRLF', b)]
assert entry.index('parse_cgact(cmd, activation_cids)') < entry.index('open(devs[di]')
assert entry.index('check_activation_contexts(out, activation_cids)') < entry.index('write(fd, req,')

with tempfile.TemporaryDirectory() as tmp:
    p = Path(tmp)
    (p / 'test.c').write_text(r'''
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <glib.h>
''' + src[a:b] + r'''
static gboolean permitted(const char *command, const char *response) {
    gboolean cids[256] = {FALSE};
    if (parse_cgact(command, cids)) return FALSE;
    for (unsigned i = 1; i < 256; i++)
        if (cids[i]) return check_activation_contexts(response, cids);
    return TRUE;
}
int main(void) {
    const char *contexts = "AT+CGDCONT?\r\n+CGDCONT: 24,\"IPV4V6\",\"ctnet\"\r\n"
                           "+CGDCONT: 25,\"eThErNeT\",\"test\"\r\n+CGDCONT: 1, \"IP\",\"data\"\r\n\r\nOK\r\n";
    assert(permitted("AT+CGACT=1,24", contexts));
    assert(permitted("at +cgact=1, 024,1", contexts));
    assert(!permitted("AT+CGACT=1,25", contexts));
    assert(!permitted("AT+CGACT=1,1,25", contexts));
    assert(!permitted("AT+CGACT=1", contexts));
    assert(!permitted("AT+CGACT=1,", contexts));
    assert(!permitted("AT+CGACT=1,0", contexts));
    assert(!permitted("AT+CGACT=1,256", contexts));
    assert(!permitted("AT+CGACT=1,1foo", contexts));
    assert(!permitted("AT+CGACT=1,1;+CGACT=1,25", contexts));
    assert(!permitted("AT+CGACT=1,26", contexts));
    assert(!permitted("AT+CGACT=1,24", "ERROR\r\n"));
    assert(!permitted("AT+CGACT=1,24", "+CGDCONT: 24,\"IP\"\r\n"));
    assert(!permitted("AT+CGACT=1,24", "+CGDCONT: 24,\"UNKNOWN\"\r\nOK\r\n"));
    assert(!permitted("AT+CGACT=1,24", "+CGDCONT: 24,\"IP\"\r\n+CGDCONT: 24,\"IP\"\r\nOK\r\n"));
    assert(permitted("AT+CGACT?", ""));
    assert(permitted("AT+CGACT=?", ""));
    assert(permitted("AT+CGACT=0,25", ""));
    assert(permitted("AT+CGDCONT?", ""));
    return 0;
}
''', encoding='utf-8')
    flags = shlex.split(os.environ['GLIB_FLAGS']) if 'GLIB_FLAGS' in os.environ else subprocess.check_output(
        ['pkg-config', '--cflags', '--libs', 'glib-2.0'], text=True).split()
    exe = Path(sys.argv[2]).resolve() if len(sys.argv) > 2 else p / 'test'
    subprocess.run([os.environ.get('CC', 'cc'), '-std=c11', '-Wall', '-Wextra', '-Werror', str(p / 'test.c'), '-o', str(exe), *flags], check=True)
    if len(sys.argv) == 2:
        subprocess.run([str(exe)], check=True)
        print('19 offline AT guard cases passed')
