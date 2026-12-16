/* Offline framing tests: no vendor service is opened. */
#define NR_PROBE_TEST 1
#include "nr-dci-probe.c"
#include <assert.h>

int main(void) {
    assert(sig_ring_init(&queue, NULL));
    accepting = true;
    uint8_t records[2 * 16 + 4] = {0};
    records[0] = 16; records[2] = 0x21; records[3] = 0xb8;
    records[16] = 0x10; records[18] = records[20] = 16;
    records[22] = 0x0a; records[23] = 0xb8;
    nr_probe_cb(records, sizeof(records));
    assert(queue.count == 2 && nr[0].records == 1 && nr[1].records == 1);
    uint8_t secure[28] = {0x9e};
    secure[20] = 8; secure[22] = 0x0b; secure[23] = 0xb8;
    nr_probe_cb(secure, sizeof(secure));
    assert(queue.count == 2 && nr[2].secure == 1);
    uint8_t control[16] = {16, 0, 0xc0, 0xb0};
    nr_probe_cb(control, sizeof(control));
    assert(lte_control == 1 && queue.count == 2);
    uint8_t big[2048 + 12] = {0x98};
    big[8] = 0x10; big[11] = big[13] = 8; big[14] = 1; big[15] = 0xb8;
    nr_probe_cb(big, sizeof(big));
    nr_probe_cb(big, sizeof(big)-1);
    assert(queue.count == 3 && nr[4].max_record == 2048 && rejected == 1);
    FILE *out = tmpfile();
    size_t bytes = 0;
    assert(out && drain(out, &bytes) && bytes == 2080 && !queue.count);
    fclose(out);
    sig_ring_destroy(&queue);
    return 0;
}
