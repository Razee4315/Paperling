#!/usr/bin/env python3
"""
Subset Material Symbols Outlined to only the ligature icons Paperling uses.

The upstream `material-symbols/material-symbols-outlined.woff2` bundles ~4,300
variable icons (~4.00 MB). Paperling uses ~119 icons, so shipping the full font
wastes ~3.9 MB in every desktop installer and Android APK.

This script reads `node_modules/material-symbols/material-symbols-outlined.woff2`,
retains:
  - ASCII component glyphs (`a-z`, `0-9`, `_`) needed for GSUB ligature input,
  - the target glyph for every icon in `ICONS`,
  - each icon's `FILL=1` SingleSubst alternate (for `FeatureVariations` / `rclt`),
  - all variable axes (`FILL`, `GRAD`, `opsz`, `wght`) and GSUB layout features,
with `layout_closure=False` so retaining ASCII does not pull all 4,300 icons
back in.

After writing `src/assets/fonts/material-symbols-outlined.woff2`, it reloads
the subset font and verifies that every icon in `ICONS` resolves via `cmap` +
`GSUB` to a real glyph outline, and that all 4 variable axes are intact.

Usage:
    python scripts/subset-material-symbols.py
"""

from __future__ import annotations

import pathlib
import sys
from fontTools.subset import Options, Subsetter
from fontTools.ttLib import TTFont

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC_FONT = REPO_ROOT / "node_modules" / "material-symbols" / "material-symbols-outlined.woff2"
OUT_FONT = REPO_ROOT / "src" / "assets" / "fonts" / "material-symbols-outlined.woff2"

# Exhaustive manifest of every Material Symbols Outlined ligature icon used in
# `src/` (JSX spans, command palette / menu / toolbar configs, and CSS callouts
# in `src/index.css`). Verified by `src/utils/materialIcons.test.ts`.
ICONS: list[str] = [
    "add",
    "add_comment",
    "analytics",
    "arrow_back",
    "arrow_downward",
    "arrow_forward",
    "arrow_upward",
    "auto_awesome",
    "auto_fix_high",
    "bolt",
    "brightness_auto",
    "broken_image",
    "bug_report",
    "check",
    "check_box",
    "check_circle",
    "chevron_left",
    "chevron_right",
    "circle",
    "close",
    "close_fullscreen",
    "code",
    "compress",
    "content_copy",
    "create_new_folder",
    "crop_square",
    "data_object",
    "delete",
    "description",
    "download",
    "drive_file_move",
    "edit",
    "edit_note",
    "error",
    "expand",
    "expand_less",
    "expand_more",
    "filter_list",
    "find_replace",
    "folder",
    "folder_open",
    "format_align_center",
    "format_align_left",
    "format_align_right",
    "format_bold",
    "format_h1",
    "format_h2",
    "format_h3",
    "format_italic",
    "format_list_bulleted",
    "format_list_numbered",
    "format_paint",
    "format_quote",
    "format_textdirection_r_to_l",
    "fullscreen",
    "fullscreen_exit",
    "function",
    "grid_on",
    "help",
    "history",
    "horizontal_rule",
    "info",
    "ios_share",
    "key",
    "keyboard",
    "keyboard_arrow_down",
    "keyboard_arrow_up",
    "keyboard_tab",
    "link",
    "list",
    "local_fire_department",
    "manage_search",
    "match_case",
    "menu",
    "menu_book",
    "more_horiz",
    "move_down",
    "note_add",
    "open_in_full",
    "open_in_new",
    "palette",
    "print",
    "progress_activity",
    "push_pin",
    "refresh",
    "remove",
    "save",
    "save_as",
    "schedule",
    "schema",
    "science",
    "search",
    "self_improvement",
    "settings",
    "sort_by_alpha",
    "stop",
    "strikethrough_s",
    "summarize",
    "system_update_alt",
    "tab",
    "tab_close",
    "table_chart",
    "text_fields",
    "title",
    "toc",
    "today",
    "tour",
    "translate",
    "tune",
    "unfold_less",
    "unfold_more",
    "vertical_split",
    "visibility",
    "visibility_off",
    "warning",
    "web_asset",
    "work",
    "zoom_in",
    "zoom_out",
]


