#define SIG_ENABLE_DIAG_AUX
#define main collector_main
#include "../src/u60-qmi-diag.c"
#undef main
#include <assert.h>

int main(int argc, char **argv) {
    assert(argc == 2);
    SigDiagAuxCtx ctx = { .lock = PTHREAD_MUTEX_INITIALIZER };
    SigCapture cap = { .id = "diag-fixture", .max_records = 2, .count = 1, .diag_enabled = true };
    /* Reserve sequence 1 for a preceding zlog record. */
    FILE *out = tmpfile();
    assert(out);
    uint8_t pkt[28] = {0}, frame[80];
    pkt[0] = 0x9e;
    pkt[12] = 42;
    pkt[20] = sizeof(pkt) - 20;
    pkt[22] = 0x0b;
    pkt[23] = 0xb8;
    pkt[24] = 0x7e;
    int n = sig_diag_hdlc_frame(pkt, sizeof(pkt), frame);
    uint8_t bad[80]; memcpy(bad, frame, n); bad[1] ^= 1;
    sig_diag_aux_cb(bad, n, &ctx);
    assert(ctx.count == 0 && ctx.valid_frames == 0);
    int split = 0;
    while (split < n && frame[split] != 0x7d) split++;
    assert(split < n - 2);
    sig_diag_aux_cb(frame, split + 1, &ctx);
    assert(ctx.count == 0);
    sig_diag_aux_cb(frame + split + 1, n - split - 1, &ctx);
    sig_diag_aux_cb(frame, n, &ctx);  /* Duplicate valid frame. */
    assert(ctx.count == 1 && ctx.valid_frames == 2 && ctx.callbacks == 4);
    uint8_t ack[16] = {0x73, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0, 0x0b};
    n = sig_diag_hdlc_frame(ack, sizeof(ack), frame);
    sig_diag_aux_cb(frame, n, &ctx);
    ack[8] = 1;
    n = sig_diag_hdlc_frame(ack, sizeof(ack), frame);
    sig_diag_aux_cb(frame, n, &ctx);
    assert(ctx.count == 1 && ctx.mask_acks == 1 && ctx.mask_rejected == 1);
    assert(sig_diag_aux_drain(&ctx, &cap, out) == SIG_WRITE_RECORD_LIMIT);
    assert(cap.count == 2 && cap.diag_observed == 1 && cap.diag_valid_frames == 4);
    rewind(out);
    char row[1024];
    assert(fgets(row, sizeof(row), out));
    fputs(row, stdout);
    assert(!fgets(row, sizeof(row), out));
    assert(sig_write_status(&cap, argv[1], false, time(NULL), 1, cap.count, 0, 0, 0, 0, "record_limit"));
    fclose(out);
    return 0;
}
