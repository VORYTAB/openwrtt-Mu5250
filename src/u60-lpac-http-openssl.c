// SPDX-License-Identifier: GPL-3.0-or-later
/*
 * u60-lpac-http-openssl.c - Lightweight OpenSSL 3 HTTPS driver for lpac 2.3.0
 *
 * Implements lpac's `driver_http_curl` interface directly on OpenSSL 3 (libssl.so.3 /
 * libcrypto.so.3) without requiring libcurl:
 *   - Supports GSMA / CMCA / CIITC / Entrust SGP.22 Root CI certificates with critical
 *     X.509 certificatePolicies extensions (`LPAC_HTTP_TRUST_STORE`)
 *   - Strict TLS >= 1.2 peer chain + RFC 6125 hostname / IP SAN verification
 *   - Supports `LPAC_HTTP_PROXY=http://host:port` HTTP CONNECT tunneling (e.g. OpenClash
 *     Fake-IP safe domain pass-through while preserving end-to-end TLS verification)
 *   - Supports `LPAC_HTTP_INTERFACE=[if!]dev` (`SO_BINDTODEVICE`, e.g. wlan0 repeater)
 *   - Full HTTP/1.1 framing (`100 Continue`, `Content-Length`, `Transfer-Encoding: chunked`)
 */

#define _GNU_SOURCE

#include "driver/http/curl.h"

#include <euicc/interface.h>

#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <netdb.h>
#include <openssl/err.h>
#include <openssl/ssl.h>
#include <openssl/x509v3.h>
#include <poll.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

#define CONNECT_TIMEOUT_MS 15000
#define IO_READ_TIMEOUT_S  75
#define IO_WRITE_TIMEOUT_S 30
#define MAX_HTTP_HEADER    (64u * 1024u)
#define MAX_HTTP_BODY      (16u * 1024u * 1024u)
#define MAX_REDIRECTS      3

struct parsed_url {
    bool is_https;
    bool is_ipv6_lit;
    char host[256];
    char port[8];
    char path[1024];
};

static int64_t mono_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static bool is_ip_literal(const char *host)
{
    unsigned char buf[16];
    return inet_pton(AF_INET, host, buf) == 1 || inet_pton(AF_INET6, host, buf) == 1;
}

static int parse_url(const char *url, struct parsed_url *out)
{
    memset(out, 0, sizeof(*out));
    if (!url)
        return -1;

    const char *p = NULL;
    if (strncasecmp(url, "https://", 8) == 0) {
        out->is_https = true;
        p = url + 8;
    } else if (strncasecmp(url, "http://", 7) == 0) {
        out->is_https = false;
        p = url + 7;
    } else {
        return -1;
    }

    const char *slash = strchr(p, '/');
    const char *authority_end = slash ? slash : (p + strlen(p));
    if (authority_end == p)
        return -1;

    const char *host_beg = p;
    const char *host_end = authority_end;
    const char *port_beg = NULL;

    if (*host_beg == '[') {
        const char *rb = memchr(host_beg, ']', (size_t)(authority_end - host_beg));
        if (!rb)
            return -1;
        out->is_ipv6_lit = true;
        host_beg++;
        host_end = rb;
        if (rb + 1 < authority_end) {
            if (rb[1] != ':')
                return -1;
            port_beg = rb + 2;
        }
    } else {
        const char *colon = memchr(host_beg, ':', (size_t)(authority_end - host_beg));
        if (colon) {
            host_end = colon;
            port_beg = colon + 1;
        }
    }

    size_t hlen = (size_t)(host_end - host_beg);
    if (hlen == 0 || hlen >= sizeof(out->host))
        return -1;
    memcpy(out->host, host_beg, hlen);
    out->host[hlen] = '\0';

    if (port_beg) {
        size_t plen = (size_t)(authority_end - port_beg);
        if (plen == 0 || plen >= sizeof(out->port))
            return -1;
        for (size_t i = 0; i < plen; i++) {
            if (!isdigit((unsigned char)port_beg[i]))
                return -1;
        }
        memcpy(out->port, port_beg, plen);
        out->port[plen] = '\0';
        long pv = strtol(out->port, NULL, 10);
        if (pv <= 0 || pv > 65535)
            return -1;
    } else {
        snprintf(out->port, sizeof(out->port), "%s", out->is_https ? "443" : "80");
    }

    if (slash) {
        if (strlen(slash) >= sizeof(out->path))
            return -1;
        snprintf(out->path, sizeof(out->path), "%s", slash);
    } else {
        snprintf(out->path, sizeof(out->path), "/");
    }
    return 0;
}

