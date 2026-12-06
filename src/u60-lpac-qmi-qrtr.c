// SPDX-License-Identifier: GPL-3.0-or-later
/*
 * u60-lpac-qmi-qrtr.c - Zero-dependency Linux AF_QIPCRTR QMI UIM APDU backend for lpac 2.3.0
 *
 * Speaks QMI_SERVICE_UIM (0x0B) directly to Qualcomm SDX75 MPSS (QRTR node 3) without
 * requiring libqmi-glib / libqrtr-glib / glib2:
 *   - QMI_UIM_SEND_APDU            (0x003B)
 *   - QMI_UIM_LOGICAL_CHANNEL      (0x003F) [Close Logical Channel: TLV 0x01 Slot, TLV 0x11 Channel ID]
 *   - QMI_UIM_OPEN_LOGICAL_CHANNEL (0x0042) [Open Logical Channel:  TLV 0x01 Slot, TLV 0x10 AID]
 */

#define _DEFAULT_SOURCE

#include "driver/apdu/qmi_qrtr.h"

#include <euicc/interface.h>
#include <lpac/utils.h>

#include <endian.h>
#include <errno.h>
#include <poll.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#if defined(__has_include) && __has_include(<linux/qrtr.h>)
#include <linux/qrtr.h>
#else
struct sockaddr_qrtr {
    sa_family_t sq_family;
    uint32_t    sq_node;
    uint32_t    sq_port;
};

#define QRTR_PORT_CTRL       0xfffffffeu
#define QRTR_TYPE_NEW_SERVER 4u
#define QRTR_TYPE_NEW_LOOKUP 10u

struct qrtr_ctrl_pkt {
    uint32_t cmd;
    union {
        struct {
            uint32_t service;
            uint32_t instance;
            uint32_t node;
            uint32_t port;
        } server;
        struct {
            uint32_t node;
            uint32_t port;
        } client;
    };
} __attribute__((packed));
#endif

#ifndef AF_QIPCRTR
#define AF_QIPCRTR 42
#endif

#define QMI_SERVICE_UIM              11u
#define QMI_MODEM_NODE_DEFAULT       3u
#define QMI_UIM_SEND_APDU            0x003Bu
#define QMI_UIM_LOGICAL_CHANNEL      0x003Fu
#define QMI_UIM_OPEN_LOGICAL_CHANNEL 0x0042u

#define ENV_UIM_SLOT "LPAC_APDU_QMI_UIM_SLOT"

struct u60_qrtr_uim {
    int                  fd;
    struct sockaddr_qrtr addr;
    uint16_t             txn;
    uint8_t              slot;
    int                  last_channel;
};

static int64_t mono_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static uint16_t get_le16(const uint8_t *p)
{
    return (uint16_t)p[0] | ((uint16_t)p[1] << 8);
}

static void put_le16(uint8_t *p, uint16_t v)
{
    p[0] = (uint8_t)(v & 0xffu);
    p[1] = (uint8_t)(v >> 8);
}

static ssize_t qrtr_recv_until(int fd, uint8_t *buf, size_t cap, struct sockaddr_qrtr *from, int64_t deadline)
{
    for (;;) {
        int64_t left = deadline - mono_ms();
        if (left <= 0) {
            errno = ETIMEDOUT;
            return -1;
        }
        struct pollfd pfd = { .fd = fd, .events = POLLIN };
        int rc = poll(&pfd, 1, (int)(left > 2000 ? 2000 : left));
        if (rc == 0)
            continue;
        if (rc < 0) {
            if (errno == EINTR)
                continue;
            return -1;
        }
        socklen_t flen = sizeof(*from);
        ssize_t n = recvfrom(fd, buf, cap, 0, (struct sockaddr *)from, &flen);
        if (n < 0) {
            if (errno == EINTR)
                continue;
            return -1;
        }
        return n;
    }
}

