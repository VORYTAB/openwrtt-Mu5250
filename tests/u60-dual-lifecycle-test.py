"""Exercise the production dial completion and two-handle cleanup with fake QMI."""
import re
import subprocess
import sys
import tempfile
from pathlib import Path

s = Path(sys.argv[1]).read_text()
def function(name):
    m = re.search(r'^static [^\n]+\b'+name+r'\([^\n]*\)\n\{', s, re.M)
    assert m, name
    return s[m.start():s.index('\n}',m.end())+2]+'\n'

preamble = r'''
#include <assert.h>
#include <stdio.h>
#include <string.h>
typedef int gboolean; typedef unsigned guint; typedef int QmiClientWds; typedef int GAsyncResult; typedef int QmiMessageWdsStopNetworkOutput; typedef unsigned QmiMessageWdsStopNetworkInput;
typedef struct {const char *message;} GError;
#define TRUE 1
#define FALSE 0
#define g_assert assert
#define g_printerr(...) ((void)0)
#define g_clear_error(p) ((void)(p))
#define GAsyncReadyCallback cb
#define g_signal_handler_disconnect(c,id) ((void)0)
typedef struct { unsigned start_pending,dual_pending,ip_family,pdh4,pdh6,ind4_id,ind6_id; int shutting_down,dual_preparing_ipv6,allocation_pending,exit_code; int *wds4,*wds6; char ip4_addr[8],ip6_addr[8]; } AppCtx;
typedef void (*cb)(QmiClientWds *, GAsyncResult *, AppCtx *);
static int published, released, count, families[2], stop_ok=1;
static unsigned handles[2];
static cb pending;
static int v4=4,v6=6;
static QmiMessageWdsStopNetworkInput in;
static void stop_sessions(AppCtx *ctx);
static void start_teardown(AppCtx *ctx, int code);
static void submit_ipv4(QmiClientWds *c, AppCtx *ctx) { assert(c==ctx->wds4); }
static void write_state_and_hold(AppCtx *ctx) { assert(ctx->ip4_addr[0] || ctx->ip6_addr[0]); published++; }
static void release_next_client(AppCtx *ctx) { assert(!ctx->pdh4 && !ctx->pdh6); released++; }
static void qmi_client_wds_stop_network(int *c,unsigned *in,int t,void *x,cb f,AppCtx *ctx) { assert(count<2); handles[count]=*in; families[count++]=*c; pending=f; }
static unsigned *qmi_message_wds_stop_network_input_new(void) { return &in; }
static void qmi_message_wds_stop_network_input_set_packet_data_handle(unsigned *p,unsigned h,void *x) { *p=h; }
static void qmi_message_wds_stop_network_input_unref(unsigned *p) {}
static int *qmi_client_wds_stop_network_finish(int *c,int *r,GError **e) { return &stop_ok; }
static int qmi_message_wds_stop_network_output_get_result(int *out,GError **e) { return *out; }
static void qmi_message_wds_stop_network_output_unref(int *out) {}
'''
test = r'''
int main(void) {
    for (int good=4;good<=6;good+=2) for(int failure_first=0;failure_first<=1;failure_first++) {
        AppCtx c={.ip_family=46,.dual_pending=2,.start_pending=2,.wds4=&v4,.wds6=&v6};
        published=0;
        for(int i=0;i<2;i++) {
            assert(!start_reply_done(&c));
            if(i==failure_first) strcpy(good==4?c.ip4_addr:c.ip6_addr,"addr");
            finalize_or_fail(&c);
            assert(published==i && !c.shutting_down);
        }
    }
    for(int late=0;late<=1;late++) {
        AppCtx c={.ip_family=46,.start_pending=late,.wds4=&v4,.wds6=&v6,.pdh4=41,.pdh6=late?0:61};
        count=released=0; start_teardown(&c,0);
        if(late) { assert(count==0);c.pdh6=61;assert(start_reply_done(&c)); }
        assert(count==1 && families[0]==6 && handles[0]==61);
        stop_ok=0; pending(&v6,NULL,&c); /* Even failed STOP must not skip the other handle. */
        assert(count==2 && families[1]==4 && handles[1]==41);
        stop_ok=1;pending(&v4,NULL,&c);assert(released==1);
    }
    puts("4 single-family outcomes and 2 teardown cases passed");
}
'''
with tempfile.TemporaryDirectory() as d:
    f=Path(d)/'test.c'; exe=Path(d)/'test'
    f.write_text(preamble+''.join(map(function,['start_reply_done','finalize_or_fail','on_stop4_done','stop_v4_if_needed','on_stop6_done','start_teardown','stop_sessions']))+test)
    subprocess.run(['cc','-std=c11',str(f),'-o',str(exe)],check=True)
    subprocess.run([exe],check=True)