static void set_socket_timeouts(int fd, int rcv_sec, int snd_sec)
{
    struct timeval tv_r = { .tv_sec = rcv_sec, .tv_usec = 0 };
    struct timeval tv_w = { .tv_sec = snd_sec, .tv_usec = 0 };
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv_r, sizeof(tv_r));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv_w, sizeof(tv_w));
}

static int tcp_connect_host(const char *host, const char *port, const char *bind_if, int timeout_ms)
{
    struct addrinfo hints;
    struct addrinfo *res = NULL;
    memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;

    int gai = getaddrinfo(host, port, &hints, &res);
    if (gai != 0 || !res) {
        fprintf(stderr, "u60-lpac-http: dns_lookup_failed host=%s err=%s\n", host, gai_strerror(gai));
        return -1;
    }

    const char *ifname = NULL;
    if (bind_if && *bind_if) {
        ifname = (strncmp(bind_if, "if!", 3) == 0) ? (bind_if + 3) : bind_if;
        if (!*ifname)
            ifname = NULL;
    }

    int64_t deadline = mono_ms() + timeout_ms;
    int sock = -1;

    for (struct addrinfo *ai = res; ai != NULL; ai = ai->ai_next) {
        int64_t rem = deadline - mono_ms();
        if (rem <= 0)
            break;

        int fd = socket(ai->ai_family, ai->ai_socktype | SOCK_CLOEXEC, ai->ai_protocol);
        if (fd < 0)
            continue;

        if (ifname) {
            if (setsockopt(fd, SOL_SOCKET, SO_BINDTODEVICE, ifname, (socklen_t)strlen(ifname)) < 0) {
                fprintf(stderr, "u60-lpac-http: bindtodevice(%s) failed: %s\n", ifname, strerror(errno));
                close(fd);
                continue;
            }
        }

        int flags = fcntl(fd, F_GETFL, 0);
        if (flags >= 0)
            fcntl(fd, F_SETFL, flags | O_NONBLOCK);

        int rc = connect(fd, ai->ai_addr, ai->ai_addrlen);
        if (rc < 0 && errno == EINPROGRESS) {
            for (;;) {
                int64_t wait_ms = deadline - mono_ms();
                if (wait_ms <= 0) {
                    rc = -1;
                    errno = ETIMEDOUT;
                    break;
                }
                struct pollfd pfd = { .fd = fd, .events = POLLOUT };
                int pr = poll(&pfd, 1, (int)(wait_ms > 5000 ? 5000 : wait_ms));
                if (pr < 0 && errno == EINTR)
                    continue;
                if (pr <= 0) {
                    rc = -1;
                    break;
                }
                int so_err = 0;
                socklen_t slen = sizeof(so_err);
                if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &so_err, &slen) < 0 || so_err != 0) {
                    errno = so_err ? so_err : ECONNREFUSED;
                    rc = -1;
                } else {
                    rc = 0;
                }
                break;
            }
        }

        if (rc == 0) {
            if (flags >= 0)
                fcntl(fd, F_SETFL, flags & ~O_NONBLOCK);
            set_socket_timeouts(fd, IO_READ_TIMEOUT_S, IO_WRITE_TIMEOUT_S);
            sock = fd;
            break;
        }
        close(fd);
    }

    freeaddrinfo(res);
    if (sock < 0)
        fprintf(stderr, "u60-lpac-http: tcp_connect_failed host=%s:%s\n", host, port);
    return sock;
}

static int send_all_fd(int fd, const void *buf, size_t len)
{
    const uint8_t *p = (const uint8_t *)buf;
    while (len > 0) {
        ssize_t n = send(fd, p, len, MSG_NOSIGNAL);
        if (n < 0) {
            if (errno == EINTR)
                continue;
            return -1;
        }
        if (n == 0)
            return -1;
        p += n;
        len -= (size_t)n;
    }
    return 0;
}

