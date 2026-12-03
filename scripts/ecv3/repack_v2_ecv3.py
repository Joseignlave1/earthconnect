#!/usr/bin/env python3
"""R2-to-R2 ECV3 v2 optimizer and Hilbert repacker.

Reads existing immutable `ecv3/{body}/{body}-ecv3-p*.ecv3` packs from the CDN
(never mutating `ecv3/`), applies v2 compression optimizations, and writes
Hilbert-ordered packs to `ecv3-v2/{body}/{body}-ecv3-p*.ecv3`:

1. Normal-space adaptive `HEIGHT10` (`q=48..64`, `s=6`, `tune=ssim`, `enable-qm=1`)
   with Nyquist pre-filtering on flat canopy-noisy Earth tiles, eliminating the
   flat-terrain noise inversion bug (~65-90% DEM reduction, <1.5 deg normal error).
2. Per-tile adaptive half-res `256x256` (or `min(w,256)x256`) leaf `HEIGHT10`
   on Moon L4 and smooth Earth L5 / Mars L3 tiles (gated by exact normal error).
3. High-latitude `cos(lat)` isotropic rectangular tiles (`256x512` at |lat|>=56 deg,
   `128x512` at |lat|>=75 deg) for both visual and DEM tiles.
4. Calibrated visual AVIF (`s=6`, `q=38..44`) + stripped dual-OBU coastal `RGBA8`
   (`flags = 1 | (alpha_tpl_id << 4)`) decoded natively by WebCodecs `VideoDecoder`.
5. Catmull-Rom / bicubic + p99-gated leaf pruning for flat visual and DEM tiles,
   plus dropping ignored Moon polar DEM tiles (`pack_id < 8` or `>= 40`).
"""

from __future__ import annotations

import argparse
import concurrent.futures
import io
import math
import os
import struct
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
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
        TPL_GRAY8,
        TPL_RGBA8,
        reassemble_avif,
        strip_avif_header,
    )
    from .repack_hilbert_ecv3 import ECV3_LAYOUT_HILBERT, hilbert2d
except ImportError:
    from earth_land_packs import EARTH_LAND_PACK_IDS
    from ecv3_format import (
        ECV3_MAGIC,
        ECV3_VERSION,
        GUTTER,
        INNER,
        TILE_SIZE,
        TPL_GRAY8,
        TPL_RGBA8,
        reassemble_avif,
        strip_avif_header,
    )
    from repack_hilbert_ecv3 import ECV3_LAYOUT_HILBERT, hilbert2d

CDN_BASE = "https://earth-connect-assets.pages.dev"
R2_BUCKET = "earth-connect-assets"
USER_AGENT = "earth-connect-ecv3-v2-repack/1.0"
FLAG_DUAL_OBU = 1

BODY_SPECS = {
    "earth": {"radius_m": 6_371_008.8, "relief": 2.6, "bands": 16, "lon_blks": 32, "pad": 3},
    "moon": {"radius_m": 1_737_400.0, "relief": 1.4, "bands": 12, "lon_blks": 4, "pad": 2},
    "mars": {"radius_m": 3_389_500.0, "relief": 1.8, "bands": 12, "lon_blks": 4, "pad": 2},
}

# Template ID mapping preserving `(tpl_id & 3)` pixel-kind convention:
#   0 = GRAY8, 1 = RGB8, 2 = legacy RGBA8, 3 = HEIGHT10.
TPL_IDS = {
    ("gray", 512, 512): 0,
    ("gray", 256, 512): 4,
    ("gray", 128, 512): 8,
    ("rgb", 512, 512): 1,
    ("rgb", 256, 512): 5,
    ("rgb", 128, 512): 9,
    ("height", 512, 512): 3,
    ("height", 256, 512): 7,
    ("height", 128, 512): 11,
    ("height", 256, 256): 15,
    ("height", 128, 256): 19,
}


def pack_key(namespace: str, body: str, pack_id: int) -> str:
    pad = BODY_SPECS[body]["pad"]
    return f"{namespace}/{body}/{body}-ecv3-p{pack_id:0{pad}d}.ecv3"


def pack_lat_mid(body: str, pack_id: int) -> float:
    spec = BODY_SPECS[body]
    band = pack_id // spec["lon_blks"]
    lat_step = 180.0 / spec["bands"]
    return 90.0 - (band + 0.5) * lat_step


def target_width_for_lat(lat_mid: float) -> int:
    alat = abs(lat_mid)
    if alat >= 75.0:
        return 128
    if alat >= 56.0:
        return 256
    return 512


def http_fetch(url: str, method: str = "GET", retries: int = 5) -> tuple[int, bytes]:
    last_err: Exception | None = None
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, method=method, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=180) as resp:
                return resp.status, b"" if method == "HEAD" else resp.read()
        except urllib.error.HTTPError as err:
            if err.code == 404:
                return 404, b""
            last_err = err
        except Exception as err:
            last_err = err
        time.sleep(min(1.5 * (attempt + 1), 8.0))
    raise RuntimeError(f"{method} {url} failed: {last_err}")


