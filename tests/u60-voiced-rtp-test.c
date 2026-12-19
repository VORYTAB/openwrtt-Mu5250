// SPDX-License-Identifier: GPL-3.0-or-later
/* cc -std=c11 -D_GNU_SOURCE -O2 tests/u60-voiced-rtp-test.c -lpthread -ldl -lm -o /tmp/voice-rtp && /tmp/voice-rtp */
#undef NDEBUG
#include <assert.h>
#define main u60_voiced_main
#include "../src/u60-voiced.c"
#undef main

static int peer;
static struct sockaddr_in loop;
static uint16_t seq = 65533;

static void packet(int pt, uint32_t ts, uint32_t ssrc, const uint8_t *src, int len, int pad) {
    uint8_t pkt[1500] = {0};
    pkt[0] = pad ? 0xa0 : 0x80;
    pkt[1] = pt;
    uint16_t netseq = htons(seq++);
    memcpy(pkt + 2, &netseq, 2);
    ts = htonl(ts);
    ssrc = htonl(ssrc);
    memcpy(pkt + 4, &ts, 4);
    memcpy(pkt + 8, &ssrc, 4);
    assert(len + pad + 12 <= (int)sizeof(pkt));
    memcpy(pkt + 12, src, len);
    if (pad) pkt[11 + len + pad] = pad;
    int size = 12 + len + pad;
    assert(sendto(peer, pkt, size, 0, (void *)&loop, sizeof(loop)) == size);
    struct pollfd pfd = {g_rtp_fd, POLLIN, 0};
    assert(poll(&pfd, 1, 1000) == 1);
    rtp_on_readable();
}

static void pop3(int16_t *out) {
    for (int i = 0; i < 3; ++i) ul_ring_pop_20ms(out + 320*i);
}

static void check_codec(int pt) {
    int16_t out[960], reference[960] = {0};
    uint8_t b[480];
    for (int i = 0; i < 480; ++i) b[i] = (uint8_t)(i * 31 + 7);
    if (pt == 9) {
        G722State dec;
        g722_state_init(&dec);
        g722_decode_64k(&dec, reference, b, sizeof(b));
    } else {
        int16_t prev = 0;
        for (int i = 0; i < 480; ++i) {
            int16_t cur = pt == 8 ? alaw_to_pcm16(b[i]) : ulaw_to_pcm16(b[i]);
            reference[2*i] = ((int)prev + cur) >> 1;
            reference[2*i + 1] = prev = cur;
        }
    }
    uint32_t t = UINT32_MAX - 87;
    char sdp[128];
    snprintf(sdp, sizeof(sdp), "v=0\r\nm=audio 19000 RTP/AVP %d\r\n", pt);
    assert(parse_remote_sdp_locked(sdp, &g_sip_dlg_addr, sizeof(loop)));
    ul_ring_reset();
    packet(pt, t, 1, b, 480, 0);
    pop3(out);
    int exact = 0;
    for (int i = 0; i < 3; ++i)
        exact += !memcmp(out + 320*i, reference + 320*i, PCM_FRAME_BYTES);
    printf("PT %d: 60 ms intact frames %d/3\n", pt, exact);
    assert(exact == 3);

    assert(parse_remote_sdp_locked(sdp, &g_sip_dlg_addr, sizeof(loop)));
    ul_ring_reset();
    packet(pt, t+160, 1, b+160, 160, 0);
    packet(pt, t,     1, b,      80, 8);
    packet(pt, t+80,  1, b+80,   80, 0);
    packet(pt, t+160, 1, b+160, 160, 0);
    packet(pt, t+320, 1, b+320, 160, 0);
    pop3(out);
    assert(!memcmp(out, reference, sizeof(out)));

    /* A late packet must not turn a two-packet gap into reordered audio. */
    assert(parse_remote_sdp_locked(sdp, &g_sip_dlg_addr, sizeof(loop)));
    ul_ring_reset();
    packet(pt, 0, 1, b, 160, 0);
    packet(pt, 480, 1, b+320, 160, 0);
    ul_ring_pop_20ms(out);
    assert(!memcmp(out, reference, PCM_FRAME_BYTES));
    ul_ring_pop_20ms(out);
    packet(pt, 160, 1, b+160, 160, 0);
    ul_ring_pop_20ms(out + 320);
    for (int i = 0; i < 640; ++i) assert(!out[i]);
    ul_ring_pop_20ms(out);
    assert(memcmp(out, out + 320, PCM_FRAME_BYTES));
}