static int connect_via_http_proxy(const char *proxy_env, const struct parsed_url *target)
{
    struct parsed_url purl;
    if (parse_url(proxy_env, &purl) < 0 || purl.is_https) {
        fprintf(stderr, "u60-lpac-http: invalid_proxy_url=%s\n", proxy_env);
        return -1;
    }

    int fd = tcp_connect_host(purl.host, purl.port, NULL, CONNECT_TIMEOUT_MS);
    if (fd < 0)
        return -1;

    set_socket_timeouts(fd, 15, 15);

    char target_authority[280];
    if (target->is_ipv6_lit)
        snprintf(target_authority, sizeof(target_authority), "[%s]:%s", target->host, target->port);
    else
        snprintf(target_authority, sizeof(target_authority), "%s:%s", target->host, target->port);

    char req[768];
    int req_len = snprintf(req, sizeof(req),
                           "CONNECT %s HTTP/1.1\r\n"
                           "Host: %s\r\n"
                           "Proxy-Connection: keep-alive\r\n\r\n",
                           target_authority, target_authority);
    if (req_len <= 0 || (size_t)req_len >= sizeof(req) || send_all_fd(fd, req, (size_t)req_len) < 0) {
        close(fd);
        return -1;
    }

    /* Read byte-by-byte up to \r\n\r\n so we never consume TLS bytes after tunnel establishment */
    char hdr[8192];
    size_t pos = 0;
    while (pos + 1 < sizeof(hdr)) {
        ssize_t n = recv(fd, hdr + pos, 1, 0);
        if (n < 0) {
            if (errno == EINTR)
                continue;
            close(fd);
            return -1;
        }
        if (n == 0) {
            close(fd);
            return -1;
        }
        pos++;
        hdr[pos] = '\0';
        if (pos >= 4 && memcmp(hdr + pos - 4, "\r\n\r\n", 4) == 0)
            break;
    }

    int http_major = 0, http_minor = 0, status = 0;
    if (pos < 12 || sscanf(hdr, "HTTP/%d.%d %d", &http_major, &http_minor, &status) != 3 || status != 200) {
        fprintf(stderr, "u60-lpac-http: proxy_connect_rejected status=%d target=%s\n", status, target_authority);
        close(fd);
        return -1;
    }

    set_socket_timeouts(fd, IO_READ_TIMEOUT_S, IO_WRITE_TIMEOUT_S);
    return fd;
}

static int ssl_write_all(SSL *ssl, const void *buf, size_t len)
{
    const uint8_t *p = (const uint8_t *)buf;
    while (len > 0) {
        int chunk = (len > 65536u) ? 65536 : (int)len;
        int n = SSL_write(ssl, p, chunk);
        if (n <= 0)
            return -1;
        p += n;
        len -= (size_t)n;
    }
    return 0;
}

struct byte_buf {
    uint8_t *data;
    size_t   len;
    size_t   cap;
};

static int buf_append(struct byte_buf *b, const void *src, size_t n, size_t max_cap)
{
    if (n == 0)
        return 0;
    if (b->len + n > max_cap)
        return -1;
    if (b->len + n + 1 > b->cap) {
        size_t ncap = b->cap ? b->cap * 2 : 4096;
        while (ncap < b->len + n + 1)
            ncap *= 2;
        if (ncap > max_cap + 1)
            ncap = max_cap + 1;
        uint8_t *nd = realloc(b->data, ncap);
        if (!nd)
            return -1;
        b->data = nd;
        b->cap = ncap;
    }
    memcpy(b->data + b->len, src, n);
    b->len += n;
    b->data[b->len] = '\0';
    return 0;
}

static ssize_t find_crlf2(const uint8_t *buf, size_t len)
{
    if (len < 4)
        return -1;
    for (size_t i = 0; i + 3 < len; i++) {
        if (buf[i] == '\r' && buf[i + 1] == '\n' && buf[i + 2] == '\r' && buf[i + 3] == '\n')
            return (ssize_t)i;
    }
    return -1;
}

static ssize_t find_crlf(const uint8_t *buf, size_t len, size_t start)
{
    for (size_t i = start; i + 1 < len; i++) {
        if (buf[i] == '\r' && buf[i + 1] == '\n')
            return (ssize_t)i;
    }
    return -1;
}

