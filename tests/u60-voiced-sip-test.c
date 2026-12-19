// SPDX-License-Identifier: GPL-3.0-or-later
/* cc -D_GNU_SOURCE -std=c11 -O2 tests/u60-voiced-sip-test.c -lpthread -ldl -lm -o /tmp/sip-test && /tmp/sip-test
 * Two local UDP sockets only. No daemon startup, HAL or QMI client. */
#undef NDEBUG
#include <assert.h>
#define main u60_voiced_main
#include "../src/u60-voiced.c"
#undef main

static int phone;
static struct sockaddr_in bridge;
static const char via[] = "SIP/2.0/UDP localhost;branch=z9hG4bK-test";
static const char sdp[] = "v=0\r\nm=audio 19000 RTP/AVP 8\r\n";
static unsigned failures;

#define CHECK(name, expr) do { bool passed = (expr); \
    printf("%s %s\n", passed ? "PASS" : "FAIL", name); failures += !passed; } while (0)

static bool read_phone(char *msg, int wait_ms) {
    struct pollfd p = {phone, POLLIN, 0};
    msg[0] = '\0';
    if (poll(&p, 1, wait_ms) != 1) return false;
    ssize_t n = recv(phone, msg, 2047, MSG_DONTWAIT);
    assert(n > 0);
    msg[n] = '\0';
    return true;
}

static void deliver(const char *line, const char *v, const char *cseq,
                    const char *from, const char *to, const char *body) {
    char msg[2048];
    int n = snprintf(msg, sizeof(msg), "%s\r\nVia: %s\r\nFrom: %s\r\nTo: %s\r\n"
                     "Call-ID: %s\r\nCSeq: %s\r\nContent-Length: %zu\r\n\r\n%s",
                     line, v, from, to, g_sip_callid, cseq, strlen(body), body);
    assert(n > 0 && (size_t)n < sizeof(msg));
    assert(sendto(phone, msg, n, 0, (void *)&bridge, sizeof(bridge)) == n);
    struct pollfd p = {g_sip_fd, POLLIN, 0};
    assert(poll(&p, 1, 500) == 1);
    sip_on_readable();
}

static void via_params(void) {
    char msg[2048], result[320], expected[32];
    strcpy(g_sip_callid, "options@localhost");
    deliver("OPTIONS sip:b@localhost SIP/2.0",
            "SIP/2.0/UDP localhost;rport;branch=z9hG4bK-test",
            "1 OPTIONS", "<sip:a@localhost>;tag=a", "<sip:b@localhost>", "");
    assert(read_phone(msg, 500) && sip_get_hdr(msg, "Via", NULL, result, sizeof(result)));
    const struct sockaddr_in *addr = (const struct sockaddr_in *)&g_sip_reg_addr;
    snprintf(expected, sizeof(expected), ";rport=%u;", ntohs(addr->sin_port));
    CHECK("requested rport echoes UDP source", strstr(result, expected) &&
          strstr(result, "branch=z9hG4bK-test") && strstr(result, ";received=127.0.0.1"));
    sip_response_via(result, sizeof(result), "SIP/2.0/UDP local;branch=z9hG4bK-rport", "::1", 5000);
    CHECK("no unsolicited rport", !strstr(result, ";rport") && strstr(result, ";received=::1"));
    sip_response_via(result, sizeof(result), "SIP/2.0/UDP local;RPORT, SIP/2.0/UDP hop;rport", "::1", 5000);
    CHECK("top Via only", !strcmp(result, "SIP/2.0/UDP local;RPORT=5000;received=::1, SIP/2.0/UDP hop;rport"));
    sip_response_via(result, sizeof(result), "SIP/2.0/UDP local;rport=5000;received=::1", "::1", 5000);
    CHECK("no duplicated parameters", !strcmp(result, "SIP/2.0/UDP local;rport=5000;received=::1"));
}

