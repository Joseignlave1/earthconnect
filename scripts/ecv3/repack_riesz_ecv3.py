#!/usr/bin/env python3
"""ECV3 Bounded Riesz (Y) terrain repacker.

Replaces legacy 10-bit AV1 `HEIGHT10` terrain tiles with closed-loop 1-channel
8-bit mono Bounded Riesz (`ECV3_FLAG_RIESZ8`) tiles decoded on the client GPU
via a 512x512 radix-2 2D FFT (`RieszToNormalEncoder`), while copying existing
already-optimized visual tiles verbatim from `ecv3-v2` (zero visual re-encode).

Math parity with `src/shader-test/ecv3RieszEncoder.ts`:
  - Analytic 5x5 Gaussian-derivative unit-norm Riesz multipliers (Mx, My) = (Hx/G, Hy/G)
  - Exact Catmull-Rom parent-gradient upsampling (`fp = 0.75 + o * 254 + 0.5 * p`)
  - Exact float16 (`pack2x16float`) closed-loop parent gradient storage
  - Optional parent-slope angular modulation (`w_mod = max(nz_p ** nz_power, 0.05)`)
  - Polar width reduction (`256x512` at |lat|>=56 deg, `128x512` at |lat|>=75 deg),
    error-gated `256x256` leaf residuals, and p99-gated 0-byte leaf pruning.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import math
import os
import struct
import subprocess
import tempfile
import time
from pathlib import Path

import numpy as np
from PIL import Image

try:
    from .earth_land_packs import EARTH_LAND_PACK_IDS
    from .ecv3_format import (
        ECV3_MAGIC,
        ECV3_VERSION,
        GUTTER,
        INNER,
        TILE_SIZE,
        decode_ecv3_key,
        reassemble_avif,
        strip_avif_header,
    )
    from .repack_hilbert_ecv3 import ECV3_LAYOUT_HILBERT, hilbert2d
    from .repack_v2_ecv3 import (
        BODY_SPECS,
        CDN_BASE,
        decode_height10_avif,
        height_to_normal,
        http_fetch,
        normal_error_stats,
        pack_key,
        pack_lat_mid,
        target_width_for_lat,
        upload_r2_wrangler,
    )
except ImportError:
    from earth_land_packs import EARTH_LAND_PACK_IDS
    from ecv3_format import (
        ECV3_MAGIC,
        ECV3_VERSION,
        GUTTER,
        INNER,
        TILE_SIZE,
        decode_ecv3_key,
        reassemble_avif,
        strip_avif_header,
    )
    from repack_hilbert_ecv3 import ECV3_LAYOUT_HILBERT, hilbert2d
    from repack_v2_ecv3 import (
        BODY_SPECS,
        CDN_BASE,
        decode_height10_avif,
        height_to_normal,
        http_fetch,
        normal_error_stats,
        pack_key,
        pack_lat_mid,
        target_width_for_lat,
        upload_r2_wrangler,
    )

ECV3_FLAG_RIESZ8 = 2
ECV3_FLAG_RIESZ_RESIDUAL = 4
ECV3_FLAG_RIESZ_DCT = 8

# Match client GPU relief constants (earth-tiles.ts:24, planetTerrainMesh.ts:10-11).
BODY_RIESZ_RELIEF = {
    "earth": 2.6,
    "moon": 2.2,
    "mars": 3.0,
}

# Dedicated template IDs preserving `(tpl_id & 3) == 0` (GRAY8) without colliding
# with visual GRAY8 templates (0, 4, 8).
RIESZ_TPL_IDS: dict[tuple[int, int], int] = {
    (512, 512): 20,
    (256, 512): 24,
    (128, 512): 28,
    (256, 256): 32,
    (128, 256): 36,
}

# Precomputed 1D frequency tables for 512-point exact analytic 5x5 Gaussian-derivative Riesz multipliers.
_W512 = (2.0 * math.pi / TILE_SIZE) * np.arange(TILE_SIZE, dtype=np.float64)
_SX512 = (6.0 + 8.0 * np.cos(_W512) + 2.0 * np.cos(2.0 * _W512)) * 0.0625
_SY512 = _SX512
_DX_IM512 = (2.0 * np.sin(_W512) + np.sin(2.0 * _W512)) * 0.25
_DY_IM512 = _DX_IM512
_SX_R = _SX512[: TILE_SIZE // 2 + 1]
_DX_IM_R = _DX_IM512[: TILE_SIZE // 2 + 1]

# Precomputed 512-point Makhoul DCT-II / DST-II tables (exact mirror-symmetric Riesz, zero wraparound seams).
_K512 = np.arange(TILE_SIZE, dtype=np.float64)
_TW_DCT_FWD = np.exp(-1j * math.pi * _K512 / (2 * TILE_SIZE))
_TW_DCT_INV = np.exp(1j * math.pi * _K512 / (2 * TILE_SIZE))
_DCT_C_FWD = np.full(TILE_SIZE, math.sqrt(2.0 / TILE_SIZE), dtype=np.float64)
_DCT_C_FWD[0] = math.sqrt(1.0 / TILE_SIZE)
_DCT_C_INV = np.full(TILE_SIZE, math.sqrt(TILE_SIZE / 2.0), dtype=np.float64)
_DCT_C_INV[0] = math.sqrt(float(TILE_SIZE))
_ALT512 = np.where((np.arange(TILE_SIZE) & 1) == 0, 1.0, -1.0)
_W_DCT = (math.pi / TILE_SIZE) * _K512
_SX_DCT = (6.0 + 8.0 * np.cos(_W_DCT) + 2.0 * np.cos(2.0 * _W_DCT)) * 0.0625
_DX_DCT = (2.0 * np.sin(_W_DCT) + np.sin(2.0 * _W_DCT)) * 0.25


def riesz_multipliers_rfft(aspect_x: float, aspect_y: float) -> tuple[np.ndarray, np.ndarray]:
    """Return purely-imaginary unit-norm Riesz multipliers (mx_im, my_im) on rfft2 grid (512, 257)."""
    hx_im = -_SY512[:, None] * _DX_IM_R[None, :] * aspect_x
    hy_im = _DY_IM512[:, None] * _SX_R[None, :] * aspect_y
    g = np.sqrt(hx_im * hx_im + hy_im * hy_im)
    safe_g = np.where(g > 1e-6, g, 1.0)
    mx_im = np.where(g > 1e-6, hx_im / safe_g, 0.0)
    my_im = np.where(g > 1e-6, hy_im / safe_g, 0.0)
    return mx_im, my_im


def dct2_1d(x: np.ndarray, axis: int = -1) -> np.ndarray:
    x = np.moveaxis(x, axis, -1)
    y = np.empty_like(x)
    y[..., : TILE_SIZE // 2] = x[..., 0::2]
    y[..., TILE_SIZE // 2 :] = x[..., 1::2][..., ::-1]
    c = np.real(np.fft.fft(y, axis=-1) * _TW_DCT_FWD) * _DCT_C_FWD
    return np.moveaxis(c, -1, axis)


def idct2_1d(c: np.ndarray, axis: int = -1) -> np.ndarray:
    c = np.moveaxis(c, axis, -1)
    cu = c * _DCT_C_INV
    cu_rev = np.zeros_like(cu)
    cu_rev[..., 1:] = cu[..., TILE_SIZE - 1 : 0 : -1]
    z = (cu - 1j * cu_rev) * _TW_DCT_INV
    z[..., 0] = cu[..., 0]
    y = np.real(np.fft.ifft(z, axis=-1))
    x = np.empty_like(y)
    x[..., 0::2] = y[..., : TILE_SIZE // 2]
    x[..., 1::2] = y[..., TILE_SIZE // 2 :][..., ::-1]
    return np.moveaxis(x, -1, axis)


def dst2_1d(x: np.ndarray, axis: int = -1) -> np.ndarray:
    x = np.moveaxis(x, axis, -1)
    return np.moveaxis(dct2_1d(x * _ALT512, axis=-1)[..., ::-1], -1, axis)


def idst2_1d(s: np.ndarray, axis: int = -1) -> np.ndarray:
    s = np.moveaxis(s, axis, -1)
    return np.moveaxis(idct2_1d(s[..., ::-1], axis=-1) * _ALT512, -1, axis)


def dct_riesz_multipliers(aspect_x: float, aspect_y: float) -> tuple[np.ndarray, np.ndarray]:
    """Return real unit-norm symmetric DCT-II/DST-II Riesz multipliers (mx, my) on (512, 512)."""
    hx = _SX_DCT[:, None] * _DX_DCT[None, :] * aspect_x
    hy = -_DX_DCT[:, None] * _SX_DCT[None, :] * aspect_y
    g = np.sqrt(hx * hx + hy * hy)
    safe_g = np.where(g > 1e-6, g, 1.0)
    return np.where(g > 1e-6, hx / safe_g, 0.0), np.where(g > 1e-6, hy / safe_g, 0.0)


def dct_riesz_forward(gx: np.ndarray, gy: np.ndarray, mx: np.ndarray, my: np.ndarray) -> np.ndarray:
    gx_s = dct2_1d(dst2_1d(gx, axis=1), axis=0)
    gy_s = dst2_1d(dct2_1d(gy, axis=1), axis=0)
    fu = np.zeros((TILE_SIZE, TILE_SIZE), dtype=np.float64)
    fu[:, 1:] += mx[:, 1:] * gx_s[:, :-1]
    fu[1:, :] += my[1:, :] * gy_s[:-1, :]
    return idct2_1d(idct2_1d(fu, axis=1), axis=0)


def dct_riesz_inverse(u: np.ndarray, mx: np.ndarray, my: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    fu = dct2_1d(dct2_1d(u, axis=1), axis=0)
    gx_s = np.zeros((TILE_SIZE, TILE_SIZE), dtype=np.float64)
    gy_s = np.zeros((TILE_SIZE, TILE_SIZE), dtype=np.float64)
    gx_s[:, :-1] = mx[:, 1:] * fu[:, 1:]
    gy_s[:-1, :] = my[1:, :] * fu[1:, :]
    return idst2_1d(idct2_1d(gx_s, axis=0), axis=1), idct2_1d(idst2_1d(gy_s, axis=0), axis=1)


def catmull_upsample_2d(src: np.ndarray, dst_w: int = TILE_SIZE, dst_h: int = TILE_SIZE) -> np.ndarray:
    """Exact replica of WGSL `sampleU` Catmull-Rom upsampling from (sh, sw) -> (dst_h, dst_w)."""
    sh, sw = src.shape
    if sw == dst_w and sh == dst_h:
        return src.astype(np.float64, copy=False)

    def _1d(arr: np.ndarray, axis: int, dst_n: int, src_n: int) -> np.ndarray:
        if dst_n == src_n:
            return arr
        p = np.arange(dst_n, dtype=np.float64)
        fp = (p + 0.5) * (src_n / dst_n) - 0.5
        ip = np.floor(fp).astype(np.int32)
        t = fp - ip
        t2 = t * t
        t3 = t2 * t
        w0 = -0.5 * t + t2 - 0.5 * t3
        w1 = 1.0 - 2.5 * t2 + 1.5 * t3
        w2 = 0.5 * t + 2.0 * t2 - 1.5 * t3
        w3 = -0.5 * t2 + 0.5 * t3
        i0 = np.clip(ip - 1, 0, src_n - 1)
        i1 = np.clip(ip, 0, src_n - 1)
        i2 = np.clip(ip + 1, 0, src_n - 1)
        i3 = np.clip(ip + 2, 0, src_n - 1)
        if axis == 1:
            return arr[:, i0] * w0 + arr[:, i1] * w1 + arr[:, i2] * w2 + arr[:, i3] * w3
        return arr[i0, :] * w0[:, None] + arr[i1, :] * w1[:, None] + arr[i2, :] * w2[:, None] + arr[i3, :] * w3[:, None]

    out = _1d(src.astype(np.float64, copy=False), 1, dst_w, sw)
    out = _1d(out, 0, dst_h, sh)
    return out


def catmull_upsample_parent_quad(arr512: np.ndarray, ox: int, oy: int) -> np.ndarray:
    """Exact replica of WGSL `sampleParentGrad` (`fp = 0.75 + o * 254.0 + 0.5 * p`)."""

    def _1d(src: np.ndarray, axis: int, o: int) -> np.ndarray:
        p = np.arange(TILE_SIZE, dtype=np.float64)
        fp = 0.75 + o * 254.0 + 0.5 * p
        ip = np.floor(fp).astype(np.int32)
        t = fp - ip
        t2 = t * t
        t3 = t2 * t
        w0 = -0.5 * t + t2 - 0.5 * t3
        w1 = 1.0 - 2.5 * t2 + 1.5 * t3
        w2 = 0.5 * t + 2.0 * t2 - 1.5 * t3
        w3 = -0.5 * t2 + 0.5 * t3
        i0 = np.clip(ip - 1, 0, TILE_SIZE - 1)
        i1 = np.clip(ip, 0, TILE_SIZE - 1)
        i2 = np.clip(ip + 1, 0, TILE_SIZE - 1)
        i3 = np.clip(ip + 2, 0, TILE_SIZE - 1)
        if axis == 1:
            return src[:, i0] * w0 + src[:, i1] * w1 + src[:, i2] * w2 + src[:, i3] * w3
        return src[i0, :] * w0[:, None] + src[i1, :] * w1[:, None] + src[i2, :] * w2[:, None] + src[i3, :] * w3[:, None]

    tmp = _1d(arr512.astype(np.float64, copy=False), 1, ox)
    return _1d(tmp, 0, oy).astype(np.float32)


def height_to_grad_512(h_m: np.ndarray, dx_m: float, dy_m: float, relief: float) -> tuple[np.ndarray, np.ndarray]:
    """Exact 5x5 Gaussian gradient over full 512x512 (edge-padded by 2 on outside)."""
    hp = np.pad(h_m.astype(np.float32, copy=False), GUTTER, mode="edge")
    n = height_to_normal(hp, dx_m, dy_m, relief)
    inv_z = 1.0 / np.maximum(n[:, :, 2], 0.05)
    gx = np.clip(n[:, :, 0] * inv_z, -64.0, 64.0).astype(np.float32)
    gy = np.clip(n[:, :, 1] * inv_z, -64.0, 64.0).astype(np.float32)
    return gx, gy


def grad_to_inner_normal(gx: np.ndarray, gy: np.ndarray) -> np.ndarray:
    gxi = gx[GUTTER:-GUTTER, GUTTER:-GUTTER].astype(np.float32, copy=False)
    gyi = gy[GUTTER:-GUTTER, GUTTER:-GUTTER].astype(np.float32, copy=False)
    inv = 1.0 / np.sqrt(gxi * gxi + gyi * gyi + 1.0)
    return np.stack([gxi * inv, gyi * inv, inv], axis=-1)


def encode_riesz_mono_avif(
    u8: np.ndarray,
    q: int,
    speed: int = 6,
    decode: bool = True,
) -> tuple[bytes, bytes, int, int, np.ndarray | None]:
    """Encode 8-bit mono (YUV400) Riesz scalar to stripped AV1 OBU via `avifenc` with sRGB/full CICP."""
    h, w = u8.shape
    with tempfile.TemporaryDirectory() as td:
        p_in = f"{td}/u.y4m"
        p_out = f"{td}/u.avif"
        p_dec = f"{td}/d.y4m"
        with open(p_in, "wb") as f:
            f.write(f"YUV4MPEG2 W{w} H{h} F1:1 Ip Cmono XCOLORRANGE=FULL\nFRAME\n".encode("ascii"))
            f.write(u8.tobytes())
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


def parse_ecv3(data: bytes) -> dict:
    magic, ver, bid, pid, ts, gut, bc, br, lc, tc, ntiles, layout = struct.unpack_from("<4sIHHHHHHHHII", data, 0)
    if magic != ECV3_MAGIC or ver != ECV3_VERSION:
        raise ValueError(f"Invalid ECV3 header: magic={magic!r}, ver={ver}")
    off = 32
    templates: dict[int, tuple[bytes, int, int]] = {}
    for _ in range(tc):
        tid, tlen, io_, mo_ = struct.unpack_from("<HHHH", data, off)
        templates[tid] = (data[off + 8 : off + 8 + tlen], io_, mo_)
        off += 8 + ((tlen + 3) & ~3)
    entries: dict[int, tuple[bytes, int, int, int, int, int]] = {}
    for i in range(ntiles):
        tkey, toff, tlen, meta, aux = struct.unpack_from("<IIIII", data, off + i * 20)
        if tlen == 0:
            continue
        tid = (meta >> 24) & 0xFF
        grain = (meta >> 16) & 0xFF
        qual = (meta >> 8) & 0xFF
        flags = meta & 0xFF
        entries[tkey] = (data[toff : toff + tlen], tid, grain, qual, flags, aux)
    return {
        "body_id": bid,
        "pack_id": pid,
        "tile_size": ts,
        "gutter": gut,
        "base_cols": bc,
        "base_rows": br,
        "level_count": lc,
        "layout": layout,
        "templates": templates,
        "entries": entries,
    }


def write_ecv3_hilbert(
    out_path: Path,
    meta_hdr: dict,
    templates: dict[int, tuple[bytes, int, int]],
    tiles: list[tuple[int, bytes, int, int, int, int, int]],
) -> int:
    """Write a Hilbert-ordered ECV3 pack.
    `tiles`: list of (key, payload_bytes, tpl_id, grain_u8, quality_u8, flags_u8, aux_u32).
    """
    used_tids = {t[2] for t in tiles}
    for t in tiles:
        if (t[5] & 1) != 0:
            used_tids.add((t[5] >> 4) & 0x0F)
    ordered_tids = sorted(tid for tid in used_tids if tid in templates)

    # Sort tiles in Hilbert order within each level for 64 KiB chunk locality.
    def _sort_key(item: tuple[int, bytes, int, int, int, int, int]):
        kind, lvl, tx, ty = decode_ecv3_key(item[0])
        return (lvl, hilbert2d(tx, ty, order=10), kind)

    tiles_sorted = sorted(tiles, key=_sort_key)

    tpl_buf = bytearray()
    for tid in ordered_tids:
        tb, io_, mo_ = templates[tid]
        tpl_buf.extend(struct.pack("<HHHH", tid, len(tb), io_, mo_))
        tpl_buf.extend(tb)
        pad = (-len(tb)) & 3
        if pad:
            tpl_buf.extend(b"\x00" * pad)

    ntiles = len(tiles_sorted)
    hdr_bytes = 32 + len(tpl_buf) + ntiles * 20
    data_off = (hdr_bytes + 3) & ~3

    idx_buf = bytearray()
    pay_buf = bytearray()
    cur_off = data_off
    for tkey, payload, tid, grain, qual, flags, aux in tiles_sorted:
        meta = ((tid & 0xFF) << 24) | ((grain & 0xFF) << 16) | ((qual & 0xFF) << 8) | (flags & 0xFF)
        idx_buf.extend(struct.pack("<IIIII", tkey, cur_off, len(payload), meta, aux))
        pay_buf.extend(payload)
        cur_off += len(payload)

    header = struct.pack(
        "<4sIHHHHHHHHII",
        ECV3_MAGIC,
        ECV3_VERSION,
        meta_hdr["body_id"],
        meta_hdr["pack_id"],
        meta_hdr["tile_size"],
        meta_hdr["gutter"],
        meta_hdr["base_cols"],
        meta_hdr["base_rows"],
        meta_hdr["level_count"],
        len(ordered_tids),
        ntiles,
        ECV3_LAYOUT_HILBERT,
    )
    out = bytearray(header)
    out.extend(tpl_buf)
    out.extend(idx_buf)
    if len(out) < data_off:
        out.extend(b"\x00" * (data_off - len(out)))
    out.extend(pay_buf)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(out)
    return len(out)


def pack_riesz_aux(scale: float, nz_power: float) -> int:
    lo = struct.unpack("<H", np.float16(scale).tobytes())[0]
    hi = struct.unpack("<H", np.float16(nz_power).tobytes())[0]
    return lo | (hi << 16)


# Per-body tuned DCT-II/DST-II Riesz quality profiles (seamless + crisp crater/ridge relief):
BODY_RIESZ_CFG = {
    "earth": {
        "q_parent": 38,
        "q_leaf": 34,
        "q_half": 38,
        "nz_power": 1.0,
        "prune_mean": 0.9,
        "prune_p99": 2.6,
        "half_mean": 1.85,
        "half_p99": 5.0,
    },
    "moon": {
        "q_parent": 38,
        "q_leaf": 34,
        "q_half": 38,
        "nz_power": 1.0,
        "prune_mean": 0.9,
        "prune_p99": 2.6,
        "half_mean": 1.8,
        "half_p99": 4.8,
    },
    "mars": {
        "q_parent": 38,
        "q_leaf": 34,
        "q_half": 38,
        "nz_power": 1.0,
        "prune_mean": 0.9,
        "prune_p99": 2.6,
        "half_mean": 1.8,
        "half_p99": 4.8,
    },
}


def decode_v1_dem_tile(
    body: str,
    bc: int,
    br: int,
    tkey: int,
    obu: bytes,
    tpl: tuple[bytes, int, int],
    aux: int,
) -> tuple[int, np.ndarray, np.ndarray, np.ndarray, float, float]:
    _, lvl, tx, ty = decode_ecv3_key(tkey)
    spec = BODY_SPECS[body]
    relief = BODY_RIESZ_RELIEF[body]
    lo_m, span_m = struct.unpack("<ee", struct.pack("<I", aux))
    span_m = max(1.0, float(span_m))
    cols = bc << lvl
    rows = br << lvl
    lat_mid = math.pi * 0.5 - ((ty + 0.5) * math.pi) / rows
    dx_m = max(spec["radius_m"] * max(math.cos(lat_mid), 0.02) * (2.0 * math.pi / (cols * INNER)), 1.0)
    dy_m = max(spec["radius_m"] * (math.pi / (rows * INNER)), 1.0)
    h01 = decode_height10_avif(reassemble_avif(tpl[0], tpl[1], tpl[2], obu))
    h_m = (float(lo_m) + h01 * span_m).astype(np.float32)
    gx, gy = height_to_grad_512(h_m, dx_m, dy_m, relief)
    gt_n = grad_to_inner_normal(gx, gy)
    return tkey, gx, gy, gt_n, dx_m, dy_m


def _reconstruct_riesz_f16(
    dec_u8: np.ndarray,
    scale: float,
    mx: np.ndarray,
    my: np.ndarray,
    pgx: np.ndarray | None,
    pgy: np.ndarray | None,
    w_mod: np.ndarray | float,
) -> tuple[np.ndarray, np.ndarray]:
    up = catmull_upsample_2d(dec_u8.astype(np.float64) / 255.0, TILE_SIZE, TILE_SIZE)
    du = (np.clip(up, 0.0, 1.0) * 255.0 - 128.0) / scale
    dgx, dgy = dct_riesz_inverse(du, mx, my)
    if pgx is not None and pgy is not None:
        gx = np.clip(pgx + dgx / w_mod, -64.0, 64.0)
        gy = np.clip(pgy + dgy / w_mod, -64.0, 64.0)
    else:
        gx = np.clip(dgx, -64.0, 64.0)
        gy = np.clip(dgy, -64.0, 64.0)
    return gx.astype(np.float16), gy.astype(np.float16)


def encode_riesz_tile(
    body: str,
    tkey: int,
    gx_gt: np.ndarray,
    gy_gt: np.ndarray,
    gt_n: np.ndarray,
    dx_m: float,
    dy_m: float,
    parent_grad: tuple[np.ndarray, np.ndarray] | None,
    is_leaf: bool,
    w_lat: int,
    speed: int,
) -> tuple[int, dict | None, tuple[np.ndarray, np.ndarray] | None, tuple[float, float, float] | None]:
    """Encode a single DEM tile into 8-bit mono symmetric DCT-II/DST-II Bounded Riesz AV1.
    Returns `(tkey, encoded_record_or_None_if_pruned, reconstructed_f16_grad_if_nonleaf, err_stats)`.
    """
    _, lvl, tx, ty = decode_ecv3_key(tkey)
    cfg = BODY_RIESZ_CFG[body]
    dxy = math.sqrt(dx_m * dy_m)
    mx, my = dct_riesz_multipliers(dxy / dx_m, dxy / dy_m)

    has_parent = parent_grad is not None
    if has_parent:
        ox, oy = tx & 1, ty & 1
        pgx = catmull_upsample_parent_quad(parent_grad[0], ox, oy)
        pgy = catmull_upsample_parent_quad(parent_grad[1], ox, oy)
        # 0-byte leaf pruning check
        if is_leaf:
            p_err = normal_error_stats(gt_n, grad_to_inner_normal(pgx, pgy))
            if p_err[0] < cfg["prune_mean"] and p_err[2] < cfg["prune_p99"]:
                return tkey, None, None, p_err
        nz_p = 1.0 / np.sqrt(pgx * pgx + pgy * pgy + 1.0)
        nz_pow = float(np.float16(cfg["nz_power"]))
        w_mod = np.maximum(nz_p**nz_pow, 0.05).astype(np.float64) if nz_pow > 0.0 else 1.0
        rgx = (gx_gt - pgx).astype(np.float64) * w_mod
        rgy = (gy_gt - pgy).astype(np.float64) * w_mod
    else:
        pgx = pgy = None
        nz_pow = 0.0
        w_mod = 1.0
        rgx = gx_gt.astype(np.float64)
        rgy = gy_gt.astype(np.float64)

    # Exact symmetric DCT-II/DST-II unit-norm Riesz projection (zero wraparound seams).
    u = dct_riesz_forward(rgx, rgy, mx, my)

    # Percentile-clamped float16 scale so a handful of extreme pixels never crush the whole tile.
    ref_abs = float(np.percentile(np.abs(u), 99.95))
    raw_scale = 90.0 if ref_abs <= 1.35 else max(48.0, min(90.0, 122.0 / ref_abs))
    scale = float(np.float16(raw_scale))
    u8_full = np.clip(np.rint(128.0 + u * scale), 0, 255).astype(np.uint8)
    flags = ECV3_FLAG_RIESZ8 | ECV3_FLAG_RIESZ_DCT | (ECV3_FLAG_RIESZ_RESIDUAL if has_parent else 0)
    aux = pack_riesz_aux(scale, nz_pow)

    # Try error-gated half-res (min(w_lat, 256) x 256) on leaf residual tiles!
    # Fast 0.2ms spatial RMSE gate skips the DCT + avifenc check on detailed tiles.
    if is_leaf and has_parent:
        hw = min(w_lat, 256)
        u8_half = np.asarray(Image.fromarray(u8_full, mode="L").resize((hw, 256), Image.Resampling.BOX))
        u8_lin = np.asarray(
            Image.fromarray(u8_half, mode="L").resize((TILE_SIZE, TILE_SIZE), Image.Resampling.BILINEAR)
        )
        u_rmse = float(np.sqrt(np.mean((u8_full.astype(np.float32) - u8_lin.astype(np.float32)) ** 2))) / scale
        if u_rmse <= 0.045:
            rgx_pre, rgy_pre = _reconstruct_riesz_f16(u8_half, scale, mx, my, pgx, pgy, w_mod)
            pre_err = normal_error_stats(gt_n, grad_to_inner_normal(rgx_pre, rgy_pre))
            if pre_err[0] <= cfg["half_mean"] and pre_err[2] <= cfg["half_p99"]:
                tpl_h, obu_h, io_h, mo_h, dec_h = encode_riesz_mono_avif(
                    u8_half, cfg["q_half"], speed=speed, decode=True
                )
                assert dec_h is not None
                rgx_h, rgy_h = _reconstruct_riesz_f16(dec_h, scale, mx, my, pgx, pgy, w_mod)
                err_h = normal_error_stats(gt_n, grad_to_inner_normal(rgx_h, rgy_h))
                if err_h[0] <= cfg["half_mean"] and err_h[2] <= cfg["half_p99"]:
                    rec = {
                        "tpl_id": RIESZ_TPL_IDS[(hw, 256)],
                        "tpl": (tpl_h, io_h, mo_h),
                        "obu": obu_h,
                        "q": cfg["q_half"],
                        "flags": flags,
                        "aux": aux,
                        "w": hw,
                        "h": 256,
                    }
                    return tkey, rec, None, err_h

    # Full-height (w_lat x 512) encode
    q_use = cfg["q_leaf"] if is_leaf else cfg["q_parent"]
    u8_enc = (
        u8_full
        if w_lat == TILE_SIZE
        else np.asarray(Image.fromarray(u8_full, mode="L").resize((w_lat, TILE_SIZE), Image.Resampling.BOX))
    )
    need_dec = not is_leaf
    tpl_b, obu_b, io_, mo_, dec_u8 = encode_riesz_mono_avif(u8_enc, q_use, speed=speed, decode=need_dec)
    rec = {
        "tpl_id": RIESZ_TPL_IDS[(w_lat, TILE_SIZE)],
        "tpl": (tpl_b, io_, mo_),
        "obu": obu_b,
        "q": q_use,
        "flags": flags,
        "aux": aux,
        "w": w_lat,
        "h": TILE_SIZE,
    }
    if need_dec:
        assert dec_u8 is not None
        rgx_f16, rgy_f16 = _reconstruct_riesz_f16(dec_u8, scale, mx, my, pgx, pgy, w_mod)
        err_f = normal_error_stats(gt_n, grad_to_inner_normal(rgx_f16, rgy_f16))
        return tkey, rec, (rgx_f16, rgy_f16), err_f
    return tkey, rec, None, None


def _fetch_cached_pack(key: str, cache_dir: Path | None) -> bytes:
    if cache_dir:
        p = cache_dir / key
        if p.exists():
            return p.read_bytes()
    status, data = http_fetch(f"{CDN_BASE}/{key}")
    if status != 200:
        raise RuntimeError(f"GET {CDN_BASE}/{key} -> HTTP {status}")
    if cache_dir:
        p = cache_dir / key
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
    return data


def _collect_v1_dem_entries(
    body: str,
    pack_id: int,
    v1: dict,
) -> tuple[dict[int, tuple[bytes, tuple[bytes, int, int], int]], int]:
    if body == "moon" and (pack_id < 8 or pack_id >= 40):
        return {}, 0
    dem_raw: dict[int, tuple[bytes, tuple[bytes, int, int], int]] = {}
    v1_dem_bytes = 0
    for tkey, (payload, tid, _, _, _, aux) in v1["entries"].items():
        if decode_ecv3_key(tkey)[0] == 1:
            dem_raw[tkey] = (payload, v1["templates"][tid], aux)
            v1_dem_bytes += len(payload)
    return dem_raw, v1_dem_bytes


def _has_dem_child(dem_keys: dict[int, tuple], lvl: int, tx: int, ty: int) -> bool:
    nl = lvl + 1
    cx, cy = tx << 1, ty << 1
    for dy in (0, 1):
        for dx in (0, 1):
            if ((1 << 24) | (nl << 20) | ((cy + dy) << 10) | (cx + dx)) in dem_keys:
                return True
    return False


def _decode_and_encode_riesz_tile(
    body: str,
    bc: int,
    br: int,
    tkey: int,
    raw: tuple[bytes, tuple[bytes, int, int], int],
    parent_grad: tuple[np.ndarray, np.ndarray] | None,
    is_leaf: bool,
    w_lat: int,
    speed: int,
) -> tuple[int, dict | None, tuple[np.ndarray, np.ndarray] | None, tuple[float, float, float] | None]:
    obu, tpl, aux = raw
    _, gx_gt, gy_gt, gt_n, dx_m, dy_m = decode_v1_dem_tile(body, bc, br, tkey, obu, tpl, aux)
    return encode_riesz_tile(body, tkey, gx_gt, gy_gt, gt_n, dx_m, dy_m, parent_grad, is_leaf, w_lat, speed)


def _encode_riesz_pyramid(
    body: str,
    v1: dict,
    dem_raw: dict[int, tuple[bytes, tuple[bytes, int, int], int]],
    w_lat: int,
    speed: int,
    workers: int,
    templates: dict[int, tuple[bytes, int, int]],
    out_tiles: list[tuple[int, bytes, int, int, int, int, int]],
) -> tuple[int, int, int]:
    by_level: dict[int, list[int]] = {}
    for tk in dem_raw:
        by_level.setdefault(decode_ecv3_key(tk)[1], []).append(tk)

    bc, br = v1["base_cols"], v1["base_rows"]
    prev_level_grads: dict[int, tuple[np.ndarray, np.ndarray]] = {}
    riesz_dem_bytes = 0
    pruned_count = 0
    half_count = 0

    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        for lvl in sorted(by_level):
            cur_level_grads: dict[int, tuple[np.ndarray, np.ndarray]] = {}
            futs = []
            for tk in by_level[lvl]:
                _, _, tx, ty = decode_ecv3_key(tk)
                p_key = ((1 << 24) | ((lvl - 1) << 20) | ((ty >> 1) << 10) | (tx >> 1)) if lvl > 0 else -1
                is_leaf = not _has_dem_child(dem_raw, lvl, tx, ty)
                futs.append(
                    ex.submit(
                        _decode_and_encode_riesz_tile,
                        body,
                        bc,
                        br,
                        tk,
                        dem_raw[tk],
                        prev_level_grads.get(p_key),
                        is_leaf,
                        w_lat,
                        speed,
                    )
                )
            for fut in concurrent.futures.as_completed(futs):
                tk, rec, p_out, _ = fut.result()
                if rec is None:
                    pruned_count += 1
                    continue
                if rec["h"] == 256:
                    half_count += 1
                templates[rec["tpl_id"]] = rec["tpl"]
                out_tiles.append((tk, rec["obu"], rec["tpl_id"], 0, rec["q"], rec["flags"], rec["aux"]))
                riesz_dem_bytes += len(rec["obu"])
                if p_out is not None:
                    cur_level_grads[tk] = p_out
            # Free previous level's parent gradients as soon as this level finishes (~0.3 GB peak RAM!).
            prev_level_grads = cur_level_grads
    return riesz_dem_bytes, pruned_count, half_count


def repack_pack_riesz(
    body: str,
    pack_id: int,
    out_dir: Path,
    v1_namespace: str = "ecv3",
    vis_namespace: str = "ecv3-v2",
    speed: int = 6,
    workers: int | None = None,
    cache_dir: Path | None = None,
    upload: bool = False,
    dst_namespace: str = "ecv3-v2",
    cdn_dir: Path | None = None,
) -> dict:
    t0 = time.perf_counter()
    workers = workers or (os.cpu_count() or 8)
    v1_bytes = _fetch_cached_pack(pack_key(v1_namespace, body, pack_id), cache_dir)
    v1 = parse_ecv3(v1_bytes)
    try:
        vis = parse_ecv3(_fetch_cached_pack(pack_key(vis_namespace, body, pack_id), cache_dir))
    except RuntimeError:
        vis = v1

    templates: dict[int, tuple[bytes, int, int]] = dict(vis["templates"])
    out_tiles: list[tuple[int, bytes, int, int, int, int, int]] = []
    vis_bytes_tot = 0
    for tkey, (payload, tid, grain, qual, flags, aux) in vis["entries"].items():
        if decode_ecv3_key(tkey)[0] == 0:
            out_tiles.append((tkey, payload, tid, grain, qual, flags, aux))
            vis_bytes_tot += len(payload)

    dem_raw, v1_dem_bytes = _collect_v1_dem_entries(body, pack_id, v1)
    w_lat = target_width_for_lat(pack_lat_mid(body, pack_id))
    riesz_dem_bytes, pruned_count, half_count = _encode_riesz_pyramid(
        body, v1, dem_raw, w_lat, speed, workers, templates, out_tiles
    )

    out_path = out_dir / pack_key(dst_namespace, body, pack_id)
    out_size = write_ecv3_hilbert(out_path, v1, templates, out_tiles)
    if upload:
        assert cdn_dir is not None
        upload_r2_wrangler(pack_key(dst_namespace, body, pack_id), out_path, cdn_dir)

    return {
        "body": body,
        "pack_id": pack_id,
        "v1_total_mb": len(v1_bytes) / 1e6,
        "v1_dem_mb": v1_dem_bytes / 1e6,
        "vis_mb": vis_bytes_tot / 1e6,
        "riesz_dem_mb": riesz_dem_bytes / 1e6,
        "out_total_mb": out_size / 1e6,
        "dem_tiles": len(dem_raw),
        "pruned": pruned_count,
        "half_res": half_count,
        "seconds": time.perf_counter() - t0,
        "out_path": str(out_path),
    }


def _upload_and_cleanup(r2_key: str, out_path: Path, cdn_dir: Path, keep_local: bool, state_file: Path | None) -> str:
    upload_r2_wrangler(r2_key, out_path, cdn_dir)
    if not keep_local:
        out_path.unlink(missing_ok=True)
    if state_file is not None:
        with state_file.open("a", encoding="utf-8") as f:
            f.write(f"{r2_key}\n")
    return r2_key


def _build_pack_jobs(body: str, packs_arg: str) -> list[tuple[str, int]]:
    if packs_arg:
        if body == "all":
            raise SystemExit("--packs requires a specific --body")
        return [(body, int(tok.strip())) for tok in packs_arg.split(",") if tok.strip()]
    jobs: list[tuple[str, int]] = []
    for b in ["earth", "moon", "mars"] if body == "all" else [body]:
        ids = EARTH_LAND_PACK_IDS if b == "earth" else range(48)
        jobs.extend((b, pid) for pid in ids)
    return jobs


def main():
    ap = argparse.ArgumentParser(description="Repack ECV3 packs with Bounded Riesz 8-bit mono terrain tiles.")
    ap.add_argument("--body", choices=["earth", "moon", "mars", "all"], default="all")
    ap.add_argument("--packs", type=str, default="", help="Comma-separated pack IDs (only with single --body).")
    ap.add_argument("--out-dir", type=Path, default=Path("/tmp/ecv3-riesz-out"))
    ap.add_argument("--cache-dir", type=Path, default=None)
    ap.add_argument("--dst-namespace", type=str, default="ecv3-v2")
    ap.add_argument("--speed", type=int, default=6)
    ap.add_argument("--workers", type=int, default=os.cpu_count() or 8)
    ap.add_argument("--upload", action="store_true")
    ap.add_argument("--upload-workers", type=int, default=4)
    ap.add_argument("--keep-local", action="store_true")
    ap.add_argument("--state-file", type=Path, default=None, help="Resume log of already-uploaded R2 keys.")
    ap.add_argument("--cdn-dir", type=Path, default=Path(__file__).resolve().parents[2] / "cdn")
    args = ap.parse_args()

    done_keys: set[str] = set()
    if args.state_file and args.state_file.exists():
        done_keys = {ln.strip() for ln in args.state_file.read_text(encoding="utf-8").splitlines() if ln.strip()}

    all_jobs = _build_pack_jobs(args.body, args.packs)
    jobs = [(b, pid) for (b, pid) in all_jobs if pack_key(args.dst_namespace, b, pid) not in done_keys]
    if done_keys:
        print(f"Resuming: skipping {len(all_jobs) - len(jobs)} done packs, {len(jobs)} remaining.", flush=True)

    tot_v1_dem = tot_riesz_dem = tot_out = tot_v1 = tot_vis = 0.0
    t_all = time.perf_counter()
    pending_uploads: list[concurrent.futures.Future[str]] = []

    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, args.upload_workers)) as up_pool:
        for idx, (b, pid) in enumerate(jobs, 1):
            st = repack_pack_riesz(
                b,
                pid,
                args.out_dir,
                speed=args.speed,
                workers=args.workers,
                cache_dir=args.cache_dir,
                upload=False,
                dst_namespace=args.dst_namespace,
                cdn_dir=args.cdn_dir,
            )
            r2_key = pack_key(args.dst_namespace, b, pid)
            if args.upload:
                # Keep bounded in-flight uploads so /tmp never fills up
                while len(pending_uploads) >= max(4, args.upload_workers * 2):
                    pending_uploads.pop(0).result()
                pending_uploads.append(
                    up_pool.submit(
                        _upload_and_cleanup,
                        r2_key,
                        Path(st["out_path"]),
                        args.cdn_dir,
                        args.keep_local,
                        args.state_file,
                    )
                )
            tot_v1 += st["v1_total_mb"]
            tot_v1_dem += st["v1_dem_mb"]
            tot_vis += st["vis_mb"]
            tot_riesz_dem += st["riesz_dem_mb"]
            tot_out += st["out_total_mb"]
            ratio = (100.0 * st["riesz_dem_mb"] / st["v1_dem_mb"]) if st["v1_dem_mb"] > 0 else 0.0
            print(
                f"[{idx}/{len(jobs)}] {b:5s} p{pid:03d}: DEM {st['v1_dem_mb']:5.2f} -> {st['riesz_dem_mb']:5.2f} MB "
                f"({ratio:4.1f}% v1) | total {st['out_total_mb']:5.2f} MB | tiles={st['dem_tiles']} "
                f"(256={st['half_res']}, prune={st['pruned']}) | {st['seconds']:.1f}s",
                flush=True,
            )
        for fut in pending_uploads:
            fut.result()

    print(
        f"\nTOTAL ({len(jobs)} packs in {time.perf_counter() - t_all:.1f}s): "
        f"DEM {tot_v1_dem:.2f} -> {tot_riesz_dem:.2f} MB ({100 * tot_riesz_dem / max(tot_v1_dem, 1e-6):.1f}% v1) | "
        f"Visual {tot_vis:.2f} MB | Total {tot_v1:.2f} -> {tot_out:.2f} MB",
        flush=True,
    )


if __name__ == "__main__":
    main()