static double level(double hz, int pt) {
    int16_t pcm[320];
    uint8_t coded[160];
    double energy = 0;
    for (int i = 0; i < 320; ++i)
        pcm[i] = (int16_t)(12000 * sin(2 * M_PI * hz * i / 16000));
    /* Use the real sender including downsampling and companding. */
    g_rtp_peer_addr = g_sip_dlg_addr;
    g_rtp_peer_alen = sizeof(loop);
    g_rtp_pt = pt;
    g_rtp_marker_next = true;
    rtp_send_dl_20ms(pcm);
    struct pollfd pfd = {peer, POLLIN, 0};
    assert(poll(&pfd, 1, 1000) == 1);
    uint8_t packet[172];
    assert(recv(peer, packet, sizeof(packet), MSG_DONTWAIT) == 172);
    memcpy(coded, packet + 12, sizeof(coded));
    for (int i = 16; i < 160; ++i) {
        double x = pt == 8 ? alaw_to_pcm16(coded[i]) : ulaw_to_pcm16(coded[i]);
        energy += x*x;
    }
    return 10 * log10(energy / (144 * 12000.0 * 12000.0 / 2));
}

static int standbys;
static int32_t mock_standby(qahw_stream_handle_t *h) {
    (void)h;
    ++standbys;
    return 0;
}

static void check_capture(void) {
    g_dsp.running = true;
    g_qmi_state = QMI_CALL_STATE_ALERTING;
    g_dsp.stream_standby = mock_standby;
    for (unsigned i = 1; i <= 8; ++i) capture_retry(NULL, i);
    assert(standbys == 1);
    g_qmi_state = QMI_CALL_STATE_CONVERSATION;
    capture_retry(NULL, 9);
    assert(standbys == 1);
    g_dsp.running = false;
    g_dsp.stream_standby = NULL;
}

int main(void) {
    g_rtp_fd = socket(AF_INET, SOCK_DGRAM, 0);
    peer = socket(AF_INET, SOCK_DGRAM, 0);
    assert(g_rtp_fd >= 0 && peer >= 0);
    loop.sin_family = AF_INET;
    loop.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    assert(bind(peer, (void *)&loop, sizeof(loop)) == 0);
    assert(bind(g_rtp_fd, (void *)&loop, sizeof(loop)) == 0);
    socklen_t alen = sizeof(loop);
    assert(getsockname(peer, (void *)&g_sip_dlg_addr, &alen) == 0);
    assert(getsockname(g_rtp_fd, (void *)&loop, &alen) == 0);
    g_sip_dlg = SIP_DLG_ACTIVE;
    for (int pt = 0; pt <= 8; pt += 8) {
        double pass = level(700, pt), alias = level(5400, pt);
        printf("PT %d: 700 Hz %.2f dB, 5400 Hz alias %.2f dB\n", pt, pass, alias);
        assert(fabs(pass) < 1 && alias < -35);
    }
    check_codec(0);
    check_codec(8);
    check_codec(9);
    ul_ring_reset();
    uint8_t data[480];
    memset(data, 0x22, sizeof(data));
    packet(8, 0, 1, data, 160, 0);
    packet(0, 0, 2, data, 480, 0);
    int16_t out[320];
    ul_ring_pop_20ms(out);
    assert(out[319] == ulaw_to_pcm16(0x22));
    /* The remaining frames are discarded on a new SDP. */
    assert(parse_remote_sdp_locked("v=0\r\nm=audio 19000 RTP/AVP 8\r\n",
                                   &g_sip_dlg_addr, sizeof(loop)));
    ul_ring_pop_20ms(out);
    for (int i = 0; i < 320; ++i) assert(!out[i]);
    /* Bound initial delay even if there is only one 20 ms packet. */
    packet(8, 1234, 3, data, 160, 0);
    ul_ring_pop_20ms(out);
    for (int i = 0; i < 320; ++i) assert(!out[i]);
    ul_ring_pop_20ms(out);
    assert(out[319] == alaw_to_pcm16(0x22));
    g_sip_dlg = SIP_DLG_NONE;
    ul_ring_reset();
    packet(0, 0, 3, data, 480, 0);
    ul_ring_pop_20ms(out);
    for (int i = 0; i < 320; ++i) assert(!out[i]);
    check_capture();
    close(g_rtp_fd);
    close(peer);
    puts("RTP loopback passed");
    return 0;
}
