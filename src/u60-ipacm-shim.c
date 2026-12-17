// SPDX-License-Identifier: GPL-3.0-or-later
/*
 * libu60_ipacm_shim.so: Lightweight LD_PRELOAD compatibility shim for Qualcomm SDX75 /usr/bin/ipacm
 *
 * Responsibilities:
 *   1. ULA / Fake-IPv6 Scrubbing:
 *      Qualcomm's IPACM_Iface::is_global_ipv6_addr() in /usr/bin/ipacm only rejects link-local
 *      fe80::/10 ((addr[0] ^ 0xfe800000) <= 0x003fffff) and treats RFC 4193 ULA (fc00::/7, e.g.
 *      OpenWrt's fd60:b31:5250::1/64 on br-lan) as a global WAN prefix. Because IPACM_Bridge only
 *      tracks a single global IPv6 prefix ("Only one global addr is handled"), an early ULA address
 *      on br-lan prevents ipacm from learning the real 3GPP 2000::/3 /64 prefix when 5G dials up.
 *      Rewriting fc00::/7 ULA and 2001:2::/48 Fake-IPv6 addresses in NETLINK_ROUTE RTM_NEWADDR /
 *      RTM_DELADDR messages to fe80:: in-place preserves exact nlmsghdr / rtattr byte lengths.
 *   2. Kernel IPA NAT / IPv6CT Lifecycle Cleanup & WDI3 WLAN Client Replay:
 *      In SDX75 ipam.ko, closing /dev/ipa and /dev/ipaNatTable on ipacm exit never frees SRAM/DDR
 *      ipaNatTable or ipaIpv6CTTable, causing subsequent ipacm starts/respawns to fail in
 *      ipa_nat_add_ipv4_tbl() ("Memory already allocated") and punt 100% of IPv4 uplink packets to
 *      the rmnet_data0 software stack while stateless IPv6 uplink continues offloading. In addition,
 *      stock ipacm never issues IPA_IOC_QUERY_WLAN_CLIENT (ipa3_resend_wlan_msg) on startup, so an
 *      already-up hostapd AP (wlan2/wlan0) misses AddNatIfaces() and existing Wi-Fi stations miss
 *      WLAN_CLIENT_CONNECT_EX. The constructor cleans stale kernel NAT/IPv6CT tables before main(),
 *      and the two-stage hot-start bootstrap replays links/addrs/routes + IPA_IOC_QUERY_WLAN_CLIENT
 *      first, then delivers fresh RTM_NEWNEIGH after 450 ms once IPACM_Wlan has registered wlan* in
 *      NatIfaces and TriggerWANUp has allocated ipaNatTable.
 *   3. Hot-Start NETLINK_ROUTE State Bootstrap:
 *      Stock ipacm opens its NETLINK_ROUTE multicast listener without issuing initial RTM_GETLINK /
 *      RTM_GETADDR / RTM_GETROUTE / RTM_GETNEIGH dumps. Hooking bind() + select() + recvmsg() replays
 *      live kernel links (ifi_change = ~0U), addresses, main-table routes, and neighbors without
 *      bouncing any interface or dropping active sessions.
 *   4. Process Hygiene:
 *      Clears LD_PRELOAD in the constructor so child /bin/sh helpers never inherit LD_PRELOAD, sets
 *      PR_SET_NAME to "ipacm", and records the PID in /var/run/data/ipa/u60-ipacm.pid.
 */

#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/netlink.h>
#include <linux/rtnetlink.h>
#include <net/if.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/prctl.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

/* Qualcomm SDX75 /dev/ipa UAPI (verified against uapi/linux/msm_ipa.h) */
#define U60_IPA_IOC_MAGIC                   0xCF
#define U60_IPA_IOCTL_DEL_NAT_TABLE         54
#define U60_IPA_IOCTL_DEL_IPV6CT_TABLE      55
#define U60_IPA_IOCTL_CLEANUP               56
#define U60_IPA_IOCTL_QUERY_WLAN_CLIENT     57