/* Send synchronous QMI request over QRTR and return response TLV payload offset (7) + total length */
static ssize_t qmi_uim_call(struct u60_qrtr_uim *q, uint16_t msg_id,
                            const uint8_t *tlvs, size_t tlv_len,
                            uint8_t *rx_buf, size_t rx_cap,
                            int timeout_ms, uint16_t *out_qmi_err)
{
    if (out_qmi_err) *out_qmi_err = 0xffffu;
    if (!q || q->fd < 0 || tlv_len > 2048)
        return -1;

    uint16_t txn = ++q->txn;
    if (txn == 0)
        txn = ++q->txn;

    uint8_t req[2064];
    req[0] = 0x00; /* QMI request flag */
    put_le16(req + 1, txn);
    put_le16(req + 3, msg_id);
    put_le16(req + 5, (uint16_t)tlv_len);
    if (tlv_len > 0)
        memcpy(req + 7, tlvs, tlv_len);

    if (sendto(q->fd, req, 7 + tlv_len, 0, (struct sockaddr *)&q->addr, sizeof(q->addr)) < 0)
        return -1;

    int64_t deadline = mono_ms() + timeout_ms;
    for (;;) {
        struct sockaddr_qrtr from;
        ssize_t n = qrtr_recv_until(q->fd, rx_buf, rx_cap, &from, deadline);
        if (n < 0)
            return -1;
        if (from.sq_node != q->addr.sq_node || from.sq_port != q->addr.sq_port || n < 7)
            continue;
        if (rx_buf[0] != 0x02) /* Only match QMI response (ignore unsolicited indications) */
            continue;
        if (get_le16(rx_buf + 1) != txn || get_le16(rx_buf + 3) != msg_id)
            continue;

        uint16_t plen = get_le16(rx_buf + 5);
        if ((size_t)n < 7u + (size_t)plen)
            return -1;

        /* Parse Operation Result TLV 0x02 */
        size_t pos = 7, end = 7u + (size_t)plen;
        while (pos + 3 <= end) {
            uint8_t  t = rx_buf[pos];
            uint16_t l = get_le16(rx_buf + pos + 1);
            pos += 3;
            if (pos + l > end)
                break;
            if (t == 0x02 && l >= 4) {
                uint16_t res = get_le16(rx_buf + pos);
                uint16_t err = get_le16(rx_buf + pos + 2);
                if (out_qmi_err) *out_qmi_err = (res == 0) ? 0 : err;
                if (res != 0)
                    return -2;
            }
            pos += l;
        }
        return (ssize_t)end;
    }
}

static void raw_close_channel(struct u60_qrtr_uim *q, uint8_t channel)
{
    if (!q || q->fd < 0 || channel == 0)
        return;

    /* QMI_UIM_LOGICAL_CHANNEL (0x003F):
     * TLV 0x01: Slot (uint8)
     * TLV 0x11: Channel ID (uint8) */
    uint8_t tlvs[8] = {
        0x01, 0x01, 0x00, q->slot,
        0x11, 0x01, 0x00, channel
    };
    uint8_t rx[512];
    uint16_t qerr = 0;
    (void)qmi_uim_call(q, QMI_UIM_LOGICAL_CHANNEL, tlvs, sizeof(tlvs), rx, sizeof(rx), 6000, &qerr);
    if (q->last_channel == (int)channel)
        q->last_channel = -1;
}