def upload_r2_wrangler(r2_key: str, file_path: Path, cdn_dir: Path) -> None:
    cmd = [
        "npx",
        "--yes",
        "wrangler@4.129.0",
        "r2",
        "object",
        "put",
        f"{R2_BUCKET}/{r2_key}",
        "--remote",
        "--file",
        str(file_path),
        "--content-type",
        "application/octet-stream",
        "--cache-control",
        "public, max-age=31536000, immutable",
    ]
    for attempt in range(4):
        res = subprocess.run(cmd, cwd=cdn_dir, capture_output=True, text=True)
        if res.returncode == 0:
            return
        if attempt == 3:
            raise RuntimeError(f"wrangler r2 put failed for {r2_key}: {res.stderr.strip()}")
        time.sleep(2.0 * (attempt + 1))


def height_to_normal(h_m: np.ndarray, dx_m: float, dy_m: float, relief: float) -> np.ndarray:
    """Separable exact replica of GPU HeightToNormalEncoder 5x5 Gaussian-derivative kernel."""
    px = np.pad(h_m, ((0, 0), (2, 2)), mode="edge")
    sx = px[:, :-4] + 4.0 * px[:, 1:-3] + 6.0 * px[:, 2:-2] + 4.0 * px[:, 3:-1] + px[:, 4:]
    dx = -px[:, :-4] - 2.0 * px[:, 1:-3] + 2.0 * px[:, 3:-1] + px[:, 4:]
    p_dx = np.pad(dx, ((2, 2), (0, 0)), mode="edge")
    gx = p_dx[:-4, :] + 4.0 * p_dx[1:-3, :] + 6.0 * p_dx[2:-2, :] + 4.0 * p_dx[3:-1, :] + p_dx[4:, :]
    p_sx = np.pad(sx, ((2, 2), (0, 0)), mode="edge")
    gy = -p_sx[:-4, :] - 2.0 * p_sx[1:-3, :] + 2.0 * p_sx[3:-1, :] + p_sx[4:, :]
    nx = -(gx * 0.0078125 * relief) / max(dx_m, 1.0)
    ny = (gy * 0.0078125 * relief) / max(dy_m, 1.0)
    inv = 1.0 / np.sqrt(nx * nx + ny * ny + 1.0)
    return np.stack([nx * inv, ny * inv, inv], axis=-1)[GUTTER:-GUTTER, GUTTER:-GUTTER]


def normal_error_stats(n0: np.ndarray, n1: np.ndarray) -> tuple[float, float, float]:
    dot = np.clip(np.sum(n0 * n1, axis=-1), -1.0, 1.0)
    ang = np.degrees(np.arccos(dot))
    return float(ang.mean()), float(np.percentile(ang, 95)), float(np.percentile(ang, 99))


def blur3x3_nyquist(h: np.ndarray) -> np.ndarray:
    """Mild [1,2,1]/4 separable Nyquist suppressor matching HeightToNormalEncoder's passband."""
    p = np.pad(h, 1, mode="edge")
    hx = 0.25 * p[:, :-2] + 0.5 * p[:, 1:-1] + 0.25 * p[:, 2:]
    return 0.25 * hx[:-2, :] + 0.5 * hx[1:-1, :] + 0.25 * hx[2:, :]


def box_downsample_f32(arr: np.ndarray, dst_w: int, dst_h: int) -> np.ndarray:
    h, w = arr.shape
    if w == dst_w and h == dst_h:
        return arr
    fx, fy = w // dst_w, h // dst_h
    return arr.reshape(dst_h, fy, dst_w, fx).mean(axis=(1, 3)).astype(np.float32)