static void outgoing(void) {
    /* Seed the state after an initial INVITE, without placing a call. */
    g_sip_dlg = SIP_DLG_UAS_RINGING;
    g_sip_dlg_addr = g_sip_reg_addr;
    g_sip_dlg_alen = g_sip_reg_alen;
    strcpy(g_sip_callid, "test@localhost");
    strcpy(g_sip_from_hdr, "<sip:a@localhost>;tag=a");
    strcpy(g_sip_to_hdr, "<sip:b@localhost>;tag=b");
    strcpy(g_sip_via_hdr, via);
    strcpy(g_sip_cseq_hdr, "42 INVITE");
    strcpy(g_sip_remote_uri, "sip:a@localhost");
    assert(parse_remote_sdp_locked(sdp, &g_sip_dlg_addr, g_sip_dlg_alen));
    g_qmi_state = QMI_CALL_STATE_CONVERSATION;
    sip_on_modem_state_change_locked(QMI_CALL_STATE_ALERTING, g_qmi_state);
    char ok[2048], reply[2048];
    assert(read_phone(ok, 500) && strstr(ok, "200 OK"));
    uint8_t data[320];
    memset(data, 0x22, sizeof(data));
    rtp_rx_push(1, 400, 8, data, sizeof(data));
    deliver("INVITE sip:b@localhost SIP/2.0", via, "42 INVITE",
            g_sip_from_hdr, "<sip:b@localhost>", sdp);
    assert(read_phone(reply, 500));
    CHECK("duplicate INVITE preserves buffered audio", rx_rtp.span == 320);
    CHECK("identical 200 replay", !strcmp(ok, reply));
    uint64_t due = g_invite_ok.next;
    sip_retry_ok_locked(due - 1);
    CHECK("no early 200 retransmission", !read_phone(reply, 20));
    sip_retry_ok_locked(due);
    CHECK("lost 200 retried", read_phone(reply, 500) && !strcmp(ok, reply) &&
          g_invite_ok.next == due + 1000);
    deliver("ACK sip:b@localhost SIP/2.0", via, "41 ACK", g_sip_from_hdr, g_sip_to_hdr, "");
    deliver("ACK sip:b@localhost SIP/2.0", via, "42 ACK", g_sip_from_hdr,
            "<sip:b@localhost>;tag=other", "");
    CHECK("mismatched ACK ignored", g_invite_ok.next == due + 1000);
    deliver("ACK sip:b@localhost SIP/2.0", "SIP/2.0/UDP localhost;branch=z9hG4bK-new",
            "42 ACK", g_sip_from_hdr, g_sip_to_hdr, "");
    sip_retry_ok_locked(due + 1000);
    CHECK("dialog ACK stops retransmissions", !g_invite_ok.next && !read_phone(reply, 20));
    deliver("CANCEL sip:b@localhost SIP/2.0", via, "42 CANCEL",
            g_sip_from_hdr, "<sip:b@localhost>", "");
    CHECK("late CANCEL never disconnects", read_phone(reply, 500) &&
          strstr(reply, "200 OK") && g_sip_dlg == SIP_DLG_ACTIVE && g_rtp_peer_alen != 0);
    const char *next = "SIP/2.0/UDP localhost;branch=z9hG4bK-next";
    deliver("INVITE sip:b@localhost SIP/2.0", next, "43 INVITE",
            g_sip_from_hdr, g_sip_to_hdr, "v=0\r\nm=audio 19001 RTP/AVP 0\r\n");
    CHECK("new re-INVITE updates codec", read_phone(reply, 500) &&
          strstr(reply, "200 OK") && g_rtp_pt == 0 && !rx_rtp.known);
    deliver("INVITE sip:b@localhost SIP/2.0", via, "42 INVITE",
            g_sip_from_hdr, g_sip_to_hdr, sdp);
    CHECK("old INVITE cannot roll back codec", read_phone(reply, 500) &&
          strstr(reply, "500 ") && g_rtp_pt == 0);
    sip_retry_ok_locked(g_invite_ok.expires);
    CHECK("retry limit", !g_invite_ok.next && !read_phone(reply, 20));
    if (g_sip_dlg == SIP_DLG_ACTIVE) {
        sip_on_modem_state_change_locked(g_qmi_state, QMI_CALL_STATE_END);
        CHECK("UAS BYE uses local From and remote To", read_phone(reply, 500) &&
              strstr(reply, "From: <sip:b@localhost>;tag=b") &&
              strstr(reply, "To: <sip:a@localhost>;tag=a"));
    }
    g_qmi_state = QMI_CALL_STATE_END;
}

static void ringing_cancel(void) {
    char msg[2048];
    sip_reset_invites();
    g_sip_dlg = SIP_DLG_UAS_RINGING;
    g_qmi_state = QMI_CALL_STATE_ALERTING;
    deliver("CANCEL sip:b@localhost SIP/2.0", via, "44 CANCEL",
            g_sip_from_hdr, "<sip:b@localhost>", "");
    CHECK("wrong CANCEL CSeq", read_phone(msg, 500) && strstr(msg, "481 ") &&
          g_sip_dlg == SIP_DLG_UAS_RINGING);
    deliver("CANCEL sip:b@localhost SIP/2.0", "SIP/2.0/UDP localhost;branch=other",
            "42 CANCEL", g_sip_from_hdr, "<sip:b@localhost>", "");
    CHECK("wrong CANCEL branch", read_phone(msg, 500) && strstr(msg, "481 ") &&
          g_sip_dlg == SIP_DLG_UAS_RINGING);
    deliver("CANCEL sip:b@localhost SIP/2.0", via, "42 CANCEL",
            g_sip_from_hdr, "<sip:b@localhost>", "");
    CHECK("pending CANCEL gets 200 and INVITE gets 487",
          read_phone(msg, 500) && strstr(msg, "200 OK") && read_phone(msg, 500) &&
          strstr(msg, "487 ") && g_sip_dlg == SIP_DLG_NONE);
    g_qmi_state = QMI_CALL_STATE_END;
}

