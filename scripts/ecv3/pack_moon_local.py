#!/usr/bin/env python3
"""Source-direct Moon ECV3 v2 packer reading from `~/.cache/earth_connect_sources/`.

Produces Hilbert-ordered ECV3 packs (`moon-ecv3-p00.ecv3` .. `moon-ecv3-p47.ecv3`) directly
from the local lossless SLDEM2015 (60m int16) + LRO WAC (100m uint8) `.jxl` archive:

  1. Exact global pixel-center resampling with real cross-band overlap rows (`±104` rows for
     L4 DEM before destriping, cropped to `±64` rows -> `64->32->16->8->4` across L4..L0),
     eliminating `v1`'s `-30°` / `±15°` band-boundary seams (0.000 m boundary jump).
  2. Real `516×516` elevation patches (`GUTTER + 2 = 4 px` real margin on all 4 sides) fed
     into the 5×5 Gaussian derivative kernel so even the 2 px tile gutters have exact normals.
  3. Seamless symmetric 512-pt Makhoul DCT-II/DST-II Bounded Riesz (`ECV3_FLAG_RIESZ_DCT = 8`)
     with closed-loop float16 parent gradients, `p99.95` scale floor, and `relief = 2.2`.
  4. Single-generation `avifenc` grayscale albedo (`L0..L3`, `--cicp 1/13/6 -r full`,
     `tune=ssim`, `enable-qm=1`, polar width reduction `256x512` / `128x512`, closed-loop
     decoded-parent leaf pruning) with zero `v1` re-encoding noise.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import gc
import math
import os
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

try:
    from .ecv3_format import (
        BODY_IDS,
        GUTTER,
        INNER,
        TILE_SIZE,
        decode_ecv3_key,
        ecv3_tile_key,
        strip_avif_header,
    )
    from .local_source_cache import DEFAULT_CACHE_DIR, LocalPlanetSource
    from .pack_planet_ecv3 import (
        BASE_COLS,
        BASE_ROWS,
        PACKS_PER_BAND,
        _destripe_block_f32,
        downsample_2x_i16,
        downsample_2x_u8,
    )
    from .repack_riesz_ecv3 import (
        BODY_RIESZ_CFG,
        BODY_RIESZ_RELIEF,
        encode_riesz_tile,
        grad_to_inner_normal,
        parse_ecv3,
        write_ecv3_hilbert,
    )
    from .repack_v2_ecv3 import (
        TPL_IDS,
        extract_parent_quadrant,
        height_to_normal,
        pack_key,
        pack_lat_mid,
        target_width_for_lat,
        upload_r2_wrangler,
    )
except ImportError:
    from ecv3_format import (
        BODY_IDS,
        GUTTER,
        INNER,
        TILE_SIZE,
        decode_ecv3_key,
        ecv3_tile_key,
        strip_avif_header,
    )
    from local_source_cache import DEFAULT_CACHE_DIR, LocalPlanetSource
    from pack_planet_ecv3 import (
        BASE_COLS,
        BASE_ROWS,
        PACKS_PER_BAND,
        _destripe_block_f32,
        downsample_2x_i16,
        downsample_2x_u8,
    )
    from repack_riesz_ecv3 import (
        BODY_RIESZ_CFG,
        BODY_RIESZ_RELIEF,
        encode_riesz_tile,
        grad_to_inner_normal,
        parse_ecv3,
        write_ecv3_hilbert,
    )
    from repack_v2_ecv3 import (
        TPL_IDS,
        extract_parent_quadrant,
        height_to_normal,
        pack_key,
        pack_lat_mid,
        target_width_for_lat,
        upload_r2_wrangler,
    )

MOON_RADIUS_M = 1_737_400.0
MOON_LEVEL_COUNT = 5
MOON_ALBEDO_MAX_LV = 3  # L0..L3 (192x96 tiles, ~112 m/px)
MOON_DEM_MAX_LV = 4  # L0..L4 (384x192 tiles, ~56 m/px within ±60°, SLDEM2015)
MOON_POLAR_DEM_MAX_LV = 3  # L0..L3 (192x96 tiles, ~112 m/px on ±60°..±90°, LOLA LDEM 118m)
MOON_DEM_BANDS = range(2, 10)  # +60° .. -60° => packs 8..39 (SLDEM2015)
DESTRIPE_MARGIN_Y = 40  # Extra real vertical rows above/below pad_y for ry=20 destriper


def encode_mono_avif_ssim(
    u8: np.ndarray,
    q: int,
    speed: int = 6,
    decode: bool = False,
) -> tuple[bytes, bytes, int, int, np.ndarray | None]:
    """Encode 8-bit full-range grayscale tile via `avifenc` with `tune=ssim` and `enable-qm=1`."""
    h, w = u8.shape
    with tempfile.TemporaryDirectory() as td:
        p_in = f"{td}/v.y4m"
        p_out = f"{td}/v.avif"
        p_dec = f"{td}/d.y4m"
        with open(p_in, "wb") as f:
            f.write(f"YUV4MPEG2 W{w} H{h} F1:1 Ip Cmono XCOLORRANGE=FULL\nFRAME\n".encode("ascii"))
            f.write(np.ascontiguousarray(u8).tobytes())
        subprocess.run(
            [
                "avifenc",
                "-c",
                "aom",
                "-q",
                str(q),
                "-s",
                str(speed),
                "-j",
                "1",
                "--cicp",
                "1/13/6",
                "-r",
                "full",
                "-a",
                "tune=ssim",
                "-a",
                "enable-qm=1",
                p_in,
                p_out,
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        avif_b = Path(p_out).read_bytes()
        dec_u8: np.ndarray | None = None
        if decode:
            subprocess.run(
                ["avifdec", "-j", "1", p_out, p_dec],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            raw = Path(p_dec).read_bytes()
            off = raw.find(b"FRAME\n") + 6
            dec_u8 = np.frombuffer(raw[off : off + h * w], dtype=np.uint8).reshape(h, w).copy()
    tpl_b, obu_b, iloc_off, mdat_off = strip_avif_header(avif_b)
    return tpl_b, obu_b, iloc_off, mdat_off, dec_u8


def _extract_patch_wrap(band: np.ndarray, tx: int, lty: int, pad_y: int, margin: int) -> np.ndarray:
    """Extract `(INNER + 2*margin) x (INNER + 2*margin)` patch with periodic horizontal wrap."""
    bh, bw = band.shape
    sz = INNER + 2 * margin
    x0 = tx * INNER - margin
    y0 = pad_y + lty * INNER - margin
    ys = np.clip(np.arange(y0, y0 + sz), 0, bh - 1)
    if 0 <= x0 and x0 + sz <= bw:
        return band[ys, x0 : x0 + sz]
    xs = np.arange(x0, x0 + sz) % bw
    return band[np.ix_(ys, xs)]


def _build_seamless_mips(
    fine: np.ndarray,
    fine_pad: int,
    max_lv: int,
    downsample_fn: Any,
) -> dict[int, tuple[np.ndarray, int]]:
    """Downsample the full padded band so real cross-band gutters halve cleanly at every mip."""
    mips: dict[int, tuple[np.ndarray, int]] = {max_lv: (fine, fine_pad)}
    for lv in range(max_lv - 1, -1, -1):
        src, src_pad = mips[lv + 1]
        sh, sw = src.shape
        mips[lv] = (downsample_fn(src, sh // 2, sw // 2), src_pad // 2)
    return mips


def height516_to_grad512(h_516: np.ndarray, dx_m: float, dy_m: float, relief: float) -> tuple[np.ndarray, np.ndarray]:
    """Compute exact 512x512 5x5 Gaussian gradients from a real 516x516 height patch (zero edge clamp)."""
    n = height_to_normal(h_516.astype(np.float32, copy=False), dx_m, dy_m, relief)
    inv_z = 1.0 / np.maximum(n[:, :, 2], 0.05)
    gx = np.clip(n[:, :, 0] * inv_z, -64.0, 64.0).astype(np.float32)
    gy = np.clip(n[:, :, 1] * inv_z, -64.0, 64.0).astype(np.float32)
    return gx, gy


def _encode_albedo_tile(
    tkey: int,
    quarter: int,
    lvl: int,
    tx: int,
    ty: int,
    tile: np.ndarray,
    parent_dec: np.ndarray | None,
    w_lat: int,
    is_leaf: bool,
    vis_q_base: int,
    vis_q_leaf_min: int,
    speed: int,
) -> tuple[int, int, dict[str, Any] | None, np.ndarray | None]:
    if int(tile.max()) == 0:
        return tkey, quarter, None, None

    rms = 12.0
    if is_leaf and parent_dec is not None:
        up = extract_parent_quadrant(parent_dec, tx, ty)
        diff = np.abs(tile[GUTTER:-GUTTER, GUTTER:-GUTTER].astype(np.float32) - up[GUTTER:-GUTTER, GUTTER:-GUTTER])
        rms = float(np.sqrt(np.mean(diff * diff)))
        p99 = float(np.percentile(diff, 99))
        if rms < 2.4 and p99 < 9.5:
            return tkey, quarter, None, None

    if lvl == 0:
        q = vis_q_base + 2
    elif not is_leaf:
        q = vis_q_base
    else:
        q = int(round(vis_q_leaf_min + float(np.clip((rms - 2.4) / 10.0, 0.0, 1.0)) * (vis_q_base - vis_q_leaf_min)))

    enc_img = (
        np.asarray(Image.fromarray(tile, mode="L").resize((w_lat, TILE_SIZE), Image.Resampling.BOX))
        if w_lat < TILE_SIZE
        else tile
    )
    need_dec = not is_leaf
    tpl_b, obu_b, iloc_off, mdat_off, dec_u8 = encode_mono_avif_ssim(enc_img, q, speed=speed, decode=need_dec)
    tpl_id = TPL_IDS[("gray", w_lat, TILE_SIZE)]
    rec = {"tpl_id": tpl_id, "tpl": (tpl_b, iloc_off, mdat_off), "obu": obu_b, "q": q}

    dec_512: np.ndarray | None = None
    if need_dec:
        assert dec_u8 is not None
        dec_512 = (
            np.asarray(Image.fromarray(dec_u8, mode="L").resize((TILE_SIZE, TILE_SIZE), Image.Resampling.BICUBIC))
            if w_lat < TILE_SIZE
            else dec_u8
        )
    return tkey, quarter, rec, dec_512


def _scale_u8_preserve_zero(arr: np.ndarray, gain: float) -> np.ndarray:
    if abs(gain - 1.0) <= 1e-4:
        return arr
    out = np.clip(np.rint(arr.astype(np.float32) * gain), 0.0, 255.0).astype(np.uint8)
    out[arr == 0] = 0
    return out


def _inpaint_psr_block(scaled_u8: np.ndarray, raw_u8: np.ndarray, lo: float = 4.0, hi: float = 22.0) -> np.ndarray:
    """Soft-feathered pull-push pyramid fill for permanently shadowed polar crater floors (raw <= hi)."""
    t = np.clip((raw_u8.astype(np.float32) - lo) / (hi - lo), 0.0, 1.0)
    wt0 = t * t * (3.0 - 2.0 * t)
    p = np.pad(wt0, 2, mode="edge")
    wt = np.minimum.reduce(
        [
            p[2:-2, 2:-2],
            p[1:-3, 2:-2],
            p[3:-1, 2:-2],
            p[2:-2, 1:-3],
            p[2:-2, 3:-1],
            p[0:-4, 2:-2],
            p[4:, 2:-2],
            p[2:-2, 0:-4],
            p[2:-2, 4:],
        ]
    )
    if float(wt.min()) >= 0.999:
        return scaled_u8
    val = scaled_u8.astype(np.float32) * wt
    pyr = [(val, wt)]
    for _ in range(9):
        v, w = pyr[-1]
        h, ww = v.shape
        if h <= 4 or ww <= 4:
            break
        nh, nw = max(2, h // 2), max(2, ww // 2)
        v2 = np.asarray(Image.fromarray(v, mode="F").resize((nw, nh), Image.Resampling.BOX), dtype=np.float32)
        w2 = np.asarray(Image.fromarray(w, mode="F").resize((nw, nh), Image.Resampling.BOX), dtype=np.float32)
        pyr.append((v2, w2))
    v, w = pyr[-1]
    sunlit = scaled_u8[raw_u8 >= hi]
    fallback = float(sunlit.mean()) if sunlit.size else 90.0
    cur = np.where(w > 1e-4, v / np.maximum(w, 1e-4), fallback)
    for lv in range(len(pyr) - 2, -1, -1):
        v_hi, w_hi = pyr[lv]
        h, ww = v_hi.shape
        up = np.asarray(Image.fromarray(cur, mode="F").resize((ww, h), Image.Resampling.BILINEAR), dtype=np.float32)
        cur = v_hi + (1.0 - w_hi) * up
    return np.clip(np.rint(cur), 0.0, 255.0).astype(np.uint8)


def _inpaint_polar_psr_band(scaled_u8: np.ndarray, raw_u8: np.ndarray, threads: int = 8) -> np.ndarray:
    """Inpaint permanently shadowed black regions across a full-longitude polar band with periodic wrap."""
    if not bool((raw_u8 < 22).any()):
        return scaled_u8
    _, width = scaled_u8.shape
    out = np.empty_like(scaled_u8)
    chunk_w = 4096
    halo = 256

    def do_chunk(x0: int) -> None:
        x1 = min(width, x0 + chunk_w)
        xs = np.arange(x0 - halo, x1 + halo) % width
        filled = _inpaint_psr_block(scaled_u8[:, xs], raw_u8[:, xs])
        out[:, x0:x1] = filled[:, halo : halo + (x1 - x0)]

    with concurrent.futures.ThreadPoolExecutor(max_workers=threads) as ex:
        list(ex.map(do_chunk, range(0, width, chunk_w)))
    return out


def _read_blended_albedo_band(
    alb_emp_src: LocalPlanetSource | None,
    alb_fb_src: LocalPlanetSource,
    band_idx: int,
    gy_start: int,
    dst_h: int,
    full_w: int,
    full_h: int,
    threads: int,
    emp_gain: float = 1.25,
    fb_gain: float = 1.8,
) -> np.ndarray:
    """Load WAC_EMP_643NM inside ±60° with smooth 58.5°..60.0° crossfade & PSR-inpainted June 2013 v3 poles."""
    if alb_emp_src is None or band_idx not in MOON_DEM_BANDS:
        fb_raw = alb_fb_src.read_resampled_band(
            gy_start=gy_start,
            dst_h=dst_h,
            dst_w=full_w,
            full_h=full_h,
            is_dem=False,
            threads=threads,
        )
        fb = _scale_u8_preserve_zero(fb_raw, fb_gain)
        if band_idx not in MOON_DEM_BANDS:
            fb = _inpaint_polar_psr_band(fb, fb_raw, threads=min(threads, 8))
        return fb

    emp = alb_emp_src.read_resampled_band(
        gy_start=gy_start,
        dst_h=dst_h,
        dst_w=full_w,
        full_h=full_h,
        is_dem=False,
        threads=threads,
    )
    emp = _scale_u8_preserve_zero(emp, emp_gain)

    # Only read fallback v3 if we're on a ±60° boundary band (2 or 9) OR if any pixel is 0 (nodata).
    need_blend = band_idx in (2, 9)
    has_zeros = bool((emp == 0).any())
    if not need_blend and not has_zeros:
        return emp

    fb = alb_fb_src.read_resampled_band(
        gy_start=gy_start,
        dst_h=dst_h,
        dst_w=full_w,
        full_h=full_h,
        is_dem=False,
        threads=threads,
    )
    fb = _scale_u8_preserve_zero(fb, fb_gain)
    if has_zeros:
        zero_m = emp == 0
        emp[zero_m] = fb[zero_m]
    if need_blend:
        gy = np.arange(gy_start, gy_start + dst_h, dtype=np.float32)
        alat = np.abs(90.0 - (gy + 0.5) * (180.0 / full_h))
        t = np.clip((60.0 - alat) / 1.5, 0.0, 1.0)
        w_emp = (t * t * (3.0 - 2.0 * t))[:, None]
        if (w_emp < 0.999).any():
            rows = np.where(w_emp[:, 0] < 0.999)[0]
            blended = emp[rows].astype(np.float32) * w_emp[rows] + fb[rows].astype(np.float32) * (1.0 - w_emp[rows])
            emp[rows] = np.clip(np.rint(blended), 0.0, 255.0).astype(np.uint8)
    del fb
    return emp


def _pack_albedo_band(
    alb_emp_src: LocalPlanetSource | None,
    alb_fb_src: LocalPlanetSource,
    band_idx: int,
    w_lat: int,
    vis_q_base: int,
    vis_q_leaf_min: int,
    speed: int,
    workers: int,
    templates_by_q: list[dict[int, tuple[bytes, int, int]]],
    tiles_by_q: list[list[tuple[int, bytes, int, int, int, int, int]]],
    only_quarters: set[int] | None = None,
    emp_gain: float = 1.25,
    fb_gain: float = 1.8,
) -> tuple[int, int, int]:
    t0 = time.perf_counter()
    max_lv = MOON_ALBEDO_MAX_LV
    rows_b = 1 << max_lv
    full_w = (BASE_COLS << max_lv) * INNER
    full_h = (BASE_ROWS << max_lv) * INNER
    pad_y = GUTTER << max_lv  # 16 -> halves cleanly 16->8->4->2
    core_h = rows_b * INNER
    gy_start = band_idx * core_h - pad_y

    alb_fine = _read_blended_albedo_band(
        alb_emp_src,
        alb_fb_src,
        band_idx,
        gy_start,
        core_h + 2 * pad_y,
        full_w,
        full_h,
        threads=min(workers, 12),
        emp_gain=emp_gain,
        fb_gain=fb_gain,
    )
    mips = _build_seamless_mips(alb_fine, pad_y, max_lv, downsample_2x_u8)
    del alb_fine
    t_prep = time.perf_counter() - t0

    prev_dec: dict[tuple[int, int], np.ndarray] = {}
    kept, pruned, tot_bytes = 0, 0, 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        for lv in range(max_lv + 1):
            band_arr, pt = mips.pop(lv)
            rb, cg = 1 << lv, BASE_COLS << lv
            q_cols = cg // PACKS_PER_BAND
            is_leaf = lv == max_lv
            cur_dec: dict[tuple[int, int], np.ndarray] = {}

            futs = []
            for lty in range(rb):
                ty = band_idx * rb + lty
                for tx in range(cg):
                    quarter = min(PACKS_PER_BAND - 1, tx // q_cols)
                    if only_quarters is not None and quarter not in only_quarters:
                        continue
                    tkey = ecv3_tile_key(0, lv, tx, ty)
                    tile = _extract_patch_wrap(band_arr, tx, lty, pt, GUTTER)
                    p_dec = prev_dec.get((tx >> 1, ty >> 1)) if lv > 0 else None
                    futs.append(
                        ex.submit(
                            _encode_albedo_tile,
                            tkey,
                            quarter,
                            lv,
                            tx,
                            ty,
                            tile,
                            p_dec,
                            w_lat,
                            is_leaf,
                            vis_q_base,
                            vis_q_leaf_min,
                            speed,
                        )
                    )
            for fut in concurrent.futures.as_completed(futs):
                tkey, quarter, rec, dec_512 = fut.result()
                if rec is None:
                    pruned += 1
                    continue
                kept += 1
                tot_bytes += len(rec["obu"])
                templates_by_q[quarter].setdefault(rec["tpl_id"], rec["tpl"])
                tiles_by_q[quarter].append((tkey, rec["obu"], rec["tpl_id"], 0, rec["q"], 0, 0))
                if dec_512 is not None:
                    ty_k = (tkey >> 10) & 0x3FF
                    tx_k = tkey & 0x3FF
                    cur_dec[(tx_k, ty_k)] = dec_512
            prev_dec = cur_dec
            del band_arr
    gc.collect()
    print(
        f"  [albedo] prep={t_prep:.1f}s | {kept} kept, {pruned} pruned | "
        f"{tot_bytes / 1e6:.2f} MB in {time.perf_counter() - t0:.1f}s",
        flush=True,
    )
    return kept, pruned, tot_bytes


def _encode_dem_tile_from_patch(
    tkey: int,
    quarter: int,
    h_516: np.ndarray,
    dx_m: float,
    dy_m: float,
    parent_grad: tuple[np.ndarray, np.ndarray] | None,
    is_leaf: bool,
    w_lat: int,
    speed: int,
) -> tuple[int, int, dict[str, Any] | None, tuple[np.ndarray, np.ndarray] | None]:
    gx_gt, gy_gt = height516_to_grad512(h_516, dx_m, dy_m, BODY_RIESZ_RELIEF["moon"])
    gt_n = grad_to_inner_normal(gx_gt, gy_gt)
    tk, rec, p_out, _ = encode_riesz_tile(
        "moon",
        tkey,
        gx_gt,
        gy_gt,
        gt_n,
        dx_m,
        dy_m,
        parent_grad,
        is_leaf,
        w_lat,
        speed,
    )
    return tk, quarter, rec, p_out


def _destripe_dem_band_fast(band_i16: np.ndarray, scale_m: float, threads: int = 12) -> np.ndarray:
    """Bit-identical 2-scale LOLA notch destriper using L3-cache-friendly 512-col tiles (~2.2x faster)."""
    _, width = band_i16.shape
    out = np.empty_like(band_i16)
    hx = 12
    col_step = 512
    inv_scale = 1.0 / scale_m

    def do_chunk(x0: int) -> None:
        x1 = min(width, x0 + col_step)
        xs = np.arange(x0 - hx, x1 + hx) % width
        sub = band_i16[:, xs].astype(np.float32) * scale_m
        sub = _destripe_block_f32(sub, rx=6, ry=20, clamp_m=18.0)
        sub = _destripe_block_f32(sub, rx=3, ry=12, clamp_m=10.0)
        core = sub[:, hx : hx + (x1 - x0)] * inv_scale
        np.rint(core, out=core)
        np.clip(core, -32760.0, 32767.0, out=core)
        out[:, x0:x1] = core.astype(np.int16)

    with concurrent.futures.ThreadPoolExecutor(max_workers=threads) as ex:
        list(ex.map(do_chunk, range(0, width, col_step)))
    return out


def _prepare_dem_mips(
    dem_src: LocalPlanetSource,
    band_idx: int,
    max_lv: int,
    destripe: bool,
    workers: int,
) -> dict[int, tuple[np.ndarray, int]]:
    t0 = time.perf_counter()
    full_w = (BASE_COLS << max_lv) * INNER
    full_h = (BASE_ROWS << max_lv) * INNER
    pad_y = (GUTTER + 2) << max_lv  # 64 for L4, 32 for L3 -> halves cleanly to 4 at L0
    extra_y = DESTRIPE_MARGIN_Y if destripe else 0
    core_h = (1 << max_lv) * INNER
    gy_start = band_idx * core_h - (pad_y + extra_y)

    dem_fine = dem_src.read_resampled_band(
        gy_start=gy_start,
        dst_h=core_h + 2 * (pad_y + extra_y),
        dst_w=full_w,
        full_h=full_h,
        is_dem=True,
        threads=min(workers, 12),
    )
    t_res = time.perf_counter() - t0

    scale_m = float(dem_src.scale_m or 0.5)
    if destripe:
        t_ds = time.perf_counter()
        dem_clean = _destripe_dem_band_fast(dem_fine, scale_m, threads=min(workers, 12))
        del dem_fine
        dem_fine = dem_clean[extra_y : extra_y + core_h + 2 * pad_y].copy()
        del dem_clean
        gc.collect()
        ds_msg = f"destripe={time.perf_counter() - t_ds:.1f}s"
    else:
        ds_msg = "destripe=off"

    mips = _build_seamless_mips(dem_fine, pad_y, max_lv, downsample_2x_i16)
    del dem_fine
    gc.collect()
    print(f"  [dem] prep={t_res:.1f}s ({ds_msg}) -> encoding L0..L{max_lv} DCT-Riesz...", flush=True)
    return mips


def _pack_dem_band(
    dem_src: LocalPlanetSource | None,
    polar_dem_src: LocalPlanetSource | None,
    band_idx: int,
    w_lat: int,
    destripe: bool,
    speed: int,
    workers: int,
    templates_by_q: list[dict[int, tuple[bytes, int, int]]],
    tiles_by_q: list[list[tuple[int, bytes, int, int, int, int, int]]],
    only_quarters: set[int] | None = None,
) -> tuple[int, int, int, int]:
    is_polar = band_idx not in MOON_DEM_BANDS
    src = polar_dem_src if is_polar else dem_src
    if src is None:
        return 0, 0, 0, 0

    t0 = time.perf_counter()
    max_lv = MOON_POLAR_DEM_MAX_LV if is_polar else MOON_DEM_MAX_LV
    use_destripe = destripe and not is_polar
    scale_m = float(src.scale_m or 0.5)
    mips = _prepare_dem_mips(src, band_idx, max_lv, use_destripe, workers)

    prev_grads: dict[int, tuple[np.ndarray, np.ndarray]] = {}
    kept, pruned, half_cnt, tot_bytes = 0, 0, 0, 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        for lv in range(max_lv + 1):
            band_arr, pt = mips.pop(lv)
            rb, cg = 1 << lv, BASE_COLS << lv
            rows_g = BASE_ROWS << lv
            q_cols = cg // PACKS_PER_BAND
            is_leaf = lv == max_lv
            dy_m = max(MOON_RADIUS_M * (math.pi / (rows_g * INNER)), 1.0)
            cur_grads: dict[int, tuple[np.ndarray, np.ndarray]] = {}

            futs = []
            for lty in range(rb):
                ty = band_idx * rb + lty
                lat_mid = math.pi * 0.5 - ((ty + 0.5) * math.pi) / rows_g
                dx_m = max(MOON_RADIUS_M * max(math.cos(lat_mid), 0.02) * (2.0 * math.pi / (cg * INNER)), 1.0)
                for tx in range(cg):
                    quarter = min(PACKS_PER_BAND - 1, tx // q_cols)
                    if only_quarters is not None and quarter not in only_quarters:
                        continue
                    tkey = ecv3_tile_key(1, lv, tx, ty)
                    p_key = ecv3_tile_key(1, lv - 1, tx >> 1, ty >> 1) if lv > 0 else -1
                    h_516 = _extract_patch_wrap(band_arr, tx, lty, pt, GUTTER + 2).astype(np.float32) * scale_m
                    futs.append(
                        ex.submit(
                            _encode_dem_tile_from_patch,
                            tkey,
                            quarter,
                            h_516,
                            dx_m,
                            dy_m,
                            prev_grads.get(p_key),
                            is_leaf,
                            w_lat,
                            speed,
                        )
                    )
            lv_kept = lv_pruned = lv_bytes = 0
            for fut in concurrent.futures.as_completed(futs):
                tkey, quarter, rec, p_out = fut.result()
                if rec is None:
                    pruned += 1
                    lv_pruned += 1
                    continue
                kept += 1
                lv_kept += 1
                if rec["h"] == 256:
                    half_cnt += 1
                lv_bytes += len(rec["obu"])
                tot_bytes += len(rec["obu"])
                templates_by_q[quarter].setdefault(rec["tpl_id"], rec["tpl"])
                tiles_by_q[quarter].append((tkey, rec["obu"], rec["tpl_id"], 0, rec["q"], rec["flags"], rec["aux"]))
                if p_out is not None:
                    cur_grads[tkey] = p_out
            prev_grads = cur_grads
            del band_arr
            print(
                f"    L{lv}: {lv_kept:4d} kept, {lv_pruned:4d} pruned | {lv_bytes / 1e6:5.2f} MB",
                flush=True,
            )
    gc.collect()
    print(
        f"  [dem] total: {kept} kept ({half_cnt} half), {pruned} pruned | "
        f"{tot_bytes / 1e6:.2f} MB in {time.perf_counter() - t0:.1f}s",
        flush=True,
    )
    return kept, pruned, half_cnt, tot_bytes


def _copy_dem_from_existing(
    reuse_dir: Path,
    dst_namespace: str,
    band_idx: int,
    templates_by_q: list[dict[int, tuple[bytes, int, int]]],
    tiles_by_q: list[list[tuple[int, bytes, int, int, int, int, int]]],
    only_quarters: set[int] | None = None,
) -> int:
    """Copy already-built DCT-Riesz DEM tiles & templates verbatim from existing local ECV3 packs."""
    copied = 0
    for q_idx in range(PACKS_PER_BAND):
        if only_quarters is not None and q_idx not in only_quarters:
            continue
        pid = band_idx * PACKS_PER_BAND + q_idx
        src_p = reuse_dir / pack_key(dst_namespace, "moon", pid)
        parsed = parse_ecv3(src_p.read_bytes())
        for tkey, (payload, tid, grain, qual, flags, aux) in parsed["entries"].items():
            if decode_ecv3_key(tkey)[0] == 1:
                templates_by_q[q_idx].setdefault(tid, parsed["templates"][tid])
                tiles_by_q[q_idx].append((tkey, payload, tid, grain, qual, flags, aux))
                copied += 1
    if copied:
        print(f"  [dem] copied {copied} existing DCT-Riesz tiles verbatim from {reuse_dir}", flush=True)
    return copied


def pack_moon_band(
    band_idx: int,
    alb_emp_src: LocalPlanetSource | None,
    alb_fb_src: LocalPlanetSource,
    dem_src: LocalPlanetSource | None,
    polar_dem_src: LocalPlanetSource | None,
    out_dir: Path,
    *,
    dst_namespace: str,
    vis_q_base: int,
    vis_q_leaf_min: int,
    emp_gain: float,
    fb_gain: float,
    destripe: bool,
    speed: int,
    workers: int,
    upload: bool,
    cdn_dir: Path,
    only_quarters: set[int] | None = None,
    reuse_dem_dir: Path | None = None,
) -> list[dict[str, Any]]:
    t_band = time.perf_counter()
    lat_top = 90.0 - band_idx * (180.0 / BASE_ROWS)
    lat_bot = 90.0 - (band_idx + 1) * (180.0 / BASE_ROWS)
    w_lat = target_width_for_lat(pack_lat_mid("moon", band_idx * PACKS_PER_BAND))
    print(
        f"\n=== [moon band {band_idx:02d}/11] lat {lat_top:+.1f}°..{lat_bot:+.1f}° "
        f"(packs p{band_idx * 4:02d}..p{band_idx * 4 + 3:02d}, w_lat={w_lat}) ===",
        flush=True,
    )

    templates_by_q: list[dict[int, tuple[bytes, int, int]]] = [{} for _ in range(PACKS_PER_BAND)]
    tiles_by_q: list[list[tuple[int, bytes, int, int, int, int, int]]] = [[] for _ in range(PACKS_PER_BAND)]

    _pack_albedo_band(
        alb_emp_src,
        alb_fb_src,
        band_idx,
        w_lat,
        vis_q_base,
        vis_q_leaf_min,
        speed,
        workers,
        templates_by_q,
        tiles_by_q,
        only_quarters,
        emp_gain=emp_gain,
        fb_gain=fb_gain,
    )
    if reuse_dem_dir is not None and band_idx in MOON_DEM_BANDS:
        _copy_dem_from_existing(reuse_dem_dir, dst_namespace, band_idx, templates_by_q, tiles_by_q, only_quarters)
    else:
        _pack_dem_band(
            dem_src,
            polar_dem_src,
            band_idx,
            w_lat,
            destripe,
            speed,
            workers,
            templates_by_q,
            tiles_by_q,
            only_quarters,
        )

    results: list[dict[str, Any]] = []
    for q_idx in range(PACKS_PER_BAND):
        if only_quarters is not None and q_idx not in only_quarters:
            continue
        pid = band_idx * PACKS_PER_BAND + q_idx
        key = pack_key(dst_namespace, "moon", pid)
        out_path = out_dir / key
        meta_hdr = {
            "body_id": BODY_IDS["moon"],
            "pack_id": pid,
            "tile_size": TILE_SIZE,
            "gutter": GUTTER,
            "base_cols": BASE_COLS,
            "base_rows": BASE_ROWS,
            "level_count": MOON_LEVEL_COUNT,
        }
        sz = write_ecv3_hilbert(out_path, meta_hdr, templates_by_q[q_idx], tiles_by_q[q_idx])
        if upload:
            upload_r2_wrangler(key, out_path.resolve(), cdn_dir)
        print(
            f"  Wrote {out_path.name}: {sz / 1e6:.2f} MB ({len(tiles_by_q[q_idx])} tiles, "
            f"{len(templates_by_q[q_idx])} tpls){' [UPLOADED]' if upload else ''}",
            flush=True,
        )
        results.append({"pack_id": pid, "path": str(out_path), "bytes": sz, "tiles": len(tiles_by_q[q_idx])})

    print(f"=== [moon band {band_idx:02d}] done in {time.perf_counter() - t_band:.1f}s ===", flush=True)
    return results


def _parse_args() -> argparse.Namespace:
    ap = argparse.ArgumentParser(description="Source-direct Moon ECV3 v2 packer (local lossless JXL archive).")
    ap.add_argument("--cache-dir", type=Path, default=DEFAULT_CACHE_DIR)
    ap.add_argument("--out-dir", type=Path, default=Path("temp/ecv3-moon-local"))
    ap.add_argument("--dst-namespace", type=str, default="ecv3-v2")
    ap.add_argument("--bands", type=str, default="", help="Comma-separated band indices 0..11")
    ap.add_argument("--packs", type=str, default="", help="Comma-separated pack IDs 0..47 (runs their bands)")
    ap.add_argument("--vis-q", type=int, default=44, help="Base albedo AVIF quality (L1..L2; L0 uses +2)")
    ap.add_argument("--vis-q-leaf-min", type=int, default=40, help="Min adaptive leaf albedo quality")
    ap.add_argument(
        "--albedo-mode",
        choices=["emp+v3", "v3", "v1"],
        default="emp+v3",
        help="Albedo source: emp+v3 (WAC_EMP ±60° + June2013 v3 fallback), v3 (June2013 v3), or v1 (legacy 2011)",
    )
    ap.add_argument("--emp-gain", type=float, default=1.25, help="Linear gain applied to WAC_EMP uint8 values")
    ap.add_argument(
        "--fb-gain",
        type=float,
        default=None,
        help="Linear gain applied to fallback albedo (default 1.8 for v3, 1.0 for v1)",
    )
    ap.add_argument(
        "--reuse-dem-dir",
        type=Path,
        default=None,
        help="Copy existing DCT-Riesz DEM tiles verbatim from this local output dir (skip DEM rebuild)",
    )
    ap.add_argument("--q-parent", type=int, default=None, help="Override DCT-Riesz q_parent")
    ap.add_argument("--q-leaf", type=int, default=None, help="Override DCT-Riesz q_leaf")
    ap.add_argument("--q-half", type=int, default=None, help="Override DCT-Riesz q_half")
    ap.add_argument("--speed", type=int, default=6, help="AV1 encoder speed (default 6)")
    ap.add_argument("--no-destripe", action="store_true", help="Disable 2-scale LOLA notch destriper")
    ap.add_argument("--workers", type=int, default=min(os.cpu_count() or 8, 16))
    ap.add_argument("--upload", action="store_true", help="Upload built packs to R2 via wrangler")
    ap.add_argument("--skip-existing", action="store_true", help="Skip packs whose output file already exists locally")
    ap.add_argument("--cdn-dir", type=Path, default=Path("cdn"))
    return ap.parse_args()


def main() -> None:
    args = _parse_args()

    if args.q_parent is not None:
        BODY_RIESZ_CFG["moon"]["q_parent"] = args.q_parent
    if args.q_leaf is not None:
        BODY_RIESZ_CFG["moon"]["q_leaf"] = args.q_leaf
    if args.q_half is not None:
        BODY_RIESZ_CFG["moon"]["q_half"] = args.q_half

    quarters_by_band: dict[int, set[int] | None] = {}
    if args.packs:
        for pid in (int(x.strip()) for x in args.packs.split(",") if x.strip()):
            b, q = divmod(pid, PACKS_PER_BAND)
            quarters_by_band.setdefault(b, set()).add(q)  # type: ignore[union-attr]
        band_list = sorted(quarters_by_band)
    elif args.bands:
        band_list = [int(x.strip()) for x in args.bands.split(",") if x.strip()]
        quarters_by_band = {b: None for b in band_list}
    else:
        band_list = list(range(BASE_ROWS))
        quarters_by_band = {b: None for b in band_list}

    if args.albedo_mode == "emp+v3":
        alb_emp_src: LocalPlanetSource | None = LocalPlanetSource(args.cache_dir, "moon_albedo_emp")
        alb_fb_src = LocalPlanetSource(args.cache_dir, "moon_albedo_v3")
    elif args.albedo_mode == "v3":
        alb_emp_src = None
        alb_fb_src = LocalPlanetSource(args.cache_dir, "moon_albedo_v3")
    else:
        alb_emp_src = None
        alb_fb_src = LocalPlanetSource(args.cache_dir, "moon_albedo")
    fb_gain = args.fb_gain if args.fb_gain is not None else (1.0 if args.albedo_mode == "v1" else 1.8)
    dem_src = None if args.reuse_dem_dir is not None else LocalPlanetSource(args.cache_dir, "moon_dem")
    polar_dem_src: LocalPlanetSource | None = None
    if any(b not in MOON_DEM_BANDS for b in band_list):
        try:
            polar_dem_src = LocalPlanetSource(args.cache_dir, "moon_dem_lola")
        except KeyError:
            polar_dem_src = None

    t0 = time.perf_counter()
    all_res: list[dict[str, Any]] = []
    for b in band_list:
        qs = quarters_by_band[b]
        if args.skip_existing:
            cand = list(range(PACKS_PER_BAND)) if qs is None else sorted(qs)
            rem = {q for q in cand if not (args.out_dir / pack_key(args.dst_namespace, "moon", b * 4 + q)).exists()}
            if not rem:
                print(f"[moon band {b:02d}] All packs exist locally — skipping.", flush=True)
                continue
            qs = rem
        all_res.extend(
            pack_moon_band(
                b,
                alb_emp_src,
                alb_fb_src,
                dem_src,
                polar_dem_src,
                args.out_dir,
                dst_namespace=args.dst_namespace,
                vis_q_base=args.vis_q,
                vis_q_leaf_min=args.vis_q_leaf_min,
                emp_gain=args.emp_gain,
                fb_gain=fb_gain,
                destripe=not args.no_destripe,
                speed=args.speed,
                workers=args.workers,
                upload=args.upload,
                cdn_dir=args.cdn_dir,
                only_quarters=qs,
                reuse_dem_dir=args.reuse_dem_dir,
            )
        )

    tot_mb = sum(r["bytes"] for r in all_res) / 1e6
    print(
        f"\nDONE moon: {len(all_res)} packs | {tot_mb:.2f} MB total in {(time.perf_counter() - t0) / 60:.1f} min",
        flush=True,
    )


if __name__ == "__main__":
    main()
