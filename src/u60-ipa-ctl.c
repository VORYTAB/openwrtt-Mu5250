// SPDX-License-Identifier: GPL-3.0-or-later
/*
 * u60-ipa-ctl: Query and initialize Qualcomm IPA/RMNET WAN endpoints on SDXPINN (ZTE U60 Pro B31)
 *
 * Subcommands:
 *   u60-ipa-ctl query [ifname]          - Read-only query of EPID, IPA pipe pairs, MRU, SG, features
 *   u60-ipa-ctl init  [ifname] [mux_id] [vchan_name]
 *                                       - Cold-boot IPA egress/ingress v2 pipe setup + mux registration
 *                                         matching /etc/data/netmgr_config.xml (<listitem name="sdxpinn">)
 */

#define _GNU_SOURCE
#include <errno.h>
#include <linux/ethtool.h>
#include <linux/sockios.h>
#include <net/if.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <unistd.h>

#define RMNET_IOCTL_EXTENDED                0x000089FD
#define RMNET_IOCTL_EXTENDED_V2             0x000089FE

#define RMNET_IOCTL_GET_SUPPORTED_FEATURES  0x0000
#define RMNET_IOCTL_GET_MRU                 0x0002
#define RMNET_IOCTL_GET_EPID                0x0003
#define RMNET_IOCTL_GET_DRIVER_NAME         0x0004
#define RMNET_IOCTL_ADD_MUX_CHANNEL         0x0005
#define RMNET_IOCTL_GET_EP_PAIR             0x0010
#define RMNET_IOCTL_SET_SLEEP_STATE         0x0014
#define RMNET_IOCTL_GET_SG_SUPPORT          0x0017
#define RMNET_IOCTL_SET_OFFLOAD             0x0018
#define RMNET_IOCTL_GET_EPID_LL             0x0021
#define RMNET_IOCTL_GET_EP_PAIR_LL          0x0022
#define RMNET_IOCTL_GET_EPID_ETH            0x0025
#define RMNET_IOCTL_GET_EP_PAIR_ETH         0x0026

#define RMNET_IOCTL_SET_EGRESS_DATA_FORMAT_V2  0x0000
#define RMNET_IOCTL_SET_INGRESS_DATA_FORMAT_V2 0x0001

#define RMNET_IOCTL_COALESCING_FORMAT_TCP   (1U << 0)
#define RMNET_IOCTL_COALESCING_FORMAT_UDP   (1U << 1)

#define RMNET_EGRESS_DEFAULT                0x0000
#define RMNET_EGRESS_ETH_DATA               0x0003

#define RMNET_INGRESS_COALS                 0x0000
#define RMNET_INGRESS_DEFAULT               0x0001

struct rmnet_egress_param {
    uint32_t egress_ep_type;
    uint32_t pipe_setup_status;
    uint32_t cs_offload_en;
    uint32_t aggr_en;
    uint32_t ulso_en;
    uint32_t ipid_min_max_idx;
    uint32_t int_modt;
    uint32_t int_modc;
};

struct rmnet_ingress_param {
    uint32_t ingress_ep_type;
    uint32_t pipe_setup_status;
    uint32_t cs_offload_en;
    uint32_t buff_size;
    uint32_t agg_byte_limit;
    uint32_t agg_time_limit;
    uint32_t agg_pkt_limit;
    uint32_t int_modt;
    uint32_t int_modc;
    uint32_t padding;
};

struct ingress_format_v2 {
    uint64_t ingress_param_ptr;
    uint32_t ingress_param_size;
    uint32_t number_of_eps;
};

struct egress_format_v2 {
    uint64_t egress_param_ptr;
    uint32_t egress_param_size;
    uint32_t number_of_eps;
};

struct rmnet_ioctl_extended_s_v2 {
    uint64_t ioctl_ptr;
    uint32_t ioctl_data_size;
    uint32_t extended_v2_ioctl_type;
};

