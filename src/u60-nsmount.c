// SPDX-License-Identifier: GPL-3.0-or-later
/*
 * u60-nsmount.c - Bind-mounts a file inside PID 1's mount namespace from within
 *                 the OpenWrt private mount namespace (e.g. RAM-only bind-mount
 *                 override of /sbin/usb/compositions/usb_switch without touching flash).
 */

#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <sched.h>
#include <stdio.h>
#include <string.h>
#include <sys/mount.h>
#include <unistd.h>

int main(int argc, char **argv)
{
    if (argc != 3) {
        fprintf(stderr, "Usage: %s <src-in-init-ns> <dst-in-init-ns>\n", argv[0]);
        return 2;
    }

    int nsfd = open("/proc/1/ns/mnt", O_RDONLY | O_CLOEXEC);
    if (nsfd < 0) {
        fprintf(stderr, "open(/proc/1/ns/mnt): %s\n", strerror(errno));
        return 1;
    }
    if (setns(nsfd, CLONE_NEWNS) != 0) {
        fprintf(stderr, "setns(CLONE_NEWNS): %s\n", strerror(errno));
        close(nsfd);
        return 1;
    }
    close(nsfd);

    /* Detach any previous bind-mount on dst first so repeated deploys never stack mounts */
    while (umount2(argv[2], MNT_DETACH) == 0) {
        /* keep unmounting stacked bind-mounts */
    }

    if (mount(argv[1], argv[2], NULL, MS_BIND, NULL) != 0) {
        fprintf(stderr, "mount(MS_BIND %s -> %s): %s\n", argv[1], argv[2], strerror(errno));
        return 1;
    }
    return 0;
}