def extract_gsub_maps(font: TTFont) -> tuple[dict[str, str], dict[str, str]]:
    """Return (ligature_name -> target_glyph, base_glyph -> fill_glyph)."""
    cmap = font.getBestCmap() or {}
    rev_ascii: dict[str, str] = {}
    for cp, glyph in cmap.items():
        if 32 <= cp < 127:
            rev_ascii[glyph] = chr(cp)

    ligatures: dict[str, str] = {}
    single_subst: dict[str, str] = {}

    gsub = font["GSUB"].table
    for lookup in gsub.LookupList.Lookup:
        for st in lookup.SubTable:
            real = st.ExtSubTable if lookup.LookupType == 7 else st
            if hasattr(real, "ligatures"):
                for first_glyph, lig_list in real.ligatures.items():
                    first_ch = rev_ascii.get(first_glyph)
                    if first_ch is None:
                        continue
                    for lig in lig_list:
                        parts = [first_ch]
                        ok = True
                        for comp in lig.Component:
                            ch = rev_ascii.get(comp)
                            if ch is None:
                                ok = False
                                break
                            parts.append(ch)
                        if ok:
                            ligatures["".join(parts)] = lig.LigGlyph
            elif hasattr(real, "mapping"):
                for src, dst in real.mapping.items():
                    single_subst[src] = dst

    return ligatures, single_subst


def main() -> int:
    if not SRC_FONT.exists():
        print(f"ERROR: Source font not found at {SRC_FONT}", file=sys.stderr)
        return 1

    src_size = SRC_FONT.stat().st_size
    font = TTFont(str(SRC_FONT))
    cmap = font.getBestCmap() or {}
    ligatures, single_subst = extract_gsub_maps(font)

    # Verify every requested icon exists in the source font's GSUB table.
    missing = [name for name in ICONS if name not in ligatures]
    if missing:
        print(f"ERROR: Icons missing from source font: {missing}", file=sys.stderr)
        return 1

    # Build the exact set of glyphs & unicodes to keep.
    # 1. All ASCII chars appearing in any icon name (a-z, 0-9, _).
    ascii_chars = sorted(set("".join(ICONS)))
    unicodes: set[int] = {ord(ch) for ch in ascii_chars}
    glyphs: set[str] = {".notdef"}
    for ch in ascii_chars:
        g = cmap.get(ord(ch))
        if g is None:
            print(f"ERROR: ASCII character {ch!r} missing from cmap", file=sys.stderr)
            return 1
        glyphs.add(g)

    # 2. Target glyph (and FILL alternate, plus any PUA codepoint) for each icon.
    rev_cmap: dict[str, list[int]] = {}
    for cp, g in cmap.items():
        rev_cmap.setdefault(g, []).append(cp)

    expected_fills: set[str] = set()
    for name in ICONS:
        target = ligatures[name]
        glyphs.add(target)
        for cp in rev_cmap.get(target, []):
            unicodes.add(cp)
        fill_alt = single_subst.get(target)
        if fill_alt:
            glyphs.add(fill_alt)
            expected_fills.add(name)

    options = Options()
    options.flavor = "woff2"
    options.layout_features = ["*"]
    options.layout_closure = False
    options.notdef_outline = True
    options.name_IDs = ["*"]
    options.glyph_names = False

    subsetter = Subsetter(options=options)
    subsetter.populate(glyphs=glyphs, unicodes=unicodes)
    subsetter.subset(font)

    OUT_FONT.parent.mkdir(parents=True, exist_ok=True)
    font.save(str(OUT_FONT))
    out_size = OUT_FONT.stat().st_size

    # Verify the written subset font by reloading it from disk.
    verify = TTFont(str(OUT_FONT))
    axes = [a.axisTag for a in verify["fvar"].axes] if "fvar" in verify else []
    for required_axis in ("FILL", "GRAD", "opsz", "wght"):
        if required_axis not in axes:
            print(f"ERROR: Missing variation axis {required_axis} in subset font (found {axes})", file=sys.stderr)
            return 1

    out_ligs, out_single = extract_gsub_maps(verify)
    glyf = verify["glyf"]
    broken: list[str] = []
    missing_fills: list[str] = []
    for name in ICONS:
        g = out_ligs.get(name)
        if not g or g not in glyf:
            broken.append(name)
            continue
        glyph_obj = glyf[g]
        if glyph_obj.numberOfContours == 0:
            broken.append(f"{name} (empty outline)")
        if name in expected_fills and g not in out_single:
            missing_fills.append(name)

    if broken:
        print(f"ERROR: Broken icon ligatures in output font: {broken}", file=sys.stderr)
        return 1
    if missing_fills:
        print(f"ERROR: Missing FILL alternates in output font: {missing_fills}", file=sys.stderr)
        return 1

    saved = src_size - out_size
    pct = (saved / src_size) * 100
    print(f"Subset Material Symbols Outlined: {len(ICONS)} icons ({len(expected_fills)} with FILL alternates)")
    print(f"  Axes preserved : {', '.join(axes)}")
    print(f"  Before         : {src_size:,} bytes ({src_size / 1024:.1f} KB)")
    print(f"  After          : {out_size:,} bytes ({out_size / 1024:.1f} KB)")
    print(f"  Saved          : {saved:,} bytes ({pct:.2f}%)")
    print(f"  Verified       : all {len(ICONS)} ligatures resolve cleanly in {OUT_FONT.relative_to(REPO_ROOT)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
