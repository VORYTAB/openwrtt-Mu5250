// SPDX-License-Identifier: GPL-3.0-or-later
/* Offline on Linux: cc -D_GNU_SOURCE -std=c11 -O2 tests/u60-voiced-16k-test.c -lpthread -ldl -lm -o /tmp/u60-voiced-16k-test && /tmp/u60-voiced-16k-test */
#undef NDEBUG
#include <assert.h>

#define main u60_voiced_main
#include "../src/u60-voiced.c"
#undef main

int main(void) {
    /* 1. Verify 16 kHz wideband internal PCM bus constants */
    assert(PCM_RATE == 16000);
    assert(PCM_FRAME_SAMPLES == 320);
    assert(PCM_FRAME_BYTES == 640);
    assert(RTP_PAYLOAD_20MS == 160);
    assert(WS_INLINE_BYTES >= PCM_FRAME_BYTES);

    /* 2. Verify ITU-T G.722 (64 kbps, 16 kHz SB-ADPCM) QMF delay, SNR & >4 kHz wideband tone preservation */
    G722State enc, dec;
    g722_state_init(&enc);
    g722_state_init(&dec);

    static int16_t in_pcm[16000];
    static int16_t out_pcm[16000];
    uint8_t g722_pkt[160];

    for (int i = 0; i < 16000; i++) {
        double t = (double)i / 16000.0;
        double s = 11000.0 * sin(2.0 * 3.14159265358979323846 * 700.0 * t) +
                    7000.0 * sin(2.0 * 3.14159265358979323846 * 5400.0 * t);
        in_pcm[i] = (int16_t)s;
    }
    for (int f = 0; f < 50; f++) {
        g722_encode_64k(&enc, g722_pkt, in_pcm + f * 320, 320);
        g722_decode_64k(&dec, out_pcm + f * 320, g722_pkt, 160);
    }

    int best_lag = 0;
    double best_snr = -100.0;
    for (int lag = 18; lag <= 28; lag++) {
        double sig = 0.0, err = 0.0;
        for (int i = 1000; i < 15000; i++) {
            double a = in_pcm[i - lag];
            double b = out_pcm[i];
            sig += a * a;
            err += (a - b) * (a - b);
        }
        double snr = 10.0 * log10(sig / err);
        if (snr > best_snr) { best_snr = snr; best_lag = lag; }
    }
    double re = 0.0, im = 0.0;
    for (int i = 2000; i < 10000; i++) {
        double ph = 2.0 * 3.14159265358979323846 * 5400.0 * ((double)i / 16000.0);
        re += out_pcm[i] * cos(ph);
        im += out_pcm[i] * sin(ph);
    }
    double amp_5400 = 2.0 * sqrt(re * re + im * im) / 8000.0;
    assert(best_lag == 22);
    assert(best_snr > 28.0);
    assert(amp_5400 > 6200.0 && amp_5400 < 7800.0);

    /* 3. Verify SIP SDP negotiation prefers G.722 (PT=9) and falls back to G.711 (PT=8/0) */
    g_cfg.rtp_port = 16384;
    struct sockaddr_storage peer;
    memset(&peer, 0, sizeof(peer));
    struct sockaddr_in *p4 = (struct sockaddr_in *)&peer;
    p4->sin_family = AF_INET;
    p4->sin_port = htons(5060);
    inet_pton(AF_INET, "192.168.0.100", &p4->sin_addr);

    const char *sdp_wideband =
        "v=0\r\n"
        "c=IN IP4 192.168.0.100\r\n"
        "m=audio 40000 RTP/AVP 0 8 9 101\r\n"
        "a=rtpmap:0 PCMU/8000\r\n"
        "a=rtpmap:8 PCMA/8000\r\n"
        "a=rtpmap:9 G722/8000\r\n";
    assert(parse_remote_sdp_locked(sdp_wideband, &peer, sizeof(*p4)));
    assert(g_rtp_pt == 9);

    char ans[512];
    build_local_sdp_locked(&peer, sizeof(*p4), ans, sizeof(ans));
    assert(strstr(ans, "RTP/AVP 9 8 0 101\r\n") != NULL);
    assert(strstr(ans, "a=rtpmap:9 G722/8000\r\n") != NULL);

    const char *sdp_g711_only =
        "v=0\r\n"
        "c=IN IP4 192.168.0.100\r\n"
        "m=audio 40002 RTP/AVP 8 0 101\r\n";
    assert(parse_remote_sdp_locked(sdp_g711_only, &peer, sizeof(*p4)));
    assert(g_rtp_pt == 8);

    /* 4. Verify 16 kHz 16-bit mono WAV voicemail header generation */
    FILE *tmp = tmpfile();
    assert(tmp != NULL);
    write_wav_hdr_16k16m(tmp, 32000);
    rewind(tmp);
    uint8_t hdr[44];
    assert(fread(hdr, 1, 44, tmp) == 44);
    fclose(tmp);
    uint32_t wav_sr = (uint32_t)hdr[24] | ((uint32_t)hdr[25] << 8) | ((uint32_t)hdr[26] << 16) | ((uint32_t)hdr[27] << 24);
    uint32_t wav_br = (uint32_t)hdr[28] | ((uint32_t)hdr[29] << 8) | ((uint32_t)hdr[30] << 16) | ((uint32_t)hdr[31] << 24);
    assert(wav_sr == 16000);
    assert(wav_br == 32000);

    /* 5. Verify built-in 16 kHz voicemail greeting synthesis completes at 37600 samples (2.35s) */
    g_vm_greet_fp = NULL;
    g_vm_greet_sample = 0;
    int16_t gbuf[320];
    int frames = 0;
    int non_zero = 0;
    while (vm_fill_greeting_20ms(gbuf)) {
        for (int i = 0; i < 320; i++) {
            if (gbuf[i] != 0) non_zero++;
        }
        frames++;
        assert(frames <= 125);
    }
    assert(frames == 117); /* 117 frames return more=true (37440 samples), 118th frame hits 37760 >= 37600 and returns false */
    assert(non_zero > 10000);

    printf("u60-voiced 16kHz + G.722 unit tests passed (SNR=%.2f dB, 5400Hz=%.1f)\n", best_snr, amp_5400);
    return 0;
}