struct rmnet_ioctl_extended_s {
    uint32_t extended_ioctl;
    union {
        uint32_t data;
        char if_name[IFNAMSIZ];
        struct {
            uint32_t mux_id;
            char vchannel_name[IFNAMSIZ];
        } rmnet_mux_val;
        struct {
            uint8_t flow_mode;
            uint8_t mux_id;
        } flow_control_prop;
        struct {
            uint32_t consumer_pipe_num;
            uint32_t producer_pipe_num;
        } ipa_ep_pair;
        struct {
            uint32_t __data;
            uint32_t agg_size;
            uint32_t agg_count;
        } ingress_format;
        struct {
            uint32_t flags;
            uint8_t mux_id;
        } offload_params;
        struct {
            char if_name[IFNAMSIZ];
            uint16_t mtu_v4;
            uint16_t mtu_v6;
        } mtu_params;
        struct {
            uint32_t mux_id;
            char vchannel_name[IFNAMSIZ];
            uint8_t mac[6];
        } rmnet_mux_val_v2;
    } u;
};

static int do_ext_ioctl(int fd, const char *ifname, struct rmnet_ioctl_extended_s *ext)
{
    struct ifreq ifr;
    memset(&ifr, 0, sizeof(ifr));
    snprintf(ifr.ifr_name, sizeof(ifr.ifr_name), "%s", ifname);
    ifr.ifr_data = (char *)ext;
    return ioctl(fd, RMNET_IOCTL_EXTENDED, &ifr);
}

static int do_ext_v2_ioctl(int fd, const char *ifname, struct rmnet_ioctl_extended_s_v2 *ext2)
{
    struct ifreq ifr;
    memset(&ifr, 0, sizeof(ifr));
    snprintf(ifr.ifr_name, sizeof(ifr.ifr_name), "%s", ifname);
    ifr.ifr_data = (char *)ext2;
    return ioctl(fd, RMNET_IOCTL_EXTENDED_V2, &ifr);
}

static int cmd_query(int fd, const char *ifname)
{
    struct rmnet_ioctl_extended_s ext;

    memset(&ext, 0, sizeof(ext));
    ext.extended_ioctl = RMNET_IOCTL_GET_DRIVER_NAME;
    if (do_ext_ioctl(fd, ifname, &ext) == 0)
        printf("driver_name=%.*s\n", IFNAMSIZ, ext.u.if_name);

    memset(&ext, 0, sizeof(ext));
    ext.extended_ioctl = RMNET_IOCTL_GET_SUPPORTED_FEATURES;
    if (do_ext_ioctl(fd, ifname, &ext) == 0)
        printf("supported_features=0x%x\n", ext.u.data);

    memset(&ext, 0, sizeof(ext));
    ext.extended_ioctl = RMNET_IOCTL_GET_MRU;
    if (do_ext_ioctl(fd, ifname, &ext) == 0)
        printf("mru=%u\n", ext.u.data);

    memset(&ext, 0, sizeof(ext));
    ext.extended_ioctl = RMNET_IOCTL_GET_SG_SUPPORT;
    if (do_ext_ioctl(fd, ifname, &ext) == 0)
        printf("sg_support=%u\n", ext.u.data);

    memset(&ext, 0, sizeof(ext));
    ext.extended_ioctl = RMNET_IOCTL_GET_EPID;
    if (do_ext_ioctl(fd, ifname, &ext) != 0) {
        perror("RMNET_IOCTL_GET_EPID");
        return 1;
    }
    uint32_t epid = ext.u.data;
    printf("ip_epid=%u\n", epid);

    memset(&ext, 0, sizeof(ext));
    ext.extended_ioctl = RMNET_IOCTL_GET_EP_PAIR;
    if (do_ext_ioctl(fd, ifname, &ext) != 0) {
        perror("RMNET_IOCTL_GET_EP_PAIR");
        return 1;
    }
    printf("ip_consumer_pipe=%u\n", ext.u.ipa_ep_pair.consumer_pipe_num);
    printf("ip_producer_pipe=%u\n", ext.u.ipa_ep_pair.producer_pipe_num);
    printf("dpm_open_port_args=ctrl-ep-type=embedded,ctrl-ep-iface-number=%u,ctrl-port-name=DATA5_CNTL,"
           "hw-data-ep-type=embedded,hw-data-ep-iface-number=%u,hw-data-rx-id=%u,hw-data-tx-id=%u\n",
           epid, epid, ext.u.ipa_ep_pair.consumer_pipe_num, ext.u.ipa_ep_pair.producer_pipe_num);

    memset(&ext, 0, sizeof(ext));
    ext.extended_ioctl = RMNET_IOCTL_GET_EPID_ETH;
    if (do_ext_ioctl(fd, ifname, &ext) == 0) {
        uint32_t epid_eth = ext.u.data;
        memset(&ext, 0, sizeof(ext));
        ext.extended_ioctl = RMNET_IOCTL_GET_EP_PAIR_ETH;
        if (do_ext_ioctl(fd, ifname, &ext) == 0) {
            printf("eth_epid=%u eth_consumer_pipe=%u eth_producer_pipe=%u\n",
                   epid_eth, ext.u.ipa_ep_pair.consumer_pipe_num, ext.u.ipa_ep_pair.producer_pipe_num);
        }
    }

    return 0;
}

