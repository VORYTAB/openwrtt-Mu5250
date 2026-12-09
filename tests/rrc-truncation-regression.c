#define main collector_main
#include "../src/u60-qmi-diag.c"
#undef main
#include <assert.h>

static int fake_send(qmi_client_type client, unsigned int id, void *req, unsigned int req_len, void *reply, unsigned int reply_len, unsigned int timeout) {
    (void)client; (void)id; (void)req; (void)req_len; (void)timeout;
    assert(reply_len == 0x40c);
    uint8_t *r = reply;
    r[4] = 0xfe; r[5] = 3;
    r[8] = 0x28; r[9] = 0x14;
    r[10] = 0x21; r[11] = 0xb8;
    r[20] = 26; r[44] = 9;
    r[49] = 0xf9; r[50] = 0x13;
    r[0x404] = 132;
    return 0;
}

int main(void) {
    uint8_t reply[0x40c];
    int n = sig_fetch_zlog(NULL, fake_send, 0xb821, 0, reply);
    assert(n == SIG_ZLOG_MAX);
    SigSource source = { .log_id = 0xb821, .rat = "NR" };
    SigAssembler assembler = {0};
    SigParsed parsed = { .emit = true };
    sig_parse_rrc(&source, reply + 8, n, &assembler, &parsed);
    assert(parsed.emit && parsed.truncated && parsed.segment_id == 0);
    assert(parsed.declared_payload_len == 5113 && parsed.payload_len == 969);
    assert(strcmp(parsed.channel, "UL_DCCH") == 0);
    assert(strcmp(parsed.direction, "uplink") == 0);
    puts("truncated B821 fixture passed");
    return 0;
}