static bool ci_contains(const char *haystack, const char *needle)
{
    size_t nlen = strlen(needle);
    if (nlen == 0)
        return true;
    for (const char *p = haystack; *p; p++) {
        if (strncasecmp(p, needle, nlen) == 0)
            return true;
    }
    return false;
}

static bool headers_have_key(const char **headers, const char *key_colon)
{
    if (!headers)
        return false;
    size_t klen = strlen(key_colon);
    for (int i = 0; headers[i] != NULL; i++) {
        if (strncasecmp(headers[i], key_colon, klen) == 0)
            return true;
    }
    return false;
}

static int ssl_read_more(SSL *ssl, struct byte_buf *raw, size_t max_cap)
{
    uint8_t tmp[16384];
    int n = SSL_read(ssl, tmp, sizeof(tmp));
    if (n > 0) {
        if (buf_append(raw, tmp, (size_t)n, max_cap) < 0)
            return -1;
        return n;
    }
    int err = SSL_get_error(ssl, n);
    if (err == SSL_ERROR_ZERO_RETURN)
        return 0;
    if (err == SSL_ERROR_SYSCALL && errno == 0)
        return 0; /* Clean EOF without close_notify on some HTTP/1.1 servers */
    return -1;
}

static int decode_chunked_body(SSL *ssl, struct byte_buf *raw, size_t pos, struct byte_buf *out)
{
    for (;;) {
        ssize_t line_end;
        while ((line_end = find_crlf(raw->data, raw->len, pos)) < 0) {
            if (raw->len - pos > 1024)
                return -1;
            if (ssl_read_more(ssl, raw, MAX_HTTP_HEADER + MAX_HTTP_BODY + 65536u) <= 0)
                return -1;
        }

        char size_buf[64];
        size_t slen = (size_t)line_end - pos;
        if (slen == 0 || slen >= sizeof(size_buf))
            return -1;
        memcpy(size_buf, raw->data + pos, slen);
        size_buf[slen] = '\0';

        char *semi = strchr(size_buf, ';');
        if (semi)
            *semi = '\0';

        char *endp = NULL;
        errno = 0;
        unsigned long long chunk_sz = strtoull(size_buf, &endp, 16);
        while (endp && (*endp == ' ' || *endp == '\t'))
            endp++;
        if (errno != 0 || endp == size_buf || (endp && *endp != '\0') || chunk_sz > MAX_HTTP_BODY)
            return -1;

        pos = (size_t)line_end + 2;

        if (chunk_sz == 0) {
            /* Consume trailing CRLF (or optional trailers ending with CRLFCRLF) */
            for (;;) {
                if (raw->len - pos >= 2 && raw->data[pos] == '\r' && raw->data[pos + 1] == '\n')
                    return 0;
                if (find_crlf2(raw->data + pos, raw->len - pos) >= 0)
                    return 0;
                if (ssl_read_more(ssl, raw, MAX_HTTP_HEADER + MAX_HTTP_BODY + 65536u) <= 0)
                    return 0;
            }
        }

        size_t needed = pos + (size_t)chunk_sz + 2;
        while (raw->len < needed) {
            if (ssl_read_more(ssl, raw, MAX_HTTP_HEADER + MAX_HTTP_BODY + 65536u) <= 0)
                return -1;
        }

        if (raw->data[pos + (size_t)chunk_sz] != '\r' || raw->data[pos + (size_t)chunk_sz + 1] != '\n')
            return -1;

        if (buf_append(out, raw->data + pos, (size_t)chunk_sz, MAX_HTTP_BODY) < 0)
            return -1;

        pos = needed;
        /* Compact consumed prefix periodically to keep peak RAM tiny */
        if (pos > 65536u) {
            memmove(raw->data, raw->data + pos, raw->len - pos);
            raw->len -= pos;
            raw->data[raw->len] = '\0';
            pos = 0;
        }
    }
}

