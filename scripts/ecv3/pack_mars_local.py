#!/usr/bin/env python3
"""Source-direct Mars ECV3 v2 packer reading from `~/.cache/earth_connect_sources/`.

Produces Hilbert-ordered ECV3 packs (`mars-ecv3-p00.ecv3` .. `mars-ecv3-p47.ecv3`) directly
from the local lossless Mars `.jxl` archive:

  1. Full-globe (`±90°`) 3-tier Mars detail albedo (`L0..L4`, ~109 m/px):
       - `±30°` (bands 4..7): Robbins Controlled MRO CTX 100 m optical (`mars_albedo_ctx`),
         with seamless nodata fallback and `28.5°..29.9°` Hermite crossfade to Controlled THEMIS v2.
       - `±30°..±65°` (bands 2,3,8,9 + lower half of 1,10): Controlled THEMIS Day IR 100 m v2
         (`mars_albedo`), with `63.5°..64.9°` Hermite crossfade to Global THEMIS v12.
       - `±65°..±90°` (bands 0,11 + upper half of 1,10): Global THEMIS Day IR 100 m v12
         (`mars_albedo_v12`), with smooth pull-push fill for any `0` nodata pixels.
  2. Full-globe (`±90°`) source-direct HRSC/MOLA Blend v2 DCT-Riesz DEM (`L0..L3`, ~219 m/px)
     with exact cross-band overlap gutters (`32 -> 16 -> 8 -> 4`), real `516x516` elevation
     patches into the 5x5 Gaussian derivative kernel, closed-loop float16 parent gradients,
     and `relief = 3.0`.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import gc
import math
import os
import time
from pathlib import Path
from typing import Any

import numpy as np

try:
    from .ecv3_format import BODY_IDS, GUTTER, INNER, TILE_SIZE, decode_ecv3_key, ecv3_tile_key
    from .local_source_cache import DEFAULT_CACHE_DIR, LocalPlanetSource
    from .pack_moon_local import (
        _build_seamless_mips,
        _encode_albedo_tile,
        _extract_patch_wrap,
        _inpaint_psr_block,
        height516_to_grad512,
    )
    from .pack_planet_ecv3 import BASE_COLS, BASE_ROWS, PACKS_PER_BAND, downsample_2x_i16, downsample_2x_u8
    from .repack_riesz_ecv3 import (
        BODY_RIESZ_CFG,
        BODY_RIESZ_RELIEF,
        encode_riesz_tile,
        grad_to_inner_normal,
        parse_ecv3,
        write_ecv3_hilbert,
    )
    from .repack_v2_ecv3 import pack_key, pack_lat_mid, target_width_for_lat, upload_r2_wrangler
except ImportError:
    from ecv3_format import BODY_IDS, GUTTER, INNER, TILE_SIZE, decode_ecv3_key, ecv3_tile_key
    from local_source_cache import DEFAULT_CACHE_DIR, LocalPlanetSource
    from pack_moon_local import (
        _build_seamless_mips,
        _encode_albedo_tile,
        _extract_patch_wrap,
        _inpaint_psr_block,
        height516_to_grad512,
    )
    from pack_planet_ecv3 import BASE_COLS, BASE_ROWS, PACKS_PER_BAND, downsample_2x_i16, downsample_2x_u8
    from repack_riesz_ecv3 import (
        BODY_RIESZ_CFG,
        BODY_RIESZ_RELIEF,
        encode_riesz_tile,
        grad_to_inner_normal,
        parse_ecv3,
        write_ecv3_hilbert,
    )
    from repack_v2_ecv3 import pack_key, pack_lat_mid, target_width_for_lat, upload_r2_wrangler

MARS_RADIUS_M = 3_389_500.0
MARS_LEVEL_COUNT = 5
MARS_ALBEDO_MAX_LV = 4  # L0..L4 (384x192 tiles, ~109 m/px)
MARS_DEM_MAX_LV = 3  # L0..L3 (192x96 tiles, ~219 m/px, HRSC/MOLA Blend v2)
MARS_CTX_BANDS = range(4, 8)  # +30°..-30° (Robbins Controlled CTX 100 m)
MARS_POLAR_BANDS = (0, 11)  # ±75°..±90° (pure THEMIS v12)
MARS_POLAR_TRANSITION_BANDS = (1, 10)  # ±60°..±75° (THEMIS v2 -> v12 at ±65°)


def _inpaint_nodata_band(arr_u8: np.ndarray, threads: int = 8) -> np.ndarray:
    """Smoothly fill exact zero (nodata) pixels across a full-longitude band with periodic wrap."""
    if not bool((arr_u8 == 0).any()):
        return arr_u8
    _, width = arr_u8.shape
    out = np.empty_like(arr_u8)
    chunk_w = 4096
    halo = 256

    def do_chunk(x0: int) -> None:
        x1 = min(width, x0 + chunk_w)
        core = arr_u8[:, x0:x1]
        if not bool((core == 0).any()):
            out[:, x0:x1] = core
            return
        xs = np.arange(x0 - halo, x1 + halo) % width
        blk = arr_u8[:, xs]
        filled = _inpaint_psr_block(blk, blk, lo=0.0, hi=4.0)
        out[:, x0:x1] = filled[:, halo : halo + (x1 - x0)]

    with concurrent.futures.ThreadPoolExecutor(max_workers=threads) as ex:
        list(ex.map(do_chunk, range(0, width, chunk_w)))
    return out


def _ctx_i16_to_u8(ctx_i16: np.ndarray, ctx_scale: float, ctx_gain: float, threads: int = 12) -> np.ndarray:
    """Convert calibrated int16 CTX DN (0 = nodata) to contrast-matched uint8 [1..255] via a 32 KB LUT (zero swap)."""
    idx = np.arange(32768, dtype=np.float32)
    lut = np.clip(np.rint(128.0 + (idx * ctx_scale - 50.0) * ctx_gain), 1.0, 255.0).astype(np.uint8)
    lut[:512] = 0  # < 16 DN (nodata or bilinearly smeared nodata border) -> mark 0 for THEMIS v2 fill.

    h, w = ctx_i16.shape
    out = np.empty((h, w), dtype=np.uint8)
    step = 256

    def do_strip(r0: int) -> None:
        r1 = min(h, r0 + step)
        blk = ctx_i16[r0:r1]
        out[r0:r1] = lut[np.where(blk > 0, blk, 0)]

    with concurrent.futures.ThreadPoolExecutor(max_workers=threads) as ex:
        list(ex.map(do_strip, range(0, h, step)))
    return out


def _blend_ctx_nodata_inplace(ctx_u8: np.ndarray, v2_u8: np.ndarray, threads: int = 12) -> None:
    """Parallel low-RAM 2-px erosion + 3x3 feather of missing CTX strips into THEMIS v2 (no bilinear dark rims)."""
    h, _ = ctx_u8.shape
    step = 256

    def do_strip(r0: int) -> None:
        r1 = min(h, r0 + step)
        core = ctx_u8[r0:r1]
        if not bool((core == 0).any()):
            return
        # Include 3-px vertical halo so erosion (2 px) + feather (1 px) match across strip edges.
        p0 = max(0, r0 - 3)
        p1 = min(h, r1 + 3)
        sub = ctx_u8[p0:p1] > 0
        # 2-px binary erosion using uint8/bool (zero float32 blowup)
        p = np.pad(sub, ((2, 2), (2, 2)), mode="edge")
        er = (
            p[2:-2, 2:-2]
            & p[1:-3, 2:-2]
            & p[3:-1, 2:-2]
            & p[2:-2, 1:-3]
            & p[2:-2, 3:-1]
            & p[0:-4, 2:-2]
            & p[4:, 2:-2]
            & p[2:-2, 0:-4]
            & p[2:-2, 4:]
        ).astype(np.uint8)
        q = np.pad(er, ((1, 1), (1, 1)), mode="edge")
        w_sum = (
            q[:-2, :-2]
            + q[:-2, 1:-1]
            + q[:-2, 2:]
            + q[1:-1, :-2]
            + q[1:-1, 1:-1]
            + q[1:-1, 2:]
            + q[2:, :-2]
            + q[2:, 1:-1]
            + q[2:, 2:]
        )
        o0 = r0 - p0
        o1 = o0 + (r1 - r0)
        ws = w_sum[o0:o1].astype(np.uint16)
        bl = (core.astype(np.uint16) * ws + v2_u8[r0:r1].astype(np.uint16) * (9 - ws) + 4) // 9
        ctx_u8[r0:r1] = bl.astype(np.uint8)

    with concurrent.futures.ThreadPoolExecutor(max_workers=threads) as ex:
        list(ex.map(do_strip, range(0, h, step)))


def _read_blended_mars_albedo_band(
    ctx_src: LocalPlanetSource | None,
    v2_src: LocalPlanetSource,
    v12_src: LocalPlanetSource | None,
    band_idx: int,
    gy_start: int,
    dst_h: int,
    full_w: int,
    full_h: int,
    threads: int,
    ctx_gain: float = 1.0,
) -> np.ndarray:
    """Load seamless Mars albedo band: CTX (±30°) + Controlled THEMIS v2 (±65°) + THEMIS v12 (±90°)."""
    # Pure polar bands (±75°..±90°): THEMIS v12 (full global ±90°).
    if band_idx in MARS_POLAR_BANDS:
        src = v12_src if v12_src is not None else v2_src
        pol = src.read_resampled_band(
            gy_start=gy_start, dst_h=dst_h, dst_w=full_w, full_h=full_h, is_dem=False, threads=threads
        )
        return _inpaint_nodata_band(pol, threads=min(threads, 8))

    # Polar transition bands (±60°..±75°): Controlled THEMIS v2 inside 63.5°, smooth Hermite crossfade to v12 by 64.9°.
    if band_idx in MARS_POLAR_TRANSITION_BANDS:
        v2 = v2_src.read_resampled_band(
            gy_start=gy_start, dst_h=dst_h, dst_w=full_w, full_h=full_h, is_dem=False, threads=threads
        )
        if v12_src is None:
            return _inpaint_nodata_band(v2, threads=min(threads, 8))
        v12 = v12_src.read_resampled_band(
            gy_start=gy_start, dst_h=dst_h, dst_w=full_w, full_h=full_h, is_dem=False, threads=threads
        )
        v12 = _inpaint_nodata_band(v12, threads=min(threads, 8))
        zero_m = v2 == 0
        if zero_m.any():
            v2[zero_m] = v12[zero_m]
        gy = np.arange(gy_start, gy_start + dst_h, dtype=np.float32)
        alat = np.abs(90.0 - (gy + 0.5) * (180.0 / full_h))
        t = np.clip((64.9 - alat) / 1.4, 0.0, 1.0)
        w_v2 = (t * t * (3.0 - 2.0 * t))[:, None]
        rows = np.where(w_v2[:, 0] < 0.999)[0]
        if rows.size:
            blended = v2[rows].astype(np.float32) * w_v2[rows] + v12[rows].astype(np.float32) * (1.0 - w_v2[rows])
            v2[rows] = np.clip(np.rint(blended), 0.0, 255.0).astype(np.uint8)
        del v12
        return v2

    # Mid-latitude bands (±30°..±60°): Controlled THEMIS v2 (nodata filled cleanly).
    if ctx_src is None or band_idx not in MARS_CTX_BANDS:
        v2 = v2_src.read_resampled_band(
            gy_start=gy_start, dst_h=dst_h, dst_w=full_w, full_h=full_h, is_dem=False, threads=threads
        )
        return _inpaint_nodata_band(v2, threads=min(threads, 8))

    # Equatorial bands (±30°): Robbins Controlled CTX 100 m optical with THEMIS v2 nodata fallback
    # and smooth 28.5°..29.9° Hermite crossfade so ±30° band boundaries are 100% seamless THEMIS v2.
    ctx_i16 = ctx_src.read_resampled_band(
        gy_start=gy_start, dst_h=dst_h, dst_w=full_w, full_h=full_h, is_dem=False, threads=threads
    )
    ctx_u8 = _ctx_i16_to_u8(ctx_i16, float(ctx_src.scale_m or 0.03125), ctx_gain, threads=threads)
    del ctx_i16
    ctx_src._row_cache.clear()
    gc.collect()

    need_blend = band_idx in (4, 7)
    has_zeros = bool((ctx_u8 == 0).any())
    if not need_blend and not has_zeros:
        return ctx_u8

    v2 = v2_src.read_resampled_band(
        gy_start=gy_start, dst_h=dst_h, dst_w=full_w, full_h=full_h, is_dem=False, threads=threads
    )
    v2_src._row_cache.clear()
    v2 = _inpaint_nodata_band(v2, threads=min(threads, 8))
    if has_zeros:
        _blend_ctx_nodata_inplace(ctx_u8, v2, threads=threads)
    if need_blend:
        gy = np.arange(gy_start, gy_start + dst_h, dtype=np.float32)
        alat = np.abs(90.0 - (gy + 0.5) * (180.0 / full_h))
        t = np.clip((29.9 - alat) / 1.4, 0.0, 1.0)
        w_ctx = (t * t * (3.0 - 2.0 * t))[:, None]
        rows = np.where(w_ctx[:, 0] < 0.999)[0]
        if rows.size:
            blended = ctx_u8[rows].astype(np.float32) * w_ctx[rows] + v2[rows].astype(np.float32) * (1.0 - w_ctx[rows])
            ctx_u8[rows] = np.clip(np.rint(blended), 0.0, 255.0).astype(np.uint8)
    del v2
    return ctx_u8


def _pack_albedo_band(
    ctx_src: LocalPlanetSource | None,
    v2_src: LocalPlanetSource,
    v12_src: LocalPlanetSource | None,
    band_idx: int,
    w_lat: int,
    vis_q_base: int,
    vis_q_leaf_min: int,
    ctx_gain: float,
    speed: int,
    workers: int,
    templates_by_q: list[dict[int, tuple[bytes, int, int]]],
    tiles_by_q: list[list[tuple[int, bytes, int, int, int, int, int]]],
    only_quarters: set[int] | None = None,
) -> tuple[int, int, int]:
    t0 = time.perf_counter()
    max_lv = MARS_ALBEDO_MAX_LV
    rows_b = 1 << max_lv
    full_w = (BASE_COLS << max_lv) * INNER
    full_h = (BASE_ROWS << max_lv) * INNER
    pad_y = GUTTER << max_lv  # 32 -> halves cleanly 32->16->8->4->2
    core_h = rows_b * INNER
    gy_start = band_idx * core_h - pad_y

    alb_fine = _read_blended_mars_albedo_band(
        ctx_src,
        v2_src,
        v12_src,
        band_idx,
        gy_start,
        core_h + 2 * pad_y,
        full_w,
        full_h,
        threads=min(workers, 12),
        ctx_gain=ctx_gain,
    )
    mips = _build_seamless_mips(alb_fine, pad_y, max_lv, downsample_2x_u8)
    del alb_fine
    gc.collect()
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
            lv_kept = lv_pruned = lv_bytes = 0
            for fut in concurrent.futures.as_completed(futs):
                tkey, quarter, rec, dec_512 = fut.result()
                if rec is None:
                    pruned += 1
                    lv_pruned += 1
                    continue
                kept += 1
                lv_kept += 1
                lv_bytes += len(rec["obu"])
                tot_bytes += len(rec["obu"])
                templates_by_q[quarter].setdefault(rec["tpl_id"], rec["tpl"])
                tiles_by_q[quarter].append((tkey, rec["obu"], rec["tpl_id"], 0, rec["q"], 0, 0))
                if dec_512 is not None:
                    ty_k = (tkey >> 10) & 0x3FF
                    tx_k = tkey & 0x3FF
                    cur_dec[(tx_k, ty_k)] = dec_512
            prev_dec = cur_dec
            del band_arr
            print(f"    alb L{lv}: {lv_kept:4d} kept, {lv_pruned:4d} pruned | {lv_bytes / 1e6:5.2f} MB", flush=True)
    gc.collect()
    print(
        f"  [albedo] prep={t_prep:.1f}s | {kept} kept, {pruned} pruned | "
        f"{tot_bytes / 1e6:.2f} MB in {time.perf_counter() - t0:.1f}s",
        flush=True,
    )
    return kept, pruned, tot_bytes


def _encode_mars_dem_tile(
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
    gx_gt, gy_gt = height516_to_grad512(h_516, dx_m, dy_m, BODY_RIESZ_RELIEF["mars"])
    gt_n = grad_to_inner_normal(gx_gt, gy_gt)
    tk, rec, p_out, _ = encode_riesz_tile(
        "mars",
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


def _pack_dem_band(
    dem_src: LocalPlanetSource,
    band_idx: int,
    w_lat: int,
    speed: int,
    workers: int,
    templates_by_q: list[dict[int, tuple[bytes, int, int]]],
    tiles_by_q: list[list[tuple[int, bytes, int, int, int, int, int]]],
    only_quarters: set[int] | None = None,
) -> tuple[int, int, int, int]:
    t0 = time.perf_counter()
    max_lv = MARS_DEM_MAX_LV
    full_w = (BASE_COLS << max_lv) * INNER
    full_h = (BASE_ROWS << max_lv) * INNER
    pad_y = (GUTTER + 2) << max_lv  # 32 -> halves cleanly to 4 at L0
    core_h = (1 << max_lv) * INNER
    gy_start = band_idx * core_h - pad_y

    dem_fine = dem_src.read_resampled_band(
        gy_start=gy_start,
        dst_h=core_h + 2 * pad_y,
        dst_w=full_w,
        full_h=full_h,
        is_dem=True,
        threads=min(workers, 12),
    )
    scale_m = float(dem_src.scale_m or 1.0)
    mips = _build_seamless_mips(dem_fine, pad_y, max_lv, downsample_2x_i16)
    del dem_fine
    gc.collect()
    t_prep = time.perf_counter() - t0

    prev_grads: dict[int, tuple[np.ndarray, np.ndarray]] = {}
    kept, pruned, half_cnt, tot_bytes = 0, 0, 0, 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        for lv in range(max_lv + 1):
            band_arr, pt = mips.pop(lv)
            rb, cg = 1 << lv, BASE_COLS << lv
            rows_g = BASE_ROWS << lv
            q_cols = cg // PACKS_PER_BAND
            is_leaf = lv == max_lv
            dy_m = max(MARS_RADIUS_M * (math.pi / (rows_g * INNER)), 1.0)
            cur_grads: dict[int, tuple[np.ndarray, np.ndarray]] = {}

            futs = []
            for lty in range(rb):
                ty = band_idx * rb + lty
                lat_mid = math.pi * 0.5 - ((ty + 0.5) * math.pi) / rows_g
                dx_m = max(MARS_RADIUS_M * max(math.cos(lat_mid), 0.02) * (2.0 * math.pi / (cg * INNER)), 1.0)
                for tx in range(cg):
                    quarter = min(PACKS_PER_BAND - 1, tx // q_cols)
                    if only_quarters is not None and quarter not in only_quarters:
                        continue
                    tkey = ecv3_tile_key(1, lv, tx, ty)
                    p_key = ecv3_tile_key(1, lv - 1, tx >> 1, ty >> 1) if lv > 0 else -1
                    h_516 = _extract_patch_wrap(band_arr, tx, lty, pt, GUTTER + 2).astype(np.float32) * scale_m
                    futs.append(
                        ex.submit(
                            _encode_mars_dem_tile,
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
            print(f"    dem L{lv}: {lv_kept:4d} kept, {lv_pruned:4d} pruned | {lv_bytes / 1e6:5.2f} MB", flush=True)
    gc.collect()
    print(
        f"  [dem] prep={t_prep:.1f}s | {kept} kept ({half_cnt} half), {pruned} pruned | "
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
    copied = 0
    for q_idx in range(PACKS_PER_BAND):
        if only_quarters is not None and q_idx not in only_quarters:
            continue
        pid = band_idx * PACKS_PER_BAND + q_idx
        src_p = reuse_dir / pack_key(dst_namespace, "mars", pid)
        parsed = parse_ecv3(src_p.read_bytes())
        for tkey, (payload, tid, grain, qual, flags, aux) in parsed["entries"].items():
            if decode_ecv3_key(tkey)[0] == 1:
                templates_by_q[q_idx].setdefault(tid, parsed["templates"][tid])
                tiles_by_q[q_idx].append((tkey, payload, tid, grain, qual, flags, aux))
                copied += 1
    if copied:
        print(f"  [dem] copied {copied} existing DCT-Riesz tiles verbatim from {reuse_dir}", flush=True)
    return copied


def pack_mars_band(
    band_idx: int,
    ctx_src: LocalPlanetSource | None,
    v2_src: LocalPlanetSource,
    v12_src: LocalPlanetSource | None,
    dem_src: LocalPlanetSource | None,
    out_dir: Path,
    *,
    dst_namespace: str,
    vis_q_base: int,
    vis_q_leaf_min: int,
    ctx_gain: float,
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
    w_lat = target_width_for_lat(pack_lat_mid("mars", band_idx * PACKS_PER_BAND))
    print(
        f"\n=== [mars band {band_idx:02d}/11] lat {lat_top:+.1f}°..{lat_bot:+.1f}° "
        f"(packs p{band_idx * 4:02d}..p{band_idx * 4 + 3:02d}, w_lat={w_lat}) ===",
        flush=True,
    )

    templates_by_q: list[dict[int, tuple[bytes, int, int]]] = [{} for _ in range(PACKS_PER_BAND)]
    tiles_by_q: list[list[tuple[int, bytes, int, int, int, int, int]]] = [[] for _ in range(PACKS_PER_BAND)]

    _pack_albedo_band(
        ctx_src,
        v2_src,
        v12_src,
        band_idx,
        w_lat,
        vis_q_base,
        vis_q_leaf_min,
        ctx_gain,
        speed,
        workers,
        templates_by_q,
        tiles_by_q,
        only_quarters,
    )
    if reuse_dem_dir is not None:
        _copy_dem_from_existing(reuse_dem_dir, dst_namespace, band_idx, templates_by_q, tiles_by_q, only_quarters)
    elif dem_src is not None:
        _pack_dem_band(dem_src, band_idx, w_lat, speed, workers, templates_by_q, tiles_by_q, only_quarters)

    results: list[dict[str, Any]] = []
    for q_idx in range(PACKS_PER_BAND):
        if only_quarters is not None and q_idx not in only_quarters:
            continue
        pid = band_idx * PACKS_PER_BAND + q_idx
        key = pack_key(dst_namespace, "mars", pid)
        out_path = out_dir / key
        meta_hdr = {
            "body_id": BODY_IDS["mars"],
            "pack_id": pid,
            "tile_size": TILE_SIZE,
            "gutter": GUTTER,
            "base_cols": BASE_COLS,
            "base_rows": BASE_ROWS,
            "level_count": MARS_LEVEL_COUNT,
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

    print(f"=== [mars band {band_idx:02d}] done in {time.perf_counter() - t_band:.1f}s ===", flush=True)
    return results


def _parse_args() -> argparse.Namespace:
    ap = argparse.ArgumentParser(description="Source-direct Mars ECV3 v2 packer (local lossless JXL archive).")
    ap.add_argument("--cache-dir", type=Path, default=DEFAULT_CACHE_DIR)
    ap.add_argument("--out-dir", type=Path, default=Path("temp/ecv3-mars-local"))
    ap.add_argument("--dst-namespace", type=str, default="ecv3-v2")
    ap.add_argument("--bands", type=str, default="", help="Comma-separated band indices 0..11")
    ap.add_argument("--packs", type=str, default="", help="Comma-separated pack IDs 0..47")
    ap.add_argument("--vis-q", type=int, default=42, help="Base albedo AVIF quality (L1..L3; L0 uses +2)")
    ap.add_argument("--vis-q-leaf-min", type=int, default=38, help="Min adaptive leaf albedo quality")
    ap.add_argument(
        "--albedo-mode",
        choices=["ctx+v2+v12", "v2+v12", "v2"],
        default="v2+v12",
        help="Albedo source hierarchy (default: Controlled THEMIS v2 ±65° + Global THEMIS v12 ±90°)",
    )
    ap.add_argument(
        "--ctx-gain",
        type=float,
        default=4.5,
        help="Centered contrast gain around 50 DN for Robbins CTX (128 + (cal - 50) * gain)",
    )
    ap.add_argument("--reuse-dem-dir", type=Path, default=None, help="Copy existing Mars DCT-Riesz DEM tiles verbatim")
    ap.add_argument("--q-parent", type=int, default=None)
    ap.add_argument("--q-leaf", type=int, default=None)
    ap.add_argument("--q-half", type=int, default=None)
    ap.add_argument("--speed", type=int, default=6)
    ap.add_argument("--workers", type=int, default=min(os.cpu_count() or 8, 16))
    ap.add_argument("--upload", action="store_true")
    ap.add_argument("--skip-existing", action="store_true")
    ap.add_argument("--cdn-dir", type=Path, default=Path("cdn"))
    return ap.parse_args()


def main() -> None:
    args = _parse_args()
    if args.q_parent is not None:
        BODY_RIESZ_CFG["mars"]["q_parent"] = args.q_parent
    if args.q_leaf is not None:
        BODY_RIESZ_CFG["mars"]["q_leaf"] = args.q_leaf
    if args.q_half is not None:
        BODY_RIESZ_CFG["mars"]["q_half"] = args.q_half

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

    v2_src = LocalPlanetSource(args.cache_dir, "mars_albedo")
    ctx_src: LocalPlanetSource | None = None
    if args.albedo_mode == "ctx+v2+v12" and any(b in MARS_CTX_BANDS for b in band_list):
        ctx_src = LocalPlanetSource(args.cache_dir, "mars_albedo_ctx")
    v12_src: LocalPlanetSource | None = None
    if args.albedo_mode in ("ctx+v2+v12", "v2+v12") and any(
        b in (*MARS_POLAR_BANDS, *MARS_POLAR_TRANSITION_BANDS) for b in band_list
    ):
        v12_src = LocalPlanetSource(args.cache_dir, "mars_albedo_v12")
    dem_src = None if args.reuse_dem_dir is not None else LocalPlanetSource(args.cache_dir, "mars_dem")

    t0 = time.perf_counter()
    all_res: list[dict[str, Any]] = []
    for b in band_list:
        qs = quarters_by_band[b]
        if args.skip_existing:
            cand = list(range(PACKS_PER_BAND)) if qs is None else sorted(qs)
            rem = {q for q in cand if not (args.out_dir / pack_key(args.dst_namespace, "mars", b * 4 + q)).exists()}
            if not rem:
                print(f"[mars band {b:02d}] All packs exist locally — skipping.", flush=True)
                continue
            qs = rem
        all_res.extend(
            pack_mars_band(
                b,
                ctx_src,
                v2_src,
                v12_src,
                dem_src,
                args.out_dir,
                dst_namespace=args.dst_namespace,
                vis_q_base=args.vis_q,
                vis_q_leaf_min=args.vis_q_leaf_min,
                ctx_gain=args.ctx_gain,
                speed=args.speed,
                workers=args.workers,
                upload=args.upload,
                cdn_dir=args.cdn_dir,
                only_quarters=qs,
                reuse_dem_dir=args.reuse_dem_dir,
            )
        )

    tot_mb = sum(r["bytes"] for r in all_res) / 1e6
    print(f"\nDONE mars: {len(all_res)} packs | {tot_mb:.2f} MB total in {(time.perf_counter() - t0) / 60:.1f} min")


if __name__ == "__main__":
    main()
