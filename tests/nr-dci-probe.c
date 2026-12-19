/* Standalone field diagnostic. Never linked into the normal capture command.
 * Build with the same toolchain as u60-qmi-diag. Run in a private directory.
 * NR DCI records are NOT routed to the production JSONL or used to suppress zlog. */
#ifndef SIG_ENABLE_DIAG_AUX
#define SIG_ENABLE_DIAG_AUX
#endif
#define main collector_main
#include "../src/u60-qmi-diag.c"
#undef main

static struct {
    uint16_t id;
    int config_rc;
    unsigned records, secure, max_record, aux;
} nr[] = {{.id=0xB821}, {.id=0xB80A}, {.id=0xB80B}, {.id=0xB800}, {.id=0xB801}};
#define NR_COUNT (sizeof(nr)/sizeof(nr[0]))
static pthread_mutex_t gate = PTHREAD_MUTEX_INITIALIZER;
static unsigned callbacks, unknown, rejected, lte_control;
static SigRawRing queue;
static bool accepting;

static int nr_index(uint16_t id) {
    for (size_t i = 0; i < NR_COUNT; i++) if (nr[i].id == id) return (int)i;
    return -1;
}

/* Handle plain log items, 0x10, extended 0x98/0x10 and secure 0x9e.
 * Prefer a valid raw item: its length's low byte can also be an opcode. */
static void nr_probe_cb(unsigned char *p, int len) {
    pthread_mutex_lock(&gate);
    if (!accepting || !p || len <= 0) goto out;
    callbacks++;
    size_t left = (size_t)len;
    while (left) {
        if (left < 12) { rejected++; break; }
        size_t size = sig_le16(p);
        int id = nr_index(sig_le16(p + 2));
        if (id < 0 && sig_le16(p + 2) != 0xB0C0) {
            if (left >= 24 && p[0] == 0x9e) {
                size_t n = sig_le16(p + 20);
                int k = nr_index(sig_le16(p + 22));
                if (n < 4 || n + 20 > left) { rejected++; break; }
                if (k >= 0) nr[k].secure++; else unknown++;
                p += n + 20; left -= n + 20;
                continue;
            }
            size_t off = left >= 24 && p[0] == 0x98 ? 8 : 0;
            if (left < off + 16 || p[off] != 0x10) { unknown++; break; }
            p += off; left -= off;
            size = sig_le16(p + 4);
            if (size != sig_le16(p + 2)) { rejected++; break; }
            p += 4; left -= 4;
            id = nr_index(sig_le16(p + 2));
        }
        if (size < 12 || size > left) { rejected++; break; }
        if (id >= 0) {
            nr[id].records++;
            if (size > nr[id].max_record) nr[id].max_record = (unsigned)size;
            sig_ring_push_us(&queue, SIG_SLOT_DCI_RECORD, 0, nr[id].id, 0, 0,
                          sig_mono_us(), 0, p, size);
        } else if (sig_le16(p + 2) == 0xB0C0) lte_control++;
        else unknown++;
        p += size; left -= size;
    }
out:
    pthread_mutex_unlock(&gate);
}

static bool drain(FILE *fp, size_t *bytes) {
    for (unsigned i = 0; i < 64; i++) {
        pthread_mutex_lock(&queue.lock);
        if (!queue.count) { pthread_mutex_unlock(&queue.lock); break; }
        SigRawSlot slot = queue.slots[queue.head];
        queue.slots[queue.head].heap_data = NULL;
        queue.head = (queue.head + 1) % SIG_RAW_RING_CAP; queue.count--;
        pthread_mutex_unlock(&queue.lock);
        const uint8_t *raw = slot.heap_data ? slot.heap_data : slot.data;
        bool ok = slot.len <= SIG_BYTE_LIMIT - *bytes && fwrite(raw, 1, slot.len, fp) == slot.len;
        free(slot.heap_data);
        if (!ok) return false;
        *bytes += slot.len;
    }
    return true;
}

static void count_witness(SigDiagAuxCtx *ctx) {
    pthread_mutex_lock(&ctx->lock);
    while (ctx->count) {
        int k = nr_index(ctx->queued[ctx->head].log_id);
        if (k >= 0) nr[k].aux++;
        ctx->head = (ctx->head + 1) % SIG_DIAG_QUEUE_CAP;
        ctx->count--;
    }
    pthread_mutex_unlock(&ctx->lock);
}