static void incoming(void) {
    char msg[2048], first[2048], reply[2048], orig_via[256], new_via[256], cs[64];
    g_sip_dlg = SIP_DLG_NONE;
    sip_on_modem_state_change_locked(0, QMI_CALL_STATE_INCOMING);
    assert(read_phone(msg, 500) && strstr(msg, "INVITE "));
    assert(sip_get_hdr(msg, "Via", NULL, orig_via, sizeof(orig_via)));
    sip_on_modem_state_change_locked(QMI_CALL_STATE_INCOMING, QMI_CALL_STATE_END);
    assert(read_phone(msg, 500) && strstr(msg, "CANCEL "));
    assert(sip_get_hdr(msg, "Via", NULL, new_via, sizeof(new_via)));
    CHECK("CANCEL retains INVITE branch", !strcmp(orig_via, new_via));
    sip_on_modem_state_change_locked(0, QMI_CALL_STATE_INCOMING);
    assert(read_phone(msg, 500));
    assert(sip_get_hdr(msg, "Via", NULL, orig_via, sizeof(orig_via)));
    assert(sip_get_hdr(msg, "CSeq", NULL, cs, sizeof(cs)));
    const char *to = "<sip:client@localhost>;tag=test";
    deliver("SIP/2.0 200 OK", orig_via, "3 OPTIONS", g_sip_from_hdr, to, "");
    deliver("SIP/2.0 200 OK", via, cs, g_sip_from_hdr, to, sdp);
    CHECK("unrelated 2xx does not answer", !read_phone(reply, 20) &&
          g_sip_dlg == SIP_DLG_UAC_RINGING);
    deliver("SIP/2.0 200 OK", orig_via, cs, g_sip_from_hdr, to, sdp);
    assert(read_phone(first, 500) && !strncmp(first, "ACK ", 4));
    uint8_t data[160] = {0};
    rtp_rx_push(2, 500, 8, data, sizeof(data));
    deliver("SIP/2.0 200 OK", orig_via, cs, g_sip_from_hdr, to, sdp);
    CHECK("lost ACK is resent without touching media",
          read_phone(reply, 100) && !strcmp(first, reply) && rx_rtp.span == 160);
    deliver("SIP/2.0 200 OK", orig_via, "3 OPTIONS", g_sip_from_hdr, to, "");
    CHECK("unrelated response ignored", !read_phone(reply, 20));
    sip_on_modem_state_change_locked(QMI_CALL_STATE_CONVERSATION, QMI_CALL_STATE_END);
    assert(read_phone(msg, 500) && strstr(msg, "BYE "));
    sip_on_modem_state_change_locked(0, QMI_CALL_STATE_INCOMING);
    assert(read_phone(msg, 500));
    assert(sip_get_hdr(msg, "Via", NULL, orig_via, sizeof(orig_via)));
    assert(sip_get_hdr(msg, "CSeq", NULL, cs, sizeof(cs)));
    deliver("SIP/2.0 486 Busy Here", orig_via, cs, g_sip_from_hdr, to, "");
    CHECK("486 ACK retains INVITE branch", read_phone(first, 500) &&
          !strncmp(first, "ACK ", 4) && sip_get_hdr(first, "Via", NULL, new_via, sizeof(new_via)) &&
          !strcmp(orig_via, new_via) && g_sip_dlg == SIP_DLG_NONE);
    deliver("SIP/2.0 486 Busy Here", orig_via, cs, g_sip_from_hdr, to, "");
    CHECK("repeated 486 gets the same ACK", read_phone(reply, 500) && !strcmp(first, reply));
}

int main(void) {
    phone = socket(AF_INET, SOCK_DGRAM, 0);
    g_sip_fd = socket(AF_INET, SOCK_DGRAM, 0);
    assert(phone >= 0 && g_sip_fd >= 0 && !g_qcci.voice_clnt);
    bridge.sin_family = AF_INET;
    bridge.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    assert(bind(phone, (void *)&bridge, sizeof(bridge)) == 0);
    assert(bind(g_sip_fd, (void *)&bridge, sizeof(bridge)) == 0);
    socklen_t n = sizeof(bridge);
    assert(getsockname(g_sip_fd, (void *)&bridge, &n) == 0);
    g_sip_reg_alen = sizeof(g_sip_reg_addr);
    assert(getsockname(phone, (void *)&g_sip_reg_addr, &g_sip_reg_alen) == 0);
    g_cfg.sip_enabled = g_cfg.sip_lan_trust = true;
    g_cfg.sip_port = ntohs(bridge.sin_port);
    g_cfg.rtp_port = 19002;
    strcpy(g_cfg.sip_user, "client");
    g_sip_reg_exp = time(NULL) + 300;
    via_params();
    outgoing();
    ringing_cancel();
    incoming();
    close(phone);
    close(g_sip_fd);
    return failures != 0;
}