static int apdu_interface_connect(struct euicc_ctx *ctx)
{
    struct u60_qrtr_uim *q = ctx->apdu.interface->userdata;
    if (!q)
        return -1;
    if (q->fd >= 0) {
        close(q->fd);
        q->fd = -1;
    }

    int fd = socket(AF_QIPCRTR, SOCK_DGRAM, 0);
    if (fd < 0) {
        fprintf(stderr, "qmi_qrtr: socket(AF_QIPCRTR) failed: %s\n", strerror(errno));
        return -1;
    }

    struct sockaddr_qrtr local_sq;
    socklen_t slen = sizeof(local_sq);
    if (getsockname(fd, (struct sockaddr *)&local_sq, &slen) < 0) {
        close(fd);
        return -1;
    }

    struct sockaddr_qrtr ctrl = {
        .sq_family = AF_QIPCRTR,
        .sq_node   = local_sq.sq_node,
        .sq_port   = QRTR_PORT_CTRL
    };
    struct qrtr_ctrl_pkt lookup;
    memset(&lookup, 0, sizeof(lookup));
    lookup.cmd = htole32(QRTR_TYPE_NEW_LOOKUP);
    lookup.server.service = htole32(QMI_SERVICE_UIM);

    if (sendto(fd, &lookup, sizeof(lookup), 0, (struct sockaddr *)&ctrl, sizeof(ctrl)) < 0) {
        close(fd);
        return -1;
    }

    int64_t deadline = mono_ms() + 3000;
    bool found = false;
    struct sockaddr_qrtr best_addr;
    memset(&best_addr, 0, sizeof(best_addr));

    for (;;) {
        struct qrtr_ctrl_pkt msg;
        struct sockaddr_qrtr from;
        ssize_t n = qrtr_recv_until(fd, (uint8_t *)&msg, sizeof(msg), &from, deadline);
        if (n < 0)
            break;
        if (n != (ssize_t)sizeof(msg) || from.sq_port != QRTR_PORT_CTRL)
            continue;
        uint32_t cmd = le32toh(msg.cmd);
        if (cmd == QRTR_TYPE_NEW_SERVER &&
            le32toh(msg.server.service) == QMI_SERVICE_UIM &&
            msg.server.port != 0) {
            uint32_t node = le32toh(msg.server.node);
            uint32_t port = le32toh(msg.server.port);
            if (!found || node == QMI_MODEM_NODE_DEFAULT) {
                best_addr.sq_family = AF_QIPCRTR;
                best_addr.sq_node   = node;
                best_addr.sq_port   = port;
                found = true;
                if (node == QMI_MODEM_NODE_DEFAULT && ((le32toh(msg.server.instance) >> 8) == 0))
                    break;
            }
        } else if (cmd == QRTR_TYPE_NEW_SERVER && msg.server.service == 0 && msg.server.port == 0) {
            /* End-of-lookup sentinel */
            break;
        }
    }

    if (!found) {
        fprintf(stderr, "qmi_qrtr: UIM service not found on QRTR bus\n");
        close(fd);
        return -1;
    }

    q->fd = fd;
    q->addr = best_addr;
    q->last_channel = -1;
    return 0;
}

static void apdu_interface_disconnect(struct euicc_ctx *ctx)
{
    struct u60_qrtr_uim *q = ctx ? ctx->apdu.interface->userdata : NULL;
    if (!q)
        return;
    if (q->last_channel > 0)
        raw_close_channel(q, (uint8_t)q->last_channel);
    if (q->fd >= 0) {
        close(q->fd);
        q->fd = -1;
    }
}

static int apdu_interface_logic_channel_open(struct euicc_ctx *ctx, const uint8_t *aid, uint8_t aid_len)
{
    struct u60_qrtr_uim *q = ctx->apdu.interface->userdata;
    if (!q || q->fd < 0 || aid_len == 0 || aid_len > 32)
        return -1;

    /* QMI_UIM_OPEN_LOGICAL_CHANNEL (0x0042):
     * TLV 0x01: Slot (uint8)
     * TLV 0x10: AID (uint8 len + aid[len]) */
    uint8_t tlvs[48];
    size_t o = 0;
    tlvs[o++] = 0x01; tlvs[o++] = 0x01; tlvs[o++] = 0x00; tlvs[o++] = q->slot;
    tlvs[o++] = 0x10; put_le16(tlvs + o, (uint16_t)(1u + aid_len)); o += 2;
    tlvs[o++] = aid_len;
    memcpy(tlvs + o, aid, aid_len);
    o += aid_len;

    uint8_t rx[1024];
    uint16_t qerr = 0;
    ssize_t end = qmi_uim_call(q, QMI_UIM_OPEN_LOGICAL_CHANNEL, tlvs, o, rx, sizeof(rx), 10000, &qerr);
    if (end < 0) {
        fprintf(stderr, "qmi_qrtr: open_logical_channel failed (qmi_err=0x%04x)\n", qerr);
        return -1;
    }

    size_t pos = 7;
    while (pos + 3 <= (size_t)end) {
        uint8_t  t = rx[pos];
        uint16_t l = get_le16(rx + pos + 1);
        pos += 3;
        if (pos + l > (size_t)end)
            break;
        if (t == 0x10 && l >= 1) {
            uint8_t ch = rx[pos];
            q->last_channel = (int)ch;
            return (int)ch;
        }
        pos += l;
    }
    fprintf(stderr, "qmi_qrtr: open_logical_channel missing channel_id TLV\n");
    return -1;
}

static void apdu_interface_logic_channel_close(struct euicc_ctx *ctx, uint8_t channel)
{
    struct u60_qrtr_uim *q = ctx ? ctx->apdu.interface->userdata : NULL;
    if (!q)
        return;
    raw_close_channel(q, channel);
}