def decode_height10_avif(avif_b: bytes) -> np.ndarray:
    """Fast 10-bit monochrome AVIF decode via avifdec -> raw Y4M (zero PNG overhead)."""
    with tempfile.TemporaryDirectory() as td:
        p_in = f"{td}/t.avif"
        p_out = f"{td}/t.y4m"
        Path(p_in).write_bytes(avif_b)
        subprocess.run(
            ["avifdec", "-j", "1", p_in, p_out],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        raw = Path(p_out).read_bytes()
    hdr_end = raw.find(b"FRAME\n") + 6
    header = raw[:hdr_end].decode("ascii", errors="ignore")
    w = h = TILE_SIZE
    for tok in header.split():
        if tok.startswith("W"):
            w = int(tok[1:])
        elif tok.startswith("H"):
            h = int(tok[1:])
    arr = np.frombuffer(raw[hdr_end : hdr_end + w * h * 2], dtype=np.uint16).reshape(h, w)
    return arr.astype(np.float32) * (1.0 / 1023.0)


def encode_height10_y4m(h01: np.ndarray, q: int, speed: int = 6) -> tuple[bytes, bytes, int, int]:
    """Encode float32 [0..1] height tile to stripped 10-bit monochrome AV1 OBU via Y4M."""
    h, w = h01.shape
    q10 = np.clip(np.rint(h01 * 1023.0), 0, 1023).astype(np.uint16)
    with tempfile.TemporaryDirectory() as td:
        p_in = f"{td}/h.y4m"
        p_out = f"{td}/h.avif"
        with open(p_in, "wb") as f:
            f.write(f"YUV4MPEG2 W{w} H{h} F1:1 Ip Cmono10 XCOLORRANGE=FULL\nFRAME\n".encode("ascii"))
            f.write(q10.tobytes())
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
    return strip_avif_header(avif_b)


def encode_visual_pillow(arr: np.ndarray, mode: str, q: int, speed: int = 6) -> tuple[bytes, bytes, int, int]:
    buf = io.BytesIO()
    Image.fromarray(arr, mode=mode).save(
        buf,
        format="AVIF",
        quality=q,
        speed=speed,
        codec="aom",
        max_threads=1,
    )
    return strip_avif_header(buf.getvalue())


def extract_parent_quadrant(parent: np.ndarray, tx: int, ty: int) -> np.ndarray:
    ox = GUTTER + (tx % 2) * (INNER // 2)
    oy = GUTTER + (ty % 2) * (INNER // 2)
    crop = parent[oy - 1 : oy + INNER // 2 + 1, ox - 1 : ox + INNER // 2 + 1]
    if crop.ndim == 3:
        mode = "RGBA" if crop.shape[2] == 4 else "RGB"
        return np.asarray(Image.fromarray(crop, mode=mode).resize((TILE_SIZE, TILE_SIZE), Image.Resampling.BICUBIC))
    mode = "F" if crop.dtype == np.float32 else "L"
    return np.asarray(Image.fromarray(crop, mode=mode).resize((TILE_SIZE, TILE_SIZE), Image.Resampling.BICUBIC))


def _upsample_bicubic(arr: np.ndarray, mode: str) -> np.ndarray:
    return np.asarray(Image.fromarray(arr, mode=mode).resize((TILE_SIZE, TILE_SIZE), Image.Resampling.BICUBIC))


def _visual_leaf_diff(img: np.ndarray, up: np.ndarray, mode: str) -> tuple[float, float, float]:
    c_in = img[GUTTER:-GUTTER, GUTTER:-GUTTER]
    u_in = up[GUTTER:-GUTTER, GUTTER:-GUTTER]
    if mode == "L":
        diff = np.abs(c_in.astype(np.float32) - u_in.astype(np.float32))
        return float(np.sqrt(np.mean(diff * diff))), float(np.percentile(diff, 99)), 0.0
    c_rgb = c_in[:, :, :3].astype(np.float32)
    u_rgb = u_in[:, :, :3].astype(np.float32)
    diff = np.abs(c_rgb - u_rgb).max(axis=-1)
    c_a = c_in[:, :, 3].astype(np.float32) if c_in.shape[2] == 4 else 255.0
    u_a = u_in[:, :, 3].astype(np.float32) if u_in.shape[2] == 4 else 255.0
    a_max = float(np.abs(c_a - u_a).max()) if (c_in.shape[2] == 4 or u_in.shape[2] == 4) else 0.0
    return float(np.sqrt(np.mean(diff * diff))), float(np.percentile(diff, 99)), a_max


def _encode_dual_rgba(
    enc_img: np.ndarray,
    target_w: int,
    q: int,
    speed: int,
    keep_decoded: bool,
) -> tuple[int, int, bytes, dict[int, tuple[bytes, int, int]], np.ndarray | None]:
    rgb_tid = TPL_IDS[("rgb", target_w, TILE_SIZE)]
    alpha_tid = TPL_IDS[("gray", target_w, TILE_SIZE)]
    r_hdr, r_obu, r_iloc, r_mdat = encode_visual_pillow(enc_img[:, :, :3], "RGB", q, speed=speed)
    a_hdr, a_obu, a_iloc, a_mdat = encode_visual_pillow(enc_img[:, :, 3], "L", 40, speed=speed)
    tpl_defs = {rgb_tid: (r_hdr, r_iloc, r_mdat), alpha_tid: (a_hdr, a_iloc, a_mdat)}
    payload = struct.pack("<I", len(r_obu)) + r_obu + a_obu
    flags = FLAG_DUAL_OBU | ((alpha_tid & 0x0F) << 4)
    decoded = None
    if keep_decoded:
        d_rgb = np.asarray(Image.open(io.BytesIO(reassemble_avif(r_hdr, r_iloc, r_mdat, r_obu))).convert("RGB"))
        d_a = np.asarray(Image.open(io.BytesIO(reassemble_avif(a_hdr, a_iloc, a_mdat, a_obu))).convert("L"))
        if target_w < TILE_SIZE:
            d_rgb = _upsample_bicubic(d_rgb, "RGB")
            d_a = _upsample_bicubic(d_a, "L")
        decoded = np.dstack([d_rgb, d_a])
    return rgb_tid, flags, payload, tpl_defs, decoded


def _process_visual_tile(task: tuple) -> dict | None:
    (
        key,
        lvl,
        tx,
        ty,
        orig_tid,
        orig_q,
        orig_obu,
        orig_tpl,
        target_w,
        speed,
        is_leaf,
        parent_img,
        keep_decoded,
    ) = task
    avif_orig = reassemble_avif(orig_tpl[0], orig_tpl[1], orig_tpl[2], orig_obu)
    mode = "L" if orig_tid == TPL_GRAY8 else ("RGBA" if orig_tid == TPL_RGBA8 else "RGB")
    img = np.asarray(Image.open(io.BytesIO(avif_orig)).convert(mode), dtype=np.uint8)

    rms = 12.0
    if is_leaf and parent_img is not None:
        rms, p99, a_max = _visual_leaf_diff(img, extract_parent_quadrant(parent_img, tx, ty), mode)
        if rms < 2.8 and p99 < 11.0 and a_max <= 8.0:
            return None

    q = 44 if lvl == 0 else (42 if not is_leaf else int(round(38 + float(np.clip((rms - 3.0) / 10.0, 0.0, 1.0)) * 4)))
    enc_img = (
        np.asarray(Image.fromarray(img, mode=mode).resize((target_w, TILE_SIZE), Image.Resampling.BOX))
        if target_w < TILE_SIZE
        else img
    )

    if mode == "RGBA":
        out_tid, flags, payload, tpl_defs, decoded = _encode_dual_rgba(enc_img, target_w, q, speed, keep_decoded)
    else:
        kind_name = "gray" if mode == "L" else "rgb"
        out_tid = TPL_IDS[(kind_name, target_w, TILE_SIZE)]
        hdr, obu, iloc, mdat = encode_visual_pillow(enc_img, mode, q, speed=speed)
        if target_w == TILE_SIZE and len(obu) >= len(orig_obu) and orig_tpl[0]:
            hdr, iloc, mdat = orig_tpl
            obu, q, out_tid = orig_obu, orig_q, orig_tid
        tpl_defs = {out_tid: (hdr, iloc, mdat)}
        payload, flags, decoded = obu, 0, None
        if keep_decoded:
            d_im = np.asarray(Image.open(io.BytesIO(reassemble_avif(hdr, iloc, mdat, obu))).convert(mode))
            decoded = _upsample_bicubic(d_im, mode) if target_w < TILE_SIZE else d_im

    return {
        "key": key,
        "lvl": lvl,
        "tx": tx,
        "ty": ty,
        "kind": 0,
        "tpl_id": out_tid,
        "flags": flags,
        "q": q,
        "aux": 0,
        "payload": payload,
        "tpl_defs": tpl_defs,
        "decoded": decoded,
        "orig_len": len(orig_obu),
    }


def _process_height_tile(task: tuple) -> dict | None:
    (
        body,
        key,
        lvl,
        tx,
        ty,
        orig_obu,
        orig_tpl,
        aux,
        target_w,
        speed,
        dx_m,
        dy_m,
        relief,
        is_leaf,
        parent_dem_m,
        keep_decoded,
    ) = task
    lo_m, span_m = struct.unpack("<ee", struct.pack("<I", aux))
    lo_m = float(lo_m)
    span_m = max(1.0, float(span_m))

    avif_orig = reassemble_avif(orig_tpl[0], orig_tpl[1], orig_tpl[2], orig_obu)
    h0 = decode_height10_avif(avif_orig)
    n0 = height_to_normal(h0 * span_m, dx_m, dy_m, relief)

    if is_leaf and parent_dem_m is not None:
        up_m = extract_parent_quadrant(parent_dem_m, tx, ty)
        n_parent = height_to_normal(up_m, dx_m, dy_m, relief)
        mean_e, _, p99_e = normal_error_stats(n0, n_parent)
        if mean_e < 1.25 and p99_e < 4.0:
            return None

    slopes = np.degrees(np.arccos(np.clip(n0[:, :, 2], -1.0, 1.0)))
    p90_slope = float(np.percentile(slopes, 90))

    h_src = h0
    if body == "earth" and p90_slope < 7.0 and span_m < 200.0:
        h_src = blur3x3_nyquist(h0)

    if p90_slope < 5.0:
        q = 48
    elif p90_slope < 12.0:
        q = 54
    elif p90_slope < 22.0:
        q = 58
    else:
        q = 64

    dst_w, dst_h = target_w, TILE_SIZE
    if is_leaf:
        half_w, half_h = min(target_w, 256), 256
        if body == "moon":
            dst_w, dst_h = half_w, half_h
        else:
            cand = box_downsample_f32(h_src, half_w, half_h)
            up_cand = _upsample_bicubic(cand, "F")
            n_cand = height_to_normal(up_cand * span_m, dx_m, dy_m, relief)
            m_e, p95_e, _ = normal_error_stats(n0, n_cand)
            if m_e < 1.8 and p95_e < 4.5:
                dst_w, dst_h = half_w, half_h

    enc_h = box_downsample_f32(h_src, dst_w, dst_h)
    out_tid = TPL_IDS[("height", dst_w, dst_h)]
    hdr, obu, iloc, mdat = encode_height10_y4m(enc_h, q, speed=speed)

    decoded_m = None
    if keep_decoded:
        dec01 = decode_height10_avif(reassemble_avif(hdr, iloc, mdat, obu))
        if dec01.shape != (TILE_SIZE, TILE_SIZE):
            dec01 = _upsample_bicubic(dec01, "F")
        decoded_m = (lo_m + dec01 * span_m).astype(np.float32)

    return {
        "key": key,
        "lvl": lvl,
        "tx": tx,
        "ty": ty,
        "kind": 1,
        "tpl_id": out_tid,
        "flags": 0,
        "q": q,
        "aux": aux,
        "payload": obu,
        "tpl_defs": {out_tid: (hdr, iloc, mdat)},
        "decoded": decoded_m,
        "orig_len": len(orig_obu),
    }


def _check_template_compat(reg: tuple[bytes, int, int], cand: tuple[bytes, int, int], tid: int) -> None:
    rh, ri, rm = reg
    ch, ci, cm = cand
    if len(rh) != len(ch) or ri != ci or rm != cm:
        raise ValueError(f"Template {tid} header layout mismatch: ({len(rh)},{ri},{rm}) vs ({len(ch)},{ci},{cm})")
    rb = bytearray(rh)
    cb = bytearray(ch)
    rb[ri : ri + 4] = b"\x00\x00\x00\x00"
    rb[rm : rm + 4] = b"\x00\x00\x00\x00"
    cb[ci : ci + 4] = b"\x00\x00\x00\x00"
    cb[cm : cm + 4] = b"\x00\x00\x00\x00"
    if rb != cb:
        raise ValueError(f"Template {tid} bytes diverged outside iloc/mdat length fields")


def parse_ecv3_pack(data: bytes) -> tuple[tuple, dict[int, tuple[bytes, int, int]], list[tuple]]:
    hdr_fields = struct.unpack_from("<4sIHHHHHHHHII", data, 0)
    magic, ver, _, _, _, _, _, _, _, tpl_cnt, tile_cnt, _ = hdr_fields
    if magic != ECV3_MAGIC or ver != ECV3_VERSION:
        raise ValueError(f"Bad ECV3 header: {magic!r} v{ver}")
    pos = 32
    tpls: dict[int, tuple[bytes, int, int]] = {}
    for _ in range(tpl_cnt):
        tid, tlen, ioff, moff = struct.unpack_from("<HHHH", data, pos)
        pos += 8
        tpls[tid] = (data[pos : pos + tlen], ioff, moff)
        pos += tlen
        pos += (-(pos - 32)) % 4
    entries = []
    for i in range(tile_cnt):
        tkey, off, ln, meta, aux = struct.unpack_from("<IIIII", data, pos + i * 20)
        kind = (tkey >> 24) & 0xFF
        lvl = (tkey >> 20) & 0xF
        ty = (tkey >> 10) & 0x3FF
        tx = tkey & 0x3FF
        tid = (meta >> 24) & 0xFF
        q = (meta >> 8) & 0xFF
        entries.append((tkey, kind, lvl, tx, ty, tid, q, aux, data[off : off + ln]))
    return hdr_fields, tpls, entries


def write_v2_hilbert_pack(
    out_path: Path,
    hdr_fields: tuple,
    templates: dict[int, tuple[bytes, int, int]],
    records: list[dict],
) -> int:
    _, _, body_id, pack_id, ts, gut, bc, br, lc, _, _, _ = hdr_fields
    deep_by_kind: dict[int, int] = {}
    max_lvl = 0
    for r in records:
        if r["lvl"] > deep_by_kind.get(r["kind"], -1):
            deep_by_kind[r["kind"]] = r["lvl"]
        if r["lvl"] > max_lvl:
            max_lvl = r["lvl"]
    min_deep = min(deep_by_kind.values()) if deep_by_kind else 0

    def sort_key(r: dict) -> tuple[int, int, int, int]:
        lvl, tx, ty, kind = r["lvl"], r["tx"], r["ty"], r["kind"]
        if lvl < min_deep:
            return (lvl, hilbert2d(tx, ty), kind, 0)
        sh = max_lvl - lvl
        return (99, hilbert2d(tx << sh, ty << sh), lvl, kind)

    records.sort(key=sort_key)

    tpl_items = sorted(templates.items(), key=lambda kv: kv[0])
    tpl_section = bytearray()
    for tid, (tbytes, ioff, moff) in tpl_items:
        tpl_section += struct.pack("<HHHH", tid, len(tbytes), ioff, moff)
        tpl_section += tbytes
        pad = (-len(tpl_section)) % 4
        if pad:
            tpl_section += b"\x00" * pad

    idx_start = 32 + len(tpl_section)
    data_offset = idx_start + len(records) * 20
    idx_buf = bytearray()
    cur_off = data_offset
    for r in records:
        meta = ((r["tpl_id"] & 0xFF) << 24) | ((r["q"] & 0xFF) << 8) | (r["flags"] & 0xFF)
        ln = len(r["payload"])
        idx_buf += struct.pack("<IIIII", r["key"], cur_off, ln, meta, r["aux"])
        cur_off += ln

    hdr = struct.pack(
        "<4sIHHHHHHHHII",
        ECV3_MAGIC,
        ECV3_VERSION,
        body_id,
        pack_id,
        ts,
        gut,
        bc,
        br,
        lc,
        len(tpl_items),
        len(records),
        ECV3_LAYOUT_HILBERT,
    )
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = out_path.with_suffix(".ecv3.tmp")
    with open(tmp, "wb") as f:
        f.write(hdr)
        f.write(tpl_section)
        f.write(idx_buf)
        for r in records:
            f.write(r["payload"])
    tmp.replace(out_path)
    return out_path.stat().st_size


def _register_templates(
    templates: dict[int, tuple[bytes, int, int]],
    tpl_defs: dict[int, tuple[bytes, int, int]],
) -> None:
    for tid, tdef in tpl_defs.items():
        if tid in templates:
            _check_template_compat(templates[tid], tdef, tid)
        else:
            templates[tid] = tdef


def _run_visual_levels(
    vis_by_lvl: dict[int, list[tuple]],
    orig_tpls: dict[int, tuple[bytes, int, int]],
    target_w: int,
    speed: int,
    pool: concurrent.futures.ProcessPoolExecutor,
    templates: dict[int, tuple[bytes, int, int]],
    records: list[dict],
) -> int:
    max_lvl = max(vis_by_lvl.keys(), default=-1)
    parents: dict[tuple[int, int], np.ndarray] = {}
    pruned = 0
    for lvl in sorted(vis_by_lvl.keys()):
        is_leaf = lvl == max_lvl and lvl > 0
        keep_dec = lvl == max_lvl - 1
        futs = [
            pool.submit(
                _process_visual_tile,
                (
                    tkey,
                    lvl,
                    tx,
                    ty,
                    tid,
                    q,
                    obu,
                    orig_tpls[tid],
                    target_w,
                    speed,
                    is_leaf,
                    parents.get((tx // 2, ty // 2)) if is_leaf else None,
                    keep_dec,
                ),
            )
            for (tkey, _, _, tx, ty, tid, q, _, obu) in vis_by_lvl[lvl]
        ]
        next_parents: dict[tuple[int, int], np.ndarray] = {}
        for fut in concurrent.futures.as_completed(futs):
            res = fut.result()
            if res is None:
                pruned += 1
                continue
            _register_templates(templates, res["tpl_defs"])
            if res["decoded"] is not None:
                next_parents[(res["tx"], res["ty"])] = res["decoded"]
                res["decoded"] = None
            records.append(res)
        parents = next_parents if keep_dec else {}
    return pruned


def _run_height_levels(
    body: str,
    dem_by_lvl: dict[int, list[tuple]],
    orig_tpls: dict[int, tuple[bytes, int, int]],
    bc: int,
    br: int,
    cos_lat: float,
    target_w: int,
    speed: int,
    pool: concurrent.futures.ProcessPoolExecutor,
    templates: dict[int, tuple[bytes, int, int]],
    records: list[dict],
) -> int:
    spec = BODY_SPECS[body]
    max_lvl = max(dem_by_lvl.keys(), default=-1)
    parents: dict[tuple[int, int], np.ndarray] = {}
    pruned = 0
    for lvl in sorted(dem_by_lvl.keys()):
        is_leaf = lvl == max_lvl and lvl > 0
        keep_dec = lvl == max_lvl - 1
        dy_m = (math.pi * spec["radius_m"]) / ((br << lvl) * INNER)
        dx_m = (2.0 * math.pi * spec["radius_m"] * cos_lat) / ((bc << lvl) * INNER)
        futs = [
            pool.submit(
                _process_height_tile,
                (
                    body,
                    tkey,
                    lvl,
                    tx,
                    ty,
                    obu,
                    orig_tpls[tid],
                    aux,
                    target_w,
                    speed,
                    dx_m,
                    dy_m,
                    spec["relief"],
                    is_leaf,
                    parents.get((tx // 2, ty // 2)) if is_leaf else None,
                    keep_dec,
                ),
            )
            for (tkey, _, _, tx, ty, tid, _, aux, obu) in dem_by_lvl[lvl]
        ]
        next_parents: dict[tuple[int, int], np.ndarray] = {}
        for fut in concurrent.futures.as_completed(futs):
            res = fut.result()
            if res is None:
                pruned += 1
                continue
            _register_templates(templates, res["tpl_defs"])
            if res["decoded"] is not None:
                next_parents[(res["tx"], res["ty"])] = res["decoded"]
                res["decoded"] = None
            records.append(res)
        parents = next_parents if keep_dec else {}
    return pruned


def _prefetch_sources(
    todo: list[tuple[str, int]],
    cache_dir: Path,
    workers: int,
) -> None:
    if not todo:
        return
    missing = [
        (pack_key("ecv3", body, pid), cache_dir / pack_key("ecv3", body, pid))
        for body, pid in todo
        if not (cache_dir / pack_key("ecv3", body, pid)).exists()
    ]
    if not missing:
        print(f"All {len(todo)} source packs already cached in {cache_dir}.", flush=True)
        return
    t0 = time.perf_counter()
    done = 0
    total_bytes = 0
    print(f"Prefetching {len(missing)}/{len(todo)} source packs with {workers} parallel streams...", flush=True)

    def download_one(item: tuple[str, Path]) -> int:
        key, dst = item
        st, raw = http_fetch(f"{CDN_BASE}/{key}", method="GET")
        if st != 200:
            raise RuntimeError(f"Failed GET {key}: HTTP {st}")
        dst.parent.mkdir(parents=True, exist_ok=True)
        tmp = dst.with_suffix(".ecv3.part")
        tmp.write_bytes(raw)
        tmp.replace(dst)
        return len(raw)

    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, workers)) as ex:
        futs = [ex.submit(download_one, item) for item in missing]
        for fut in concurrent.futures.as_completed(futs):
            total_bytes += fut.result()
            done += 1
            if done % 25 == 0 or done == len(missing):
                dt = max(0.01, time.perf_counter() - t0)
                print(
                    f"  [prefetch] {done:3d}/{len(missing)} packs | "
                    f"{total_bytes / 1e6:6.1f} MB | {total_bytes / 1e6 / dt:5.1f} MB/s ({dt:.1f}s)",
                    flush=True,
                )


def repack_pack(
    body: str,
    pack_id: int,
    cache_dir: Path,
    out_dir: Path,
    speed: int,
    pool: concurrent.futures.ProcessPoolExecutor,
) -> dict:
    src_key = pack_key("ecv3", body, pack_id)
    dst_key = pack_key("ecv3-v2", body, pack_id)
    src_path = cache_dir / src_key
    out_path = out_dir / dst_key

    t0 = time.perf_counter()
    raw = src_path.read_bytes() if src_path.exists() else http_fetch(f"{CDN_BASE}/{src_key}", method="GET")[1]

    hdr_fields, orig_tpls, entries = parse_ecv3_pack(raw)
    bc, br = hdr_fields[6], hdr_fields[7]
    lat_mid = pack_lat_mid(body, pack_id)
    target_w = target_width_for_lat(lat_mid)
    cos_lat = max(math.cos(math.radians(lat_mid)), 0.05)

    vis_by_lvl: dict[int, list[tuple]] = {}
    dem_by_lvl: dict[int, list[tuple]] = {}
    dropped_polar = 0
    for e in entries:
        if e[1] == 0:
            vis_by_lvl.setdefault(e[2], []).append(e)
        elif body == "moon" and (pack_id < 8 or pack_id >= 40):
            dropped_polar += 1
        else:
            dem_by_lvl.setdefault(e[2], []).append(e)

    templates: dict[int, tuple[bytes, int, int]] = {}
    records: list[dict] = []
    pruned_vis = _run_visual_levels(vis_by_lvl, orig_tpls, target_w, speed, pool, templates, records)
    pruned_dem = _run_height_levels(
        body,
        dem_by_lvl,
        orig_tpls,
        bc,
        br,
        cos_lat,
        target_w,
        speed,
        pool,
        templates,
        records,
    )

    new_sz = write_v2_hilbert_pack(out_path, hdr_fields, templates, records)
    return {
        "key": dst_key,
        "path": out_path,
        "orig_bytes": len(raw),
        "new_bytes": new_sz,
        "orig_tiles": len(entries),
        "new_tiles": len(records),
        "pruned_vis": pruned_vis,
        "pruned_dem": pruned_dem + dropped_polar,
        "target_w": target_w,
        "secs": time.perf_counter() - t0,
    }


def _existing_remote_keys(targets: list[tuple[str, int]]) -> set[str]:
    keys = [pack_key("ecv3-v2", body, pid) for body, pid in targets]

    def check(k: str) -> str | None:
        return k if http_fetch(f"{CDN_BASE}/{k}", method="HEAD", retries=3)[0] == 200 else None

    existing: set[str] = set()
    with concurrent.futures.ThreadPoolExecutor(max_workers=24) as ex:
        for hit in ex.map(check, keys):
            if hit:
                existing.add(hit)
    return existing


def _upload_and_cleanup(r2_key: str, out_path: Path, cdn_dir: Path, keep_local: bool) -> str:
    upload_r2_wrangler(r2_key, out_path, cdn_dir)
    if not keep_local:
        out_path.unlink(missing_ok=True)
    return r2_key


def list_targets(bodies: list[str], pack_filter: set[int] | None) -> list[tuple[str, int]]:
    out: list[tuple[str, int]] = []
    for body in bodies:
        ids = list(EARTH_LAND_PACK_IDS) if body == "earth" else list(range(48))
        for pid in ids:
            if pack_filter is None or pid in pack_filter:
                out.append((body, pid))
    return out


def _drain_uploads(pending: list[concurrent.futures.Future], max_pending: int) -> None:
    while len(pending) > max_pending:
        done, not_done = concurrent.futures.wait(pending, return_when=concurrent.futures.FIRST_COMPLETED)
        for fut in done:
            fut.result()
        pending[:] = list(not_done)


def _build_arg_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(description="R2-to-R2 ECV3 v2 optimizer & Hilbert repacker")
    ap.add_argument("--bodies", default="moon,mars,earth", help="Comma-separated bodies")
    ap.add_argument("--packs", default="", help="Optional comma-separated pack IDs")
    ap.add_argument("--workers", type=int, default=os.cpu_count() or 8)
    ap.add_argument("--pack-concurrency", type=int, default=6, help="Concurrent packs feeding the CPU pool")
    ap.add_argument("--prefetch-workers", type=int, default=24, help="Parallel HTTP streams for upfront download")
    ap.add_argument("--upload-workers", type=int, default=8)
    ap.add_argument("--speed", type=int, default=6, help="AV1 encoder speed preset (6=max comp, 8=fast)")
    ap.add_argument("--cache-dir", default=str(Path.home() / ".cache/ecv3-v1"))
    ap.add_argument("--out-dir", default="/tmp/ecv3-v2")
    ap.add_argument("--upload", action="store_true", help="Upload to R2 under ecv3-v2/ via wrangler")
    ap.add_argument("--keep-local", action="store_true", help="Keep local files after uploading")
    ap.add_argument("--force", action="store_true", help="Overwrite existing local/R2 ecv3-v2 packs")
    return ap


def main() -> int:
    args = _build_arg_parser().parse_args()
    bodies = [b.strip() for b in args.bodies.split(",") if b.strip()]
    pack_filter = {int(x) for x in args.packs.split(",") if x.strip()} if args.packs else None
    targets = list_targets(bodies, pack_filter)
    cache_dir = Path(args.cache_dir)
    out_dir = Path(args.out_dir)
    cdn_dir = Path(__file__).resolve().parents[2] / "cdn"

    existing_remote = _existing_remote_keys(targets) if (args.upload and not args.force) else set()
    todo = [
        (b, p)
        for (b, p) in targets
        if pack_key("ecv3-v2", b, p) not in existing_remote
        and (args.force or args.upload or not (out_dir / pack_key("ecv3-v2", b, p)).exists())
    ]
    skipped = len(targets) - len(todo)
    _prefetch_sources(todo, cache_dir, args.prefetch_workers)

    tot_orig = tot_new = ok = 0
    t_all = time.perf_counter()
    print(
        f"Repacking {len(todo)}/{len(targets)} packs (skipped={skipped}, workers={args.workers}, "
        f"packs_in_flight={args.pack_concurrency}, speed={args.speed}, upload={args.upload})...",
        flush=True,
    )
    pending_uploads: list[concurrent.futures.Future] = []
    with (
        concurrent.futures.ProcessPoolExecutor(max_workers=args.workers) as pool,
        concurrent.futures.ThreadPoolExecutor(max_workers=max(1, args.pack_concurrency)) as pack_pool,
        concurrent.futures.ThreadPoolExecutor(max_workers=max(1, args.upload_workers)) as up_pool,
    ):
        pack_futs = [pack_pool.submit(repack_pack, b, p, cache_dir, out_dir, args.speed, pool) for b, p in todo]
        for fut in concurrent.futures.as_completed(pack_futs):
            info = fut.result()
            if args.upload:
                pending_uploads.append(
                    up_pool.submit(_upload_and_cleanup, info["key"], info["path"], cdn_dir, args.keep_local)
                )
                _drain_uploads(pending_uploads, max_pending=args.upload_workers + 4)
            ok += 1
            tot_orig += info["orig_bytes"]
            tot_new += info["new_bytes"]
            pct = info["new_bytes"] / max(1, info["orig_bytes"]) * 100.0
            print(
                f"[{ok:3d}/{len(todo)}] {info['key']:36s} "
                f"{info['orig_bytes'] / 1e6:5.2f} -> {info['new_bytes'] / 1e6:5.2f} MB ({pct:4.1f}%) | "
                f"tiles {info['orig_tiles']:4d}->{info['new_tiles']:4d} "
                f"(prune v={info['pruned_vis']}, d={info['pruned_dem']}, w={info['target_w']}) | "
                f"{info['secs']:.1f}s",
                flush=True,
            )
        _drain_uploads(pending_uploads, max_pending=0)

    dt_all = time.perf_counter() - t_all
    if ok:
        print(
            f"\nDONE in {dt_all:.1f}s | ok={ok} skipped={skipped} | "
            f"{tot_orig / 1e6:.1f} -> {tot_new / 1e6:.1f} MB ({tot_new / max(1, tot_orig) * 100:.1f}%)",
            flush=True,
        )
    else:
        print(f"\nDONE in {dt_all:.1f}s | all {skipped} packs skipped.", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