#define U60_IPA_NAT_MEM_IN_DDR              0
#define U60_IPA_NAT_MEM_IN_SRAM             1

struct u60_ipa_ioc_nat_ipv6ct_table_del {
    uint8_t table_index;
    uint8_t mem_type;
};

#define U60_IPA_IOC_DEL_NAT_TABLE \
    _IOWR(U60_IPA_IOC_MAGIC, U60_IPA_IOCTL_DEL_NAT_TABLE, \
          struct u60_ipa_ioc_nat_ipv6ct_table_del *)
#define U60_IPA_IOC_DEL_IPV6CT_TABLE \
    _IOWR(U60_IPA_IOC_MAGIC, U60_IPA_IOCTL_DEL_IPV6CT_TABLE, \
          struct u60_ipa_ioc_nat_ipv6ct_table_del *)
#define U60_IPA_IOC_CLEANUP \
    _IO(U60_IPA_IOC_MAGIC, U60_IPA_IOCTL_CLEANUP)
#define U60_IPA_IOC_QUERY_WLAN_CLIENT \
    _IO(U60_IPA_IOC_MAGIC, U60_IPA_IOCTL_QUERY_WLAN_CLIENT)

typedef ssize_t (*recvmsg_fn_t)(int, struct msghdr *, int);
typedef int (*bind_fn_t)(int, const struct sockaddr *, socklen_t);
typedef int (*select_fn_t)(int, fd_set *, fd_set *, fd_set *, struct timeval *);
typedef int (*close_fn_t)(int);

static recvmsg_fn_t g_real_recvmsg;
static bind_fn_t    g_real_bind;
static select_fn_t  g_real_select;
static close_fn_t   g_real_close;

struct boot_nl_item {
    uint8_t *data;
    size_t   len;
    int      tier;
};

static pthread_mutex_t      g_boot_mtx = PTHREAD_MUTEX_INITIALIZER;
static volatile int         g_boot_fd = -1;
static int                  g_boot_armed_once = 0;
static struct boot_nl_item *g_boot_items = NULL;
static size_t               g_boot_count = 0;
static size_t               g_boot_cap = 0;
static size_t               g_boot_idx = 0;
static int                  g_boot_neigh_pending = 0;
static uint64_t             g_boot_neigh_ready_ms = 0;

static uint64_t mono_time_ms(void)
{
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0)
        return 0;
    return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)(ts.tv_nsec / 1000000L);
}

static uint64_t resolve_neigh_delay_ms(void)
{
    const char *ev = getenv("U60_IPACM_SHIM_NEIGH_DELAY_MS");
    if (ev && *ev) {
        char *endp = NULL;
        unsigned long v = strtoul(ev, &endp, 10);
        if (endp != ev && v <= 5000UL)
            return (uint64_t)v;
    }
    return 450ULL;
}

static const char *resolve_ipa_dev(void)
{
    const char *ev = getenv("U60_IPACM_SHIM_IPA_DEV");
    return (ev && *ev) ? ev : "/dev/ipa";
}

static void close_fd_quiet(int fd)
{
    if (fd < 0)
        return;
    if (g_real_close)
        g_real_close(fd);
    else
        close(fd);
}

void u60_ipacm_cleanup_stale_tables(void)
{
    const char *no_clean = getenv("U60_IPACM_SHIM_NO_CLEANUP");
    if (no_clean && strcmp(no_clean, "1") == 0)
        return;

    int ifd = open(resolve_ipa_dev(), O_RDWR | O_CLOEXEC);
    if (ifd < 0)
        return;

    (void)ioctl(ifd, U60_IPA_IOC_CLEANUP);
    static const uint8_t mem_types[2] = {
        U60_IPA_NAT_MEM_IN_SRAM,
        U60_IPA_NAT_MEM_IN_DDR,
    };
    for (size_t i = 0; i < 2; i++) {
        struct u60_ipa_ioc_nat_ipv6ct_table_del del;
        memset(&del, 0, sizeof(del));
        del.table_index = 0;
        del.mem_type = mem_types[i];
        (void)ioctl(ifd, U60_IPA_IOC_DEL_NAT_TABLE, &del);

        memset(&del, 0, sizeof(del));
        del.table_index = 0;
        del.mem_type = mem_types[i];
        (void)ioctl(ifd, U60_IPA_IOC_DEL_IPV6CT_TABLE, &del);
    }

    close_fd_quiet(ifd);
}