static int perform_single_https(const struct parsed_url *u, uint32_t *rcode,
                                struct byte_buf *body_out, char *redirect_loc, size_t redirect_cap,
                                const uint8_t *tx, uint32_t tx_len, const char **headers)
{
    if (!u->is_https) {
        fprintf(stderr, "u60-lpac-http: plain_http_disallowed url_host=%s\n", u->host);
        return -1;
    }

    const char *trust_store = getenv("LPAC_HTTP_TRUST_STORE");
    if (!trust_store || !*trust_store)
        trust_store = "/etc/ssl/certs/ca-certificates.crt";
    const char *proxy_url = getenv("LPAC_HTTP_PROXY");
    const char *egress_if = getenv("LPAC_HTTP_INTERFACE");

    SSL_CTX *ssl_ctx = SSL_CTX_new(TLS_client_method());
    if (!ssl_ctx)
        return -1;

    SSL_CTX_set_min_proto_version(ssl_ctx, TLS1_2_VERSION);
    SSL_CTX_set_verify(ssl_ctx, SSL_VERIFY_PEER, NULL);
    if (SSL_CTX_load_verify_locations(ssl_ctx, trust_store, NULL) != 1) {
        fprintf(stderr, "u60-lpac-http: trust_load_failed file=%s\n", trust_store);
        SSL_CTX_free(ssl_ctx);
        return -1;
    }

    int fd = -1;
    if (proxy_url && *proxy_url)
        fd = connect_via_http_proxy(proxy_url, u);
    else
        fd = tcp_connect_host(u->host, u->port, egress_if, CONNECT_TIMEOUT_MS);

    if (fd < 0) {
        SSL_CTX_free(ssl_ctx);
        return -1;
    }

    SSL *ssl = SSL_new(ssl_ctx);
    if (!ssl) {
        close(fd);
        SSL_CTX_free(ssl_ctx);
        return -1;
    }

    if (is_ip_literal(u->host)) {
        X509_VERIFY_PARAM *param = SSL_get0_param(ssl);
        if (!param || X509_VERIFY_PARAM_set1_ip_asc(param, u->host) != 1) {
            SSL_free(ssl);
            close(fd);
            SSL_CTX_free(ssl_ctx);
            return -1;
        }
    } else {
        SSL_set_tlsext_host_name(ssl, u->host);
        SSL_set_hostflags(ssl, X509_CHECK_FLAG_NO_PARTIAL_WILDCARDS);
        if (SSL_set1_host(ssl, u->host) != 1) {
            SSL_free(ssl);
            close(fd);
            SSL_CTX_free(ssl_ctx);
            return -1;
        }
    }

    SSL_set_fd(ssl, fd);
    if (SSL_connect(ssl) != 1) {
        long vres = SSL_get_verify_result(ssl);
        if (vres != X509_V_OK) {
            fprintf(stderr, "u60-lpac-http: tls_verify_failed host=%s code=%ld (%s)\n",
                    u->host, vres, X509_verify_cert_error_string(vres));
        } else {
            unsigned long oerr = ERR_get_error();
            fprintf(stderr, "u60-lpac-http: tls_handshake_failed host=%s err=%s\n",
                    u->host, ERR_error_string(oerr, NULL));
        }
        SSL_free(ssl);
        close(fd);
        SSL_CTX_free(ssl_ctx);
        return -1;
    }

    /* Assemble HTTP/1.1 request header */
    struct byte_buf req_hdr = {0};
    char line[1400];
    const char *method = (tx != NULL) ? "POST" : "GET";
    int n = snprintf(line, sizeof(line), "%s %s HTTP/1.1\r\n", method, u->path);
    if (n <= 0 || buf_append(&req_hdr, line, (size_t)n, MAX_HTTP_HEADER) < 0)
        goto fail;

    if (!headers_have_key(headers, "Host:")) {
        bool def_port = strcmp(u->port, "443") == 0;
        if (u->is_ipv6_lit)
            n = def_port ? snprintf(line, sizeof(line), "Host: [%s]\r\n", u->host)
                         : snprintf(line, sizeof(line), "Host: [%s]:%s\r\n", u->host, u->port);
        else
            n = def_port ? snprintf(line, sizeof(line), "Host: %s\r\n", u->host)
                         : snprintf(line, sizeof(line), "Host: %s:%s\r\n", u->host, u->port);
        if (n <= 0 || buf_append(&req_hdr, line, (size_t)n, MAX_HTTP_HEADER) < 0)
            goto fail;
    }

    if (!headers_have_key(headers, "Connection:")) {
        const char *conn_hdr = "Connection: close\r\n";
        if (buf_append(&req_hdr, conn_hdr, strlen(conn_hdr), MAX_HTTP_HEADER) < 0)
            goto fail;
    }

    if (tx != NULL && !headers_have_key(headers, "Content-Length:")) {
        n = snprintf(line, sizeof(line), "Content-Length: %" PRIu32 "\r\n", tx_len);
        if (n <= 0 || buf_append(&req_hdr, line, (size_t)n, MAX_HTTP_HEADER) < 0)
            goto fail;
    }

    if (headers) {
        for (int i = 0; headers[i] != NULL; i++) {
            if (buf_append(&req_hdr, headers[i], strlen(headers[i]), MAX_HTTP_HEADER) < 0 ||
                buf_append(&req_hdr, "\r\n", 2, MAX_HTTP_HEADER) < 0)
                goto fail;
        }
    }

    if (buf_append(&req_hdr, "\r\n", 2, MAX_HTTP_HEADER) < 0)
        goto fail;

    if (ssl_write_all(ssl, req_hdr.data, req_hdr.len) < 0)
        goto fail;
    free(req_hdr.data);
    req_hdr.data = NULL;

    if (tx != NULL && tx_len > 0 && ssl_write_all(ssl, tx, tx_len) < 0)
        goto fail;

    /* Read HTTP response headers (skipping any 1xx informational responses) */
    struct byte_buf raw = {0};
    int status_code = 0;
    bool is_chunked = false;
    bool has_clen = false;
    unsigned long long content_len = 0;
    size_t body_pos = 0;
    if (redirect_loc && redirect_cap > 0)
        redirect_loc[0] = '\0';

    for (;;) {
        ssize_t hdr_end;
        while ((hdr_end = find_crlf2(raw.data, raw.len)) < 0) {
            if (raw.len >= MAX_HTTP_HEADER) {
                free(raw.data);
                goto fail;
            }
            if (ssl_read_more(ssl, &raw, MAX_HTTP_HEADER + MAX_HTTP_BODY) <= 0) {
                free(raw.data);
                goto fail;
            }
        }

        raw.data[hdr_end] = '\0'; /* Temporarily terminate header block at first \r of \r\n\r\n */
        int maj = 0, minv = 0;
        status_code = 0;
        if (sscanf((const char *)raw.data, "HTTP/%d.%d %d", &maj, &minv, &status_code) != 3 || status_code < 100) {
            free(raw.data);
            goto fail;
        }

        body_pos = (size_t)hdr_end + 4;
        if (status_code >= 100 && status_code < 200 && status_code != 101) {
            memmove(raw.data, raw.data + body_pos, raw.len - body_pos);
            raw.len -= body_pos;
            raw.data[raw.len] = '\0';
            continue;
        }

        /* Parse response header lines */
        char *saveptr = NULL;
        char *hl = strtok_r((char *)raw.data, "\r\n", &saveptr);
        while ((hl = strtok_r(NULL, "\r\n", &saveptr)) != NULL) {
            if (strncasecmp(hl, "Transfer-Encoding:", 18) == 0) {
                if (ci_contains(hl + 18, "chunked"))
                    is_chunked = true;
            } else if (strncasecmp(hl, "Content-Length:", 15) == 0) {
                const char *vp = hl + 15;
                while (*vp == ' ' || *vp == '\t')
                    vp++;
                char *ep = NULL;
                errno = 0;
                unsigned long long cl = strtoull(vp, &ep, 10);
                if (errno == 0 && ep != vp && cl <= MAX_HTTP_BODY) {
                    has_clen = true;
                    content_len = cl;
                }
            } else if (redirect_loc && redirect_cap > 0 && strncasecmp(hl, "Location:", 9) == 0) {
                const char *vp = hl + 9;
                while (*vp == ' ' || *vp == '\t')
                    vp++;
                snprintf(redirect_loc, redirect_cap, "%s", vp);
            }
        }
        break;
    }

    *rcode = (uint32_t)status_code;

    int decode_rc = 0;
    if (status_code == 204 || status_code == 304) {
        decode_rc = 0;
    } else if (is_chunked) {
        decode_rc = decode_chunked_body(ssl, &raw, body_pos, body_out);
    } else if (has_clen) {
        while (raw.len - body_pos < (size_t)content_len) {
            if (ssl_read_more(ssl, &raw, body_pos + (size_t)content_len + 65536u) <= 0) {
                decode_rc = -1;
                break;
            }
        }
        if (decode_rc == 0 && content_len > 0)
            decode_rc = buf_append(body_out, raw.data + body_pos, (size_t)content_len, MAX_HTTP_BODY);
    } else {
        if (raw.len > body_pos)
            decode_rc = buf_append(body_out, raw.data + body_pos, raw.len - body_pos, MAX_HTTP_BODY);
        raw.len = 0;
        while (decode_rc == 0) {
            int r = ssl_read_more(ssl, body_out, MAX_HTTP_BODY);
            if (r == 0)
                break;
            if (r < 0) {
                decode_rc = -1;
                break;
            }
        }
    }

    free(raw.data);
    SSL_shutdown(ssl);
    SSL_free(ssl);
    close(fd);
    SSL_CTX_free(ssl_ctx);
    return decode_rc;

fail:
    free(req_hdr.data);
    SSL_free(ssl);
    close(fd);
    SSL_CTX_free(ssl_ctx);
    return -1;
}