static int set_netdev_features(int fd, const char *ifname,
                               const char *const *en_list,
                               const char *const *dis_list)
{
    uint8_t sset_buf[sizeof(struct ethtool_sset_info) + sizeof(uint32_t)];
    struct ethtool_sset_info *sset = (struct ethtool_sset_info *)sset_buf;
    struct ifreq ifr;

    memset(sset_buf, 0, sizeof(sset_buf));
    sset->cmd = ETHTOOL_GSSET_INFO;
    sset->sset_mask = (1ULL << ETH_SS_FEATURES);

    memset(&ifr, 0, sizeof(ifr));
    snprintf(ifr.ifr_name, sizeof(ifr.ifr_name), "%s", ifname);
    ifr.ifr_data = (char *)sset;
    if (ioctl(fd, SIOCETHTOOL, &ifr) != 0 || sset->sset_mask == 0)
        return -1;

    uint32_t n_feat = sset->data[0];
    if (n_feat == 0 || n_feat > 512)
        return -1;

    size_t gstr_sz = sizeof(struct ethtool_gstrings) + (size_t)n_feat * ETH_GSTRING_LEN;
    struct ethtool_gstrings *gstr = calloc(1, gstr_sz);
    if (!gstr)
        return -1;
    gstr->cmd = ETHTOOL_GSTRINGS;
    gstr->string_set = ETH_SS_FEATURES;
    gstr->len = n_feat;
    ifr.ifr_data = (char *)gstr;
    if (ioctl(fd, SIOCETHTOOL, &ifr) != 0) {
        free(gstr);
        return -1;
    }

    uint32_t blocks = (n_feat + 31U) / 32U;
    size_t sfeat_sz = sizeof(struct ethtool_sfeatures) + (size_t)blocks * sizeof(struct ethtool_set_features_block);
    struct ethtool_sfeatures *sfeat = calloc(1, sfeat_sz);
    if (!sfeat) {
        free(gstr);
        return -1;
    }
    sfeat->cmd = ETHTOOL_SFEATURES;
    sfeat->size = blocks;

    uint32_t matched = 0;
    for (uint32_t i = 0; i < n_feat; i++) {
        const char *fname = (const char *)&gstr->data[i * ETH_GSTRING_LEN];
        uint32_t blk = i / 32U;
        uint32_t bit = 1U << (i % 32U);
        if (en_list) {
            for (int k = 0; en_list[k]; k++) {
                if (strncmp(fname, en_list[k], ETH_GSTRING_LEN) == 0) {
                    sfeat->features[blk].valid |= bit;
                    sfeat->features[blk].requested |= bit;
                    matched++;
                    break;
                }
            }
        }
        if (dis_list) {
            for (int k = 0; dis_list[k]; k++) {
                if (strncmp(fname, dis_list[k], ETH_GSTRING_LEN) == 0) {
                    sfeat->features[blk].valid |= bit;
                    sfeat->features[blk].requested &= ~bit;
                    matched++;
                    break;
                }
            }
        }
    }

    int rc = 0;
    if (matched > 0) {
        ifr.ifr_data = (char *)sfeat;
        if (ioctl(fd, SIOCETHTOOL, &ifr) != 0)
            rc = -1;
    }
    free(sfeat);
    free(gstr);
    return rc;
}