void u60_ipacm_query_wlan_clients(void)
{
    int ifd = open(resolve_ipa_dev(), O_RDWR | O_CLOEXEC);
    if (ifd < 0)
        return;
    (void)ioctl(ifd, U60_IPA_IOC_QUERY_WLAN_CLIENT);
    close_fd_quiet(ifd);
}

static void write_pid_marker(void)
{
    int fd = open("/var/run/data/ipa/u60-ipacm.pid", O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    if (fd >= 0) {
        char buf[32];
        int n = snprintf(buf, sizeof(buf), "%d\n", (int)getpid());
        if (n > 0) {
            ssize_t wr = write(fd, buf, (size_t)n);
            (void)wr;
        }
        close_fd_quiet(fd);
    }
}

__attribute__((constructor))
static void u60_ipacm_shim_init(void)
{
    unsetenv("LD_PRELOAD");
    g_real_recvmsg = (recvmsg_fn_t)dlsym(RTLD_NEXT, "recvmsg");
    g_real_bind    = (bind_fn_t)dlsym(RTLD_NEXT, "bind");
    g_real_select  = (select_fn_t)dlsym(RTLD_NEXT, "select");
    g_real_close   = (close_fn_t)dlsym(RTLD_NEXT, "close");
    (void)prctl(PR_SET_NAME, (unsigned long)"ipacm", 0UL, 0UL, 0UL);
    u60_ipacm_cleanup_stale_tables();
    write_pid_marker();
}

static int is_netlink_route_socket(int fd)
{
    struct sockaddr_nl sa;
    socklen_t salen = sizeof(sa);
    memset(&sa, 0, sizeof(sa));
    if (getsockname(fd, (struct sockaddr *)&sa, &salen) != 0)
        return 0;
    if (sa.nl_family != AF_NETLINK)
        return 0;

    int proto = -1;
    socklen_t plen = sizeof(proto);
    if (getsockopt(fd, SOL_SOCKET, SO_PROTOCOL, &proto, &plen) == 0)
        return (proto == NETLINK_ROUTE);

    return 1;
}

void u60_ipacm_scrub_rtnl_ula(void *buf, size_t len)
{
    if (!buf || len < sizeof(struct nlmsghdr))
        return;

    unsigned int rem = (unsigned int)len;
    struct nlmsghdr *nlh = (struct nlmsghdr *)buf;

    for (; NLMSG_OK(nlh, rem); nlh = NLMSG_NEXT(nlh, rem)) {
        if (nlh->nlmsg_type == NLMSG_DONE || nlh->nlmsg_type == NLMSG_ERROR)
            break;
        if (nlh->nlmsg_type != RTM_NEWADDR && nlh->nlmsg_type != RTM_DELADDR)
            continue;
        if (nlh->nlmsg_len < NLMSG_LENGTH(sizeof(struct ifaddrmsg)))
            continue;

        struct ifaddrmsg *ifa = (struct ifaddrmsg *)NLMSG_DATA(nlh);
        if (ifa->ifa_family != AF_INET6)
            continue;

        int attr_len = (int)nlh->nlmsg_len - (int)NLMSG_LENGTH(sizeof(*ifa));
        struct rtattr *rta = IFA_RTA(ifa);
        for (; attr_len > 0 && RTA_OK(rta, attr_len); rta = RTA_NEXT(rta, attr_len)) {
            if ((rta->rta_type == IFA_ADDRESS || rta->rta_type == IFA_LOCAL) &&
                RTA_PAYLOAD(rta) == 16) {
                uint8_t *ip6 = (uint8_t *)RTA_DATA(rta);
                /* Mask RFC 4193 ULA (fc00::/7) and documentation/benchmark Fake-IPv6 (2001:2::/48)
                 * as fe80:: link-local so IPACM_Bridge only binds to real global WAN prefixes. */
                if ((ip6[0] & 0xfeU) == 0xfcU ||
                    (ip6[0] == 0x20U && ip6[1] == 0x01U && ip6[2] == 0x00U && ip6[3] == 0x02U &&
                     ip6[4] == 0x00U && ip6[5] == 0x00U)) {
                    ip6[0] = 0xfeU;
                    ip6[1] = 0x80U;
                }
            }
        }
    }
}

static void boot_clear_items_locked(void)
{
    if (g_boot_items) {
        for (size_t i = 0; i < g_boot_count; i++)
            free(g_boot_items[i].data);
        free(g_boot_items);
    }
    g_boot_items = NULL;
    g_boot_count = 0;
    g_boot_cap = 0;
    g_boot_idx = 0;
}

static void boot_free_locked(void)
{
    boot_clear_items_locked();
    g_boot_neigh_pending = 0;
    g_boot_neigh_ready_ms = 0;
    g_boot_fd = -1;
}

static void boot_push_locked(const struct nlmsghdr *nlh, int tier)
{
    if (!nlh || nlh->nlmsg_len < sizeof(struct nlmsghdr) || g_boot_count >= 512)
        return;

    if (g_boot_count == g_boot_cap) {
        size_t ncap = (g_boot_cap == 0) ? 64 : (g_boot_cap * 2);
        struct boot_nl_item *nitems = (struct boot_nl_item *)realloc(
            g_boot_items, ncap * sizeof(*nitems));
        if (!nitems)
            return;
        g_boot_items = nitems;
        g_boot_cap = ncap;
    }

    uint8_t *copy = (uint8_t *)malloc(nlh->nlmsg_len);
    if (!copy)
        return;
    memcpy(copy, nlh, nlh->nlmsg_len);

    struct nlmsghdr *cnlh = (struct nlmsghdr *)copy;
    cnlh->nlmsg_flags = 0;
    cnlh->nlmsg_seq = 0;
    cnlh->nlmsg_pid = 0;

    if (cnlh->nlmsg_type == RTM_NEWADDR)
        u60_ipacm_scrub_rtnl_ula(copy, cnlh->nlmsg_len);

    g_boot_items[g_boot_count].data = copy;
    g_boot_items[g_boot_count].len = cnlh->nlmsg_len;
    g_boot_items[g_boot_count].tier = tier;
    g_boot_count++;
}

static int classify_link_tier(const struct nlmsghdr *nlh)
{
    if (nlh->nlmsg_len < NLMSG_LENGTH(sizeof(struct ifinfomsg)))
        return -1;
    const struct ifinfomsg *ifi = (const struct ifinfomsg *)NLMSG_DATA(nlh);
    if ((ifi->ifi_flags & IFF_LOOPBACK) || !(ifi->ifi_flags & IFF_UP))
        return -1;

    char ifname[IFNAMSIZ];
    memset(ifname, 0, sizeof(ifname));
    int attr_len = (int)nlh->nlmsg_len - (int)NLMSG_LENGTH(sizeof(*ifi));
    const struct rtattr *rta = IFLA_RTA(ifi);
    for (; attr_len > 0 && RTA_OK(rta, attr_len); rta = RTA_NEXT(rta, attr_len)) {
        if (rta->rta_type == IFLA_IFNAME) {
            size_t pl = RTA_PAYLOAD(rta);
            if (pl >= sizeof(ifname))
                pl = sizeof(ifname) - 1;
            memcpy(ifname, RTA_DATA(rta), pl);
            ifname[pl] = '\0';
            break;
        }
    }

    if (strcmp(ifname, "br-lan") == 0)
        return 0;
    if (strncmp(ifname, "rmnet_data", 10) == 0 || strncmp(ifname, "rmnet_eth", 9) == 0)
        return 1;
    if (strncmp(ifname, "wlan", 4) == 0 || strncmp(ifname, "usb", 3) == 0)
        return 2;
    return 3;
}

static int cmp_boot_items(const void *a, const void *b)
{
    const struct boot_nl_item *ia = (const struct boot_nl_item *)a;
    const struct boot_nl_item *ib = (const struct boot_nl_item *)b;
    if (ia->tier != ib->tier)
        return (ia->tier < ib->tier) ? -1 : 1;
    return 0;
}

static void boot_dump_query_locked(int qfd, uint16_t nlmsg_type, uint8_t family, uint32_t seq, int base_tier)
{
    struct {
        struct nlmsghdr nlh;
        struct rtgenmsg rtg;
    } req;
    memset(&req, 0, sizeof(req));
    req.nlh.nlmsg_len = NLMSG_LENGTH(sizeof(struct rtgenmsg));
    req.nlh.nlmsg_type = nlmsg_type;
    req.nlh.nlmsg_flags = NLM_F_REQUEST | NLM_F_DUMP;
    req.nlh.nlmsg_seq = seq;
    req.rtg.rtgen_family = family;

    struct sockaddr_nl kaddr;
    memset(&kaddr, 0, sizeof(kaddr));
    kaddr.nl_family = AF_NETLINK;

    if (sendto(qfd, &req, req.nlh.nlmsg_len, 0, (struct sockaddr *)&kaddr, sizeof(kaddr)) < 0)
        return;

    uint8_t *rbuf = (uint8_t *)malloc(65536);
    if (!rbuf)
        return;

    for (;;) {
        struct iovec iov = { .iov_base = rbuf, .iov_len = 65536 };
        struct sockaddr_nl peer;
        struct msghdr msg;
        memset(&msg, 0, sizeof(msg));
        msg.msg_name = &peer;
        msg.msg_namelen = sizeof(peer);
        msg.msg_iov = &iov;
        msg.msg_iovlen = 1;

        ssize_t n = g_real_recvmsg(qfd, &msg, 0);
        if (n <= 0)
            break;

        unsigned int rem = (unsigned int)n;
        struct nlmsghdr *nlh = (struct nlmsghdr *)rbuf;
        int done = 0;
        for (; NLMSG_OK(nlh, rem); nlh = NLMSG_NEXT(nlh, rem)) {
            if (nlh->nlmsg_type == NLMSG_DONE || nlh->nlmsg_type == NLMSG_ERROR) {
                done = 1;
                break;
            }
            if (nlmsg_type == RTM_GETLINK && nlh->nlmsg_type == RTM_NEWLINK) {
                int ltier = classify_link_tier(nlh);
                if (ltier < 0)
                    continue;
                struct ifinfomsg *ifi = (struct ifinfomsg *)NLMSG_DATA(nlh);
                ifi->ifi_change = 0xFFFFFFFFU;
                boot_push_locked(nlh, ltier);
            } else if (nlmsg_type == RTM_GETADDR && nlh->nlmsg_type == RTM_NEWADDR) {
                if (nlh->nlmsg_len < NLMSG_LENGTH(sizeof(struct ifaddrmsg)))
                    continue;
                const struct ifaddrmsg *ifa = (const struct ifaddrmsg *)NLMSG_DATA(nlh);
                if (ifa->ifa_scope == RT_SCOPE_HOST)
                    continue;
                boot_push_locked(nlh, base_tier);
            } else if (nlmsg_type == RTM_GETROUTE && nlh->nlmsg_type == RTM_NEWROUTE) {
                if (nlh->nlmsg_len < NLMSG_LENGTH(sizeof(struct rtmsg)))
                    continue;
                const struct rtmsg *rtm = (const struct rtmsg *)NLMSG_DATA(nlh);
                if (rtm->rtm_table != RT_TABLE_MAIN || rtm->rtm_type != RTN_UNICAST)
                    continue;
                boot_push_locked(nlh, base_tier);
            } else if (nlmsg_type == RTM_GETNEIGH && nlh->nlmsg_type == RTM_NEWNEIGH) {
                if (nlh->nlmsg_len < NLMSG_LENGTH(sizeof(struct ndmsg)))
                    continue;
                const struct ndmsg *ndm = (const struct ndmsg *)NLMSG_DATA(nlh);
                if (!(ndm->ndm_state & (NUD_REACHABLE | NUD_STALE | NUD_DELAY | NUD_PROBE | NUD_PERMANENT)))
                    continue;
                boot_push_locked(nlh, base_tier);
            }
        }
        if (done)
            break;
    }

    free(rbuf);
}

static void boot_snapshot_neigh_locked(void)
{
    boot_clear_items_locked();
    g_boot_neigh_pending = 0;
    u60_ipacm_query_wlan_clients();

    int qfd = socket(AF_NETLINK, SOCK_RAW | SOCK_CLOEXEC, NETLINK_ROUTE);
    if (qfd >= 0) {
        struct sockaddr_nl laddr;
        memset(&laddr, 0, sizeof(laddr));
        laddr.nl_family = AF_NETLINK;
        if (g_real_bind(qfd, (struct sockaddr *)&laddr, sizeof(laddr)) == 0) {
            boot_dump_query_locked(qfd, RTM_GETNEIGH, AF_INET,  101, 30);
            boot_dump_query_locked(qfd, RTM_GETNEIGH, AF_INET6, 102, 31);
        }
        close_fd_quiet(qfd);
    }

    if (g_boot_count > 0) {
        g_boot_idx = 0;
    } else {
        boot_free_locked();
    }
}

static void boot_snapshot_rtnl_locked(int target_fd)
{
    const char *dis = getenv("U60_IPACM_SHIM_NO_BOOTSTRAP");
    if (dis && strcmp(dis, "1") == 0)
        return;

    int qfd = socket(AF_NETLINK, SOCK_RAW | SOCK_CLOEXEC, NETLINK_ROUTE);
    if (qfd < 0)
        return;

    struct sockaddr_nl laddr;
    memset(&laddr, 0, sizeof(laddr));
    laddr.nl_family = AF_NETLINK;
    if (g_real_bind(qfd, (struct sockaddr *)&laddr, sizeof(laddr)) == 0) {
        uint32_t seq = 1;
        boot_dump_query_locked(qfd, RTM_GETLINK,  AF_UNSPEC, seq++, 0);
        size_t link_cnt = g_boot_count;
        if (link_cnt > 1)
            qsort(g_boot_items, link_cnt, sizeof(*g_boot_items), cmp_boot_items);

        boot_dump_query_locked(qfd, RTM_GETADDR,  AF_INET,   seq++, 10);
        boot_dump_query_locked(qfd, RTM_GETADDR,  AF_INET6,  seq++, 11);
        boot_dump_query_locked(qfd, RTM_GETROUTE, AF_INET,   seq++, 20);
        boot_dump_query_locked(qfd, RTM_GETROUTE, AF_INET6,  seq++, 21);
    }

    close_fd_quiet(qfd);

    /* Ask ipam.ko (ipa3_resend_wlan_msg) to replay cached WLAN_AP_CONNECT & WLAN_CLIENT_CONNECT_EX
     * immediately so IPACM_Wlan calls AddNatIfaces("wlan2") before Stage-2 RTM_NEWNEIGH runs! */
    u60_ipacm_query_wlan_clients();

    uint64_t delay_ms = resolve_neigh_delay_ms();
    if (delay_ms == 0) {
        int nfd = socket(AF_NETLINK, SOCK_RAW | SOCK_CLOEXEC, NETLINK_ROUTE);
        if (nfd >= 0) {
            memset(&laddr, 0, sizeof(laddr));
            laddr.nl_family = AF_NETLINK;
            if (g_real_bind(nfd, (struct sockaddr *)&laddr, sizeof(laddr)) == 0) {
                boot_dump_query_locked(nfd, RTM_GETNEIGH, AF_INET,  101, 30);
                boot_dump_query_locked(nfd, RTM_GETNEIGH, AF_INET6, 102, 31);
            }
            close_fd_quiet(nfd);
        }
        g_boot_neigh_pending = 0;
        g_boot_neigh_ready_ms = 0;
    } else {
        g_boot_neigh_pending = 1;
        g_boot_neigh_ready_ms = mono_time_ms() + delay_ms;
    }

    if (g_boot_count > 0 || g_boot_neigh_pending) {
        g_boot_idx = 0;
        g_boot_fd = target_fd;
    } else {
        boot_free_locked();
    }
}

int bind(int fd, const struct sockaddr *addr, socklen_t addrlen)
{
    int saved_errno = errno;
    if (!g_real_bind)
        g_real_bind = (bind_fn_t)dlsym(RTLD_NEXT, "bind");
    if (!g_real_recvmsg)
        g_real_recvmsg = (recvmsg_fn_t)dlsym(RTLD_NEXT, "recvmsg");
    errno = saved_errno;
    if (!g_real_bind) {
        errno = ENOSYS;
        return -1;
    }

    int rc = g_real_bind(fd, addr, addrlen);
    if (rc != 0 || !addr || addrlen < sizeof(struct sockaddr_nl))
        return rc;

    saved_errno = errno;
    const struct sockaddr_nl *sa = (const struct sockaddr_nl *)addr;
    if (sa->nl_family == AF_NETLINK && sa->nl_groups != 0 && is_netlink_route_socket(fd)) {
        pthread_mutex_lock(&g_boot_mtx);
        if (!g_boot_armed_once) {
            g_boot_armed_once = 1;
            boot_snapshot_rtnl_locked(fd);
        }
        pthread_mutex_unlock(&g_boot_mtx);
    }
    errno = saved_errno;
    return rc;
}

int select(int nfds, fd_set *readfds, fd_set *writefds, fd_set *exceptfds, struct timeval *timeout)
{
    int saved_errno = errno;
    if (!g_real_select)
        g_real_select = (select_fn_t)dlsym(RTLD_NEXT, "select");
    errno = saved_errno;
    if (!g_real_select) {
        errno = ENOSYS;
        return -1;
    }

    int bfd = g_boot_fd;
    if (bfd >= 0 && readfds && bfd < nfds && FD_ISSET(bfd, readfds)) {
        struct timeval wtv = { .tv_sec = 0, .tv_usec = 0 };
        pthread_mutex_lock(&g_boot_mtx);
        if (g_boot_fd == bfd && g_boot_idx >= g_boot_count && g_boot_neigh_pending) {
            uint64_t now_ms = mono_time_ms();
            if (now_ms >= g_boot_neigh_ready_ms) {
                boot_snapshot_neigh_locked();
            } else {
                uint64_t rem_ms = g_boot_neigh_ready_ms - now_ms;
                wtv.tv_sec = (time_t)(rem_ms / 1000ULL);
                wtv.tv_usec = (suseconds_t)((rem_ms % 1000ULL) * 1000ULL);
                if (timeout) {
                    uint64_t caller_ms = (uint64_t)timeout->tv_sec * 1000ULL +
                                         (uint64_t)(timeout->tv_usec / 1000L);
                    if (caller_ms < rem_ms || (timeout->tv_sec == 0 && timeout->tv_usec == 0))
                        wtv = *timeout;
                }
            }
        }
        pthread_mutex_unlock(&g_boot_mtx);

        int rc = g_real_select(nfds, readfds, writefds, exceptfds, &wtv);
        if (rc < 0)
            return rc;

        pthread_mutex_lock(&g_boot_mtx);
        if (g_boot_fd == bfd && g_boot_idx >= g_boot_count && g_boot_neigh_pending &&
            mono_time_ms() >= g_boot_neigh_ready_ms) {
            boot_snapshot_neigh_locked();
        }
        if (g_boot_fd == bfd && g_boot_idx < g_boot_count) {
            if (!FD_ISSET(bfd, readfds)) {
                FD_SET(bfd, readfds);
                rc++;
            }
        }
        pthread_mutex_unlock(&g_boot_mtx);
        return rc;
    }

    return g_real_select(nfds, readfds, writefds, exceptfds, timeout);
}

int close(int fd)
{
    int saved_errno = errno;
    if (!g_real_close)
        g_real_close = (close_fn_t)dlsym(RTLD_NEXT, "close");
    errno = saved_errno;
    if (!g_real_close) {
        errno = ENOSYS;
        return -1;
    }

    if (fd >= 0 && fd == g_boot_fd) {
        pthread_mutex_lock(&g_boot_mtx);
        if (fd == g_boot_fd)
            boot_free_locked();
        pthread_mutex_unlock(&g_boot_mtx);
    }
    return g_real_close(fd);
}

ssize_t recvmsg(int fd, struct msghdr *msg, int flags)
{
    int saved_errno = errno;
    if (!g_real_recvmsg)
        g_real_recvmsg = (recvmsg_fn_t)dlsym(RTLD_NEXT, "recvmsg");
    errno = saved_errno;
    if (!g_real_recvmsg) {
        errno = ENOSYS;
        return -1;
    }

    if (fd >= 0 && fd == g_boot_fd && msg && msg->msg_iov && msg->msg_iovlen > 0) {
        pthread_mutex_lock(&g_boot_mtx);
        if (fd == g_boot_fd && g_boot_idx < g_boot_count) {
            const struct boot_nl_item *it = &g_boot_items[g_boot_idx++];
            size_t rem = it->len;
            const uint8_t *src = it->data;
            size_t copied = 0;

            for (size_t i = 0; i < (size_t)msg->msg_iovlen && rem > 0; i++) {
                void *dst = msg->msg_iov[i].iov_base;
                size_t cap = msg->msg_iov[i].iov_len;
                if (!dst || cap == 0)
                    continue;
                size_t n = (cap < rem) ? cap : rem;
                memcpy(dst, src, n);
                src += n;
                rem -= n;
                copied += n;
            }

            if (msg->msg_name && msg->msg_namelen >= sizeof(struct sockaddr_nl)) {
                struct sockaddr_nl kpeer;
                memset(&kpeer, 0, sizeof(kpeer));
                kpeer.nl_family = AF_NETLINK;
                memcpy(msg->msg_name, &kpeer, sizeof(kpeer));
                msg->msg_namelen = sizeof(struct sockaddr_nl);
            }
            msg->msg_flags = (rem > 0) ? MSG_TRUNC : 0;

            if (g_boot_idx >= g_boot_count) {
                if (g_boot_neigh_pending) {
                    boot_clear_items_locked();
                    u60_ipacm_query_wlan_clients();
                    if (mono_time_ms() >= g_boot_neigh_ready_ms)
                        boot_snapshot_neigh_locked();
                } else {
                    boot_free_locked();
                }
            }

            pthread_mutex_unlock(&g_boot_mtx);
            return (ssize_t)copied;
        }
        pthread_mutex_unlock(&g_boot_mtx);
    }

    ssize_t n = g_real_recvmsg(fd, msg, flags);
    if (n <= (ssize_t)sizeof(struct nlmsghdr) || !msg || msg->msg_iovlen == 0 || !msg->msg_iov)
        return n;

    saved_errno = errno;
    if (is_netlink_route_socket(fd)) {
        size_t left = (size_t)n;
        for (size_t i = 0; i < (size_t)msg->msg_iovlen && left > 0; i++) {
            void *base = msg->msg_iov[i].iov_base;
            size_t ilen = msg->msg_iov[i].iov_len;
            size_t chunk = (ilen < left) ? ilen : left;
            if (base && chunk >= sizeof(struct nlmsghdr))
                u60_ipacm_scrub_rtnl_ula(base, chunk);
            left -= chunk;
        }
    }
    errno = saved_errno;
    return n;
}