#ifdef NR_PROBE_TEST
int nr_probe_main(int argc, char **argv) {
#else
int main(int argc, char **argv) {
#endif
    bool group = argc == 4 && !strcmp(argv[3], "--group-aux");
    bool witness = group || (argc == 4 && !strcmp(argv[3], "--aux"));
    int seconds = (argc == 3 || witness) ? atoi(argv[1]) : 0;
    if (seconds < 1 || seconds > 300) {
        fprintf(stderr, "Usage: %s seconds new-private-output.bin [--aux|--group-aux]\n", argv[0]); return 2;
    }
    signal(SIGTERM, on_sig); signal(SIGINT, on_sig);
    int lock = open_capture_lock();
    if (lock < 0 || flock(lock, LOCK_EX | LOCK_NB) || !sig_ring_init(&queue, NULL)) return 2;
    int aux_lock = witness ? lock_diag_callback() : -1;
    if (witness && (aux_lock < 0 || diag_peer_active(true))) return 2;
    SigDiagAuxCtx *ctx = &g_sig_diag_aux;
    pthread_t tid;
    bool aux_started = false;
    int fd = open(argv[2], O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    FILE *fp = fd < 0 ? NULL : fdopen(fd, "wb");
    if (!fp) { perror("probe output"); return 2; }
    SigDiagLsmState lsm = { .mu = PTHREAD_MUTEX_INITIALIZER };
    int client = 0;
    uint8_t reg[256] = {0}, sig[128] = {0};
    bool acquired = sig_diag_lsm_acquire(&lsm), registered = false, started = false;
    unsigned configured = 0;
    uint16_t codes[NR_COUNT + 1] = {0};
    size_t bytes = 0;
    bool ok = true;
    if (!acquired || !lsm.pRegDci || !lsm.pListDci || !lsm.pRelDci || !lsm.pRegDciStream || !lsm.pLogStreamCfg) goto done;
    registered = lsm.pRegDci(&client, reg, 0, sig, (void *)dci_noop_cb) == DIAG_DCI_NO_ERROR;
    if (!registered || lsm.pListDci(reg) != DIAG_DCI_NO_ERROR ||
        lsm.pRegDciStream(nr_probe_cb, sig_dci_evt_cb) != DIAG_DCI_NO_ERROR) goto done;
    started = true;
    pthread_mutex_lock(&gate); accepting = true; pthread_mutex_unlock(&gate);
    for (size_t i = 0; i < NR_COUNT; i++) codes[i] = nr[i].id;
    codes[NR_COUNT] = 0xB0C0; /* Optional traffic control, never written to disk. */
    int group_rc = group ? lsm.pLogStreamCfg(client, 1, codes, NR_COUNT + 1) : 0;
    for (size_t i = 0; i < NR_COUNT; i++) {
        nr[i].config_rc = group ? group_rc : lsm.pLogStreamCfg(client, 1, &codes[i], 1);
        if (nr[i].config_rc == DIAG_DCI_NO_ERROR) configured++;
    }
    if (witness) {
        ctx->lsm = &lsm;
        aux_started = pthread_create(&tid, NULL, sig_diag_aux_thread, ctx) == 0;
    }
    uint64_t end = monotonic_ms() + seconds * 1000ULL;
    while (configured && !g_stop && monotonic_ms() < end && ok) {
        ok = drain(fp, &bytes);
        if (aux_started) count_witness(ctx);
        usleep(10000);
    }
done:
    pthread_mutex_lock(&gate); accepting = false; pthread_mutex_unlock(&gate);
    if (aux_started) {
        atomic_store(&ctx->stop, true);
        struct timespec deadline;
        clock_gettime(CLOCK_REALTIME, &deadline); deadline.tv_sec += 2;
        if (pthread_timedjoin_np(tid, NULL, &deadline)) _Exit(3);
        count_witness(ctx);
    }
    if (group && configured && lsm.pLogStreamCfg(client, 0, codes, NR_COUNT + 1) != DIAG_DCI_NO_ERROR) ok = false;
    if (!group) for (size_t i = 0; i < NR_COUNT; i++)
        if (nr[i].config_rc == DIAG_DCI_NO_ERROR && lsm.pLogStreamCfg(client, 0, &codes[i], 1) != DIAG_DCI_NO_ERROR) ok = false;
    if (registered) lsm.pRelDci(&client);
    if (acquired) sig_diag_lsm_release(&lsm);
    while (ok && queue.count) ok = drain(fp, &bytes);
    if (fclose(fp)) ok = false;
    ok = ok && configured == NR_COUNT && !queue.dropped;
    if (witness && (!aux_started || !ctx->mask_acks || ctx->dropped)) ok = false;
    printf("{\"group\":%s,\"lte_b0c0_control\":%u,", group ? "true" : "false", lte_control);
    printf("\"aux_mask_acks\":%u,\"aux_dropped\":%u,", ctx->mask_acks, ctx->dropped);
    printf("\"ok\":%s,\"stream_registered\":%s,\"callbacks\":%u,\"unknown\":%u,\"malformed\":%u,\"dropped\":%u,\"by_log_id\":{",
           ok ? "true" : "false", started ? "true" : "false", callbacks, unknown, rejected, queue.dropped);
    for (size_t i = 0; i < NR_COUNT; i++)
        printf("%s\"%04X\":{\"config_rc\":%d,\"raw_candidates\":%u,\"secure\":%u,\"max_record\":%u,\"aux_observed\":%u}",
               i ? "," : "", nr[i].id, nr[i].config_rc, nr[i].records, nr[i].secure, nr[i].max_record, nr[i].aux);
    puts("}}");
    sig_ring_destroy(&queue);
    if (aux_lock >= 0) close(aux_lock);
    close(lock);
    return ok ? 0 : 1;
}
