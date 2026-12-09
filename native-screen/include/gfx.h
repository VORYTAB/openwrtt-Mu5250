/*
 * gfx.h - Pure Native 2D Anti-Aliased RGB565 Vector, Frosted-Glass & FreeType Engine (320x480)
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
#ifndef U60_NATIVE_GFX_H
#define U60_NATIVE_GFX_H

#include <stdint.h>
#include <stddef.h>
#include "drm_disp.h"

#define GFX_W 320
#define GFX_H 480
#define GFX_MAX_HITS 160

typedef uint32_t gfx_col_t; /* 0xRRGGBB */

#define RGB(r, g, b) (((uint32_t)(r) << 16) | ((uint32_t)(g) << 8) | (uint32_t)(b))

enum {
    FONT_UI      = 0,
    FONT_UI_BOLD = 1,
    FONT_NUM     = 2,
};

enum {
    ALIGN_LEFT   = 0,
    ALIGN_CENTER = 1,
    ALIGN_RIGHT  = 2,
};

typedef struct {
    gfx_col_t bg_top;
    gfx_col_t bg_bot;
    gfx_col_t card_bg;
    uint8_t   card_alpha;
    gfx_col_t card_border;
    uint8_t   border_alpha;
    gfx_col_t txt_main;
    gfx_col_t txt_sub;
    gfx_col_t txt_muted;
    gfx_col_t accent;
    gfx_col_t accent2;
    gfx_col_t ok;
    gfx_col_t warn;
    gfx_col_t bad;
    int       is_light;
    const char *name;
    const char *short_name;
} gfx_theme_t;

typedef struct {
    int x, y, w, h;
    int action_id;
    int param;
} gfx_hit_t;

typedef struct {
    uint16_t  buf[GFX_W * GFX_H];
    int       clip_x0, clip_y0, clip_x1, clip_y1;
    int       ox, oy;
    int       active_theme;
    gfx_hit_t hits[GFX_MAX_HITS];
    int       hit_count;
} gfx_ctx_t;

int  gfx_fonts_init(void);
void gfx_fonts_close(void);

const gfx_theme_t *gfx_get_theme(int idx);
int  gfx_theme_count(void);
int  gfx_sync_custom_themes(void);

void gfx_begin(gfx_ctx_t *g);
void gfx_reset_clip(gfx_ctx_t *g);
void gfx_set_clip(gfx_ctx_t *g, int x, int y, int w, int h);
void gfx_set_offset(gfx_ctx_t *g, int ox, int oy);

/* Procedural Starry Earth-Horizon Wallpaper + Precomputed Frosted Blur */
void gfx_draw_wallpaper(gfx_ctx_t *g, int theme_idx);
void gfx_draw_mini_wallpaper(gfx_ctx_t *g, int x, int y, int w, int h, int rad, int theme_idx);
void gfx_clear_gradient(gfx_ctx_t *g, gfx_col_t top_c, gfx_col_t bot_c);

void gfx_fill_rect(gfx_ctx_t *g, int x, int y, int w, int h, gfx_col_t col, int alpha);
void gfx_round_rect(gfx_ctx_t *g, int x, int y, int w, int h, int rad,
                    gfx_col_t fill_col, int fill_a, gfx_col_t brd_col, int brd_a);

/* True Backdrop-Blurred Frosted Glass Card */
void gfx_glass_card(gfx_ctx_t *g, int x, int y, int w, int h, int rad, int active_blue);
void gfx_card(gfx_ctx_t *g, int x, int y, int w, int h, int rad, const gfx_theme_t *th);

void gfx_disc(gfx_ctx_t *g, float cx, float cy, float r, gfx_col_t col, int alpha);
void gfx_ring_arc(gfx_ctx_t *g, float cx, float cy, float r_outer, float thickness,
                  float deg_start, float deg_sweep, gfx_col_t col, int alpha);
void gfx_glow_ring(gfx_ctx_t *g, float cx, float cy, float r_outer, float thickness,
                   int pct, gfx_col_t col);
void gfx_line_aa(gfx_ctx_t *g, float x0, float y0, float x1, float y1, float width, gfx_col_t col, int alpha);
void gfx_sparkline(gfx_ctx_t *g, int x, int y, int w, int h,
                   const int *vals, int n, int vmax, gfx_col_t col, int fill_alpha, int glow_tip);