static int http_interface_transmit(struct euicc_ctx *ctx, const char *url, uint32_t *rcode,
                                   uint8_t **rx, uint32_t *rx_len,
                                   const uint8_t *tx, uint32_t tx_len, const char **headers)
{
    (void)ctx;
    if (!url || !rcode || !rx || !rx_len)
        return -1;

    *rcode = 0;
    *rx = NULL;
    *rx_len = 0;

    char cur_url[1400];
    if (strlen(url) >= sizeof(cur_url))
        return -1;
    snprintf(cur_url, sizeof(cur_url), "%s", url);

    const uint8_t *cur_tx = tx;
    uint32_t cur_tx_len = tx_len;

    for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
        struct parsed_url pu;
        if (parse_url(cur_url, &pu) < 0) {
            fprintf(stderr, "u60-lpac-http: invalid_url=%s\n", cur_url);
            return -1;
        }

        struct byte_buf body = {0};
        char location[1024] = {0};
        uint32_t status = 0;

        if (perform_single_https(&pu, &status, &body, location, sizeof(location),
                                 cur_tx, cur_tx_len, headers) < 0) {
            free(body.data);
            return -1;
        }

        if ((status == 301 || status == 302 || status == 303 || status == 307 || status == 308) &&
            location[0] != '\0' && hop < MAX_REDIRECTS) {
            free(body.data);
            if (strncasecmp(location, "https://", 8) == 0) {
                snprintf(cur_url, sizeof(cur_url), "%s", location);
            } else if (location[0] == '/') {
                if (pu.is_ipv6_lit)
                    snprintf(cur_url, sizeof(cur_url), "https://[%s]:%s%s", pu.host, pu.port, location);
                else
                    snprintf(cur_url, sizeof(cur_url), "https://%s:%s%s", pu.host, pu.port, location);
            } else {
                return -1;
            }
            if (status == 301 || status == 302 || status == 303) {
                cur_tx = NULL;
                cur_tx_len = 0;
            }
            continue;
        }

        if (!body.data) {
            body.data = calloc(1, 1);
            if (!body.data)
                return -1;
            body.len = 0;
        }

        *rcode = status;
        *rx = body.data;
        *rx_len = (uint32_t)body.len;
        return 0;
    }

    fprintf(stderr, "u60-lpac-http: too_many_redirects\n");
    return -1;
}

static int libhttpinterface_init(struct euicc_http_interface *ifstruct)
{
    memset(ifstruct, 0, sizeof(*ifstruct));
    OPENSSL_init_ssl(0, NULL);
    ifstruct->transmit = http_interface_transmit;
    return 0;
}

static int libhttpinterface_main(int argc, char **argv)
{
    (void)argc;
    (void)argv;
    return 0;
}

static void libhttpinterface_fini(struct euicc_http_interface *ifstruct)
{
    (void)ifstruct;
}

const struct euicc_driver driver_http_curl = {
    .type = DRIVER_HTTP,
    .name = "curl",
    .init = (int (*)(void *))libhttpinterface_init,
    .main = libhttpinterface_main,
    .fini = (void (*)(void *))libhttpinterface_fini,
};