static int cmd_offload(int fd)
{
    /*
     * Aligns with Qualcomm SDX75 (<listitem name="sdxpinn">) netmgrd offload pipeline:
     *   - Enable IPAv5.5 MAPv5 hardware RX/TX checksums + scatter-gather so Linux unlocks GSO
     *   - Enable IPAv5.5 hardware RSC/RSB TCP+UDP coalescing (rx-gro-hw) + software GRO
     *   - Enable Linux 5.15 QUIC/HTTP3 UDP GRO forwarding across WAN, Wi-Fi 7, and USB NCM
     *   - Keep hardware TSO/USO disabled on rmnet since sdxpinn uses ulso_en=0 + kernel GSO
     */
    static const char *const rmnet_en[] = {
        "rx-checksum",
        "tx-checksum-ipv4",
        "tx-checksum-ipv6",
        "tx-scatter-gather",
        "tx-generic-segmentation",
        "rx-gro",
        "rx-gro-hw",
        "rx-udp-gro-forwarding",
        NULL
    };
    static const char *const rmnet_dis[] = {
        "tx-tcp-segmentation",
        "tx-tcp-ecn-segmentation",
        "tx-tcp-mangleid-segmentation",
        "tx-tcp6-segmentation",
        "tx-udp-segmentation",
        NULL
    };
    static const char *const lan_en[] = {
        "rx-gro",
        "rx-udp-gro-forwarding",
        NULL
    };
    static const char *const rmnet_devs[] = { "rmnet_ipa0", "rmnet_data0", NULL };
    static const char *const lan_devs[] = {
        "wlan0", "wlan2", "usb0", "usb1", "ncm0", "ecm0", "rndis0", "br-lan", NULL
    };

    for (int i = 0; rmnet_devs[i]; i++) {
        if (if_nametoindex(rmnet_devs[i]) != 0)
            (void)set_netdev_features(fd, rmnet_devs[i], rmnet_en, rmnet_dis);
    }
    for (int i = 0; lan_devs[i]; i++) {
        if (if_nametoindex(lan_devs[i]) != 0)
            (void)set_netdev_features(fd, lan_devs[i], lan_en, NULL);
    }
    return 0;
}