/* Exact Baseline, Optical Vertical-Center, and Paired Value+Unit Typography */
int  gfx_text_width(int font, int size_px, const char *utf8);
int  gfx_draw_text(gfx_ctx_t *g, int font, int size_px, int x, int y,
                   const char *utf8, gfx_col_t col, int alpha, int align);
int  gfx_text_base(gfx_ctx_t *g, int font, int size_px, int x, int base_y,
                   const char *utf8, gfx_col_t col, int alpha, int align);
int  gfx_text_vcenter(gfx_ctx_t *g, int font, int size_px, int x, int cy,
                      const char *utf8, gfx_col_t col, int alpha, int align);
int  gfx_val_unit(gfx_ctx_t *g, int x, int base_y,
                  const char *val_s, int val_px, gfx_col_t val_col,
                  int gap,
                  const char *unit_s, int unit_px, gfx_col_t unit_col,
                  int align);

int  gfx_pill(gfx_ctx_t *g, int x, int y, const char *text, gfx_col_t fg, gfx_col_t bg, int bg_a);
void gfx_spinner(gfx_ctx_t *g, float cx, float cy, float r_outer, float thickness,
                 uint32_t now_ms, gfx_col_t col);
void gfx_ios_switch(gfx_ctx_t *g, int x, int y, int w, int h, int on);
void gfx_ios_switch_busy(gfx_ctx_t *g, int x, int y, int w, int h, int on, int busy, uint32_t now_ms);
void gfx_switch(gfx_ctx_t *g, int x, int y, int on, gfx_col_t on_col);
void gfx_bar(gfx_ctx_t *g, int x, int y, int w, int h, int pct, gfx_col_t fg, gfx_col_t track_c, int track_a);
void gfx_qr(gfx_ctx_t *g, int x, int y, int box_px, const char *payload);

/* Crisp Vector Icons */
void gfx_status_signal(gfx_ctx_t *g, int x, int cy, int bars, gfx_col_t col);
void gfx_status_data_arrows(gfx_ctx_t *g, int x, int cy, int wan_up, int ul_active, int dl_active, gfx_col_t col);
void gfx_status_repeater(gfx_ctx_t *g, int x, int cy, int ok, gfx_col_t col, int is_light);
void gfx_status_hst(gfx_ctx_t *g, int x, int cy, gfx_col_t col, int is_light);
void gfx_status_airplane(gfx_ctx_t *g, float cx, float cy, gfx_col_t col);
void gfx_sim_dots(gfx_ctx_t *g, int x, int cy, gfx_col_t col);
void gfx_status_battery(gfx_ctx_t *g, int x, int cy, int pct, int plugged, int charging, int is_light);
void gfx_chevron_right(gfx_ctx_t *g, float cx, float cy, float sz, gfx_col_t col, int alpha);
void gfx_chevron_up(gfx_ctx_t *g, float cx, float cy, float sz, gfx_col_t col, int alpha);
void gfx_icon_phone(gfx_ctx_t *g, int cx, int cy, gfx_col_t col);
void gfx_icon_eye(gfx_ctx_t *g, int cx, int cy, int open, gfx_col_t col);
void gfx_icon_backspace(gfx_ctx_t *g, float cx, float cy, gfx_col_t col, int alpha);
void gfx_icon_badge(gfx_ctx_t *g, int x, int y, int sz, gfx_col_t bg, int icon_type);
void gfx_draw_ccc_cert(gfx_ctx_t *g, int x, int y, gfx_col_t col, int alpha);

enum {
    ICON_SUN      = 0,
    ICON_LEAF     = 1,
    ICON_BELL     = 2,
    ICON_CLOCK    = 3,
    ICON_CHIP     = 4,
    ICON_TRASH    = 5,
    ICON_DATA     = 6,
    ICON_TOOLS    = 7,
    ICON_GEAR     = 8,
    ICON_AIRPLANE    = 9,
    ICON_REV_CHG     = 10,
    ICON_VOICEMAIL   = 11,
    ICON_MISSED_CALL = 12,
    ICON_REPEATER    = 13,
};

void gfx_hit_clear(gfx_ctx_t *g);
void gfx_hit_add(gfx_ctx_t *g, int x, int y, int w, int h, int action_id, int param);
int  gfx_hit_test(const gfx_ctx_t *g, int tx, int ty, int *out_param);

void gfx_stage_fb(const gfx_ctx_t *g, drm_disp_t *disp);
void gfx_present(const gfx_ctx_t *g, drm_disp_t *disp);
int  gfx_dump_bmp(const gfx_ctx_t *g, const char *path);

#endif /* U60_NATIVE_GFX_H */