static int apdu_interface_transmit(struct euicc_ctx *ctx, uint8_t **rx_out, uint32_t *rx_len,
                                   const uint8_t *tx, uint32_t tx_len)
{
    struct u60_qrtr_uim *q = ctx->apdu.interface->userdata;
    *rx_out = NULL;
    *rx_len = 0;
    if (!q || q->fd < 0 || q->last_channel <= 0 || tx_len == 0 || tx_len > 1500)
        return -1;

    /* QMI_UIM_SEND_APDU (0x003B):
     * TLV 0x01: Slot (uint8)
     * TLV 0x02: APDU (uint16 len_le + tx[tx_len])
     * TLV 0x10: Channel ID (uint8) */
    uint8_t tlvs[1536];
    size_t o = 0;
    tlvs[o++] = 0x01; tlvs[o++] = 0x01; tlvs[o++] = 0x00; tlvs[o++] = q->slot;
    tlvs[o++] = 0x02; put_le16(tlvs + o, (uint16_t)(2u + tx_len)); o += 2;
    put_le16(tlvs + o, (uint16_t)tx_len); o += 2;
    memcpy(tlvs + o, tx, tx_len); o += tx_len;
    tlvs[o++] = 0x10; tlvs[o++] = 0x01; tlvs[o++] = 0x00; tlvs[o++] = (uint8_t)q->last_channel;

    uint8_t rx[4096];
    uint16_t qerr = 0;
    ssize_t end = qmi_uim_call(q, QMI_UIM_SEND_APDU, tlvs, o, rx, sizeof(rx), 15000, &qerr);
    if (end < 0) {
        fprintf(stderr, "qmi_qrtr: send_apdu failed (qmi_err=0x%04x)\n", qerr);
        return -1;
    }

    size_t pos = 7;
    while (pos + 3 <= (size_t)end) {
        uint8_t  t = rx[pos];
        uint16_t l = get_le16(rx + pos + 1);
        pos += 3;
        if (pos + l > (size_t)end)
            break;
        if (t == 0x10 && l >= 2) {
            uint16_t alen = get_le16(rx + pos);
            if (2u + (size_t)alen > l)
                return -1;
            uint8_t *buf = malloc(alen ? alen : 1u);
            if (!buf)
                return -1;
            if (alen > 0)
                memcpy(buf, rx + pos + 2, alen);
            *rx_out = buf;
            *rx_len = alen;
            return 0;
        }
        pos += l;
    }
    fprintf(stderr, "qmi_qrtr: send_apdu missing response TLV\n");
    return -1;
}

static int libapduinterface_init(struct euicc_apdu_interface *ifstruct)
{
    set_deprecated_env_name(ENV_UIM_SLOT, "UIM_SLOT");
    struct u60_qrtr_uim *q = calloc(1, sizeof(*q));
    if (!q)
        return -1;
    q->fd = -1;
    q->txn = 1;
    q->last_channel = -1;
    int slot = getenv_or_default(ENV_UIM_SLOT, 1);
    if (slot < 1 || slot > 2)
        slot = 1;
    q->slot = (uint8_t)slot;

    memset(ifstruct, 0, sizeof(*ifstruct));
    ifstruct->connect            = apdu_interface_connect;
    ifstruct->disconnect         = apdu_interface_disconnect;
    ifstruct->logic_channel_open = apdu_interface_logic_channel_open;
    ifstruct->logic_channel_close = apdu_interface_logic_channel_close;
    ifstruct->transmit           = apdu_interface_transmit;
    ifstruct->userdata           = q;
    return 0;
}

static int libapduinterface_main(int argc, char **argv)
{
    (void)argc;
    (void)argv;
    return 0;
}

static void libapduinterface_fini(struct euicc_apdu_interface *ifstruct)
{
    if (!ifstruct || !ifstruct->userdata)
        return;
    struct u60_qrtr_uim *q = ifstruct->userdata;
    if (q->last_channel > 0)
        raw_close_channel(q, (uint8_t)q->last_channel);
    if (q->fd >= 0)
        close(q->fd);
    free(q);
    ifstruct->userdata = NULL;
}

const struct euicc_driver driver_apdu_qmi_qrtr = {
    .type = DRIVER_APDU,
    .name = "qmi_qrtr",
    .init = (int (*)(void *))libapduinterface_init,
    .main = libapduinterface_main,
    .fini = (void (*)(void *))libapduinterface_fini,
};
