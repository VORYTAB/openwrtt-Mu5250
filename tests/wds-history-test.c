/* SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Offline unit test for the bounded WDS indication history in ../src/u60-qmi-wwan.c.
 * It deliberately does not open QRTR, QMI, files, or a modem.  Build on the
 * normal aarch64 OpenWrt toolchain with the same libqmi/libqrtr flags as the
 * production daemon, but do not run it against a device.
 */
#define main u60_qmi_wwan_main
#include "../src/u60-qmi-wwan.c"
#undef main

int main(void)
{
    WdsNote note = {
        .mono_us = 100, .family = 6, .status = "disconnected",
        .reason = 1, .verbose_type = 2, .verbose_code = 219
    };
    GString *json = g_string_new(NULL);
    g_wds_note_history_count = 0;
    memset(g_wds_note_history, 0, sizeof(g_wds_note_history));
    for (guint i = 0; i < WDS_NOTE_HISTORY_MAX + 3; ++i) {
        note.mono_us = 100 + i;
        wds_note_push(note);
    }
    g_assert(g_wds_note_history_count == WDS_NOTE_HISTORY_MAX);
    g_assert(g_wds_note_history[0].mono_us == 103);
    g_assert(g_wds_note_history[WDS_NOTE_HISTORY_MAX - 1].mono_us == 118);
    wds_note_append_json(json, &g_wds_note_history[0]);
    g_assert(strstr(json->str, "\"family\":6") != NULL);
    g_assert(strstr(json->str, "\"status\":\"disconnected\"") != NULL);
    g_assert(strstr(json->str, "\"verbose_code\":219") != NULL);
    g_assert(strlen(json->str) < 256);
    g_string_free(json, TRUE);
    g_print("p3d WDS history test passed\n");
    return 0;
}