static int cmd_init(int fd, const char *ifname, uint32_t mux_id, const char *vchan)
{
    /* Vote IPA clock active during pipe configuration (matches netmgrd) */
    struct rmnet_ioctl_extended_s ext;
    memset(&ext, 0, sizeof(ext));
    ext.extended_ioctl = RMNET_IOCTL_SET_SLEEP_STATE;
    ext.u.data = 0;
    (void)do_ext_ioctl(fd, ifname, &ext);

    /* Egress v2 configuration matching /etc/data/netmgr_config.xml <listitem name="sdxpinn"> */
    struct rmnet_egress_param eg_params[2];
    memset(eg_params, 0, sizeof(eg_params));
    eg_params[0].egress_ep_type = RMNET_EGRESS_DEFAULT;
    eg_params[0].cs_offload_en = 1;
    eg_params[0].aggr_en = 1;
    eg_params[0].ulso_en = 0;
    eg_params[0].ipid_min_max_idx = 0;
    eg_params[0].int_modt = 16;
    eg_params[0].int_modc = 20;

    eg_params[1].egress_ep_type = RMNET_EGRESS_ETH_DATA;
    eg_params[1].cs_offload_en = 0;
    eg_params[1].aggr_en = 0;
    eg_params[1].ulso_en = 0;
    eg_params[1].ipid_min_max_idx = 0;
    eg_params[1].int_modt = 16;
    eg_params[1].int_modc = 20;

    struct egress_format_v2 eg_v2 = {
        .egress_param_ptr = (uint64_t)(uintptr_t)eg_params,
        .egress_param_size = sizeof(struct rmnet_egress_param),
        .number_of_eps = 2,
    };
    struct rmnet_ioctl_extended_s_v2 ext2 = {
        .ioctl_ptr = (uint64_t)(uintptr_t)&eg_v2,
        .ioctl_data_size = sizeof(eg_v2),
        .extended_v2_ioctl_type = RMNET_IOCTL_SET_EGRESS_DATA_FORMAT_V2,
    };
    if (do_ext_v2_ioctl(fd, ifname, &ext2) != 0 && errno != EPERM) {
        perror("RMNET_IOCTL_SET_EGRESS_DATA_FORMAT_V2");
        return 1;
    }

    /* Ingress v2 configuration matching /etc/data/netmgr_config.xml <listitem name="sdxpinn"> */
    struct rmnet_ingress_param in_params[2];
    memset(in_params, 0, sizeof(in_params));
    in_params[0].ingress_ep_type = RMNET_INGRESS_COALS;
    in_params[0].cs_offload_en = 1;
    in_params[0].buff_size = 8192;
    in_params[0].agg_byte_limit = 32000;
    in_params[0].agg_time_limit = 500;
    in_params[0].agg_pkt_limit = 30;
    in_params[0].int_modt = 16;
    in_params[0].int_modc = 20;

    in_params[1].ingress_ep_type = RMNET_INGRESS_DEFAULT;
    in_params[1].cs_offload_en = 1;
    in_params[1].buff_size = 4096;
    in_params[1].agg_byte_limit = 32000;
    in_params[1].agg_time_limit = 500;
    in_params[1].agg_pkt_limit = 30;
    in_params[1].int_modt = 16;
    in_params[1].int_modc = 20;

    struct ingress_format_v2 in_v2 = {
        .ingress_param_ptr = (uint64_t)(uintptr_t)in_params,
        .ingress_param_size = sizeof(struct rmnet_ingress_param),
        .number_of_eps = 2,
    };
    memset(&ext2, 0, sizeof(ext2));
    ext2.ioctl_ptr = (uint64_t)(uintptr_t)&in_v2;
    ext2.ioctl_data_size = sizeof(in_v2);
    ext2.extended_v2_ioctl_type = RMNET_IOCTL_SET_INGRESS_DATA_FORMAT_V2;
    if (do_ext_v2_ioctl(fd, ifname, &ext2) != 0 && errno != EPERM) {
        perror("RMNET_IOCTL_SET_INGRESS_DATA_FORMAT_V2");
        return 1;
    }

    /* Register mux channel in IPA WAN driver */
    memset(&ext, 0, sizeof(ext));
    ext.extended_ioctl = RMNET_IOCTL_ADD_MUX_CHANNEL;
    ext.u.rmnet_mux_val.mux_id = mux_id;
    snprintf(ext.u.rmnet_mux_val.vchannel_name, IFNAMSIZ, "%s", vchan);
    if (do_ext_ioctl(fd, ifname, &ext) != 0) {
        perror("RMNET_IOCTL_ADD_MUX_CHANNEL");
        return 1;
    }

    /* Enable RSC/RSB TCP+UDP coalescing matching sdxpinn rsc=1, rsb=1 */
    memset(&ext, 0, sizeof(ext));
    ext.extended_ioctl = RMNET_IOCTL_SET_OFFLOAD;
    ext.u.offload_params.mux_id = (uint8_t)mux_id;
    ext.u.offload_params.flags = RMNET_IOCTL_COALESCING_FORMAT_TCP | RMNET_IOCTL_COALESCING_FORMAT_UDP;
    (void)do_ext_ioctl(fd, ifname, &ext);

    /* Unvote temporary clock lock */
    memset(&ext, 0, sizeof(ext));
    ext.extended_ioctl = RMNET_IOCTL_SET_SLEEP_STATE;
    ext.u.data = 1;
    (void)do_ext_ioctl(fd, ifname, &ext);

    (void)cmd_offload(fd);

    printf("ipa_init_ok ifname=%s mux_id=%u vchan=%s\n", ifname, mux_id, vchan);
    return cmd_query(fd, ifname);
}

int main(int argc, char **argv)
{
    if (argc < 2) {
        fprintf(stderr, "Usage:\n  %s query [ifname]\n  %s init [ifname] [mux_id] [vchan_name]\n  %s offload\n",
                argv[0], argv[0], argv[0]);
        return 2;
    }

    const char *sub = argv[1];
    const char *ifname = (argc >= 3) ? argv[2] : "rmnet_ipa0";

    int fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (fd < 0) {
        perror("socket");
        return 1;
    }

    int rc;
    if (strcmp(sub, "query") == 0) {
        rc = cmd_query(fd, ifname);
    } else if (strcmp(sub, "init") == 0) {
        uint32_t mux_id = (argc >= 4) ? (uint32_t)strtoul(argv[3], NULL, 0) : 1;
        const char *vchan = (argc >= 5) ? argv[4] : "rmnet_data0";
        rc = cmd_init(fd, ifname, mux_id, vchan);
    } else if (strcmp(sub, "offload") == 0) {
        rc = cmd_offload(fd);
    } else {
        fprintf(stderr, "Unknown subcommand: %s\n", sub);
        rc = 2;
    }

    close(fd);
    return rc;
}
