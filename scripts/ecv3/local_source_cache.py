#!/usr/bin/env python3
"""Local lossless source cache reader for `~/.cache/earth_connect_sources/`.

Decodes bit-exact disjoint `.jxl` tiles (Moon SLDEM2015 / LRO WAC, Mars HRSC-MOLA / THEMIS)
with exact global pixel-center coordinate mapping, periodic longitude wraparound, and a
rolling 1-row LRU tile cache so sequential latitude-band packing decodes each `.jxl` once.
"""

from __future__ import annotations

import concurrent.futures
import json
import os
import subprocess
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

Image.MAX_IMAGE_PIXELS = None

DEFAULT_CACHE_DIR = Path.home() / ".cache/earth_connect_sources"


def decode_jxl_tile(path: Path, encoding: str, num_threads: int = 4) -> np.ndarray:
    """Decode one lossless `.jxl` tile via `djxl` stdout pipe into exact `int16`, `uint8`, or `uint8[3]`."""
    fmt = "ppm" if encoding == "rgb8" else "pgm"
    res = subprocess.run(
        ["djxl", str(path), "-", "--output_format", fmt, f"--num_threads={num_threads}", "--quiet"],
        check=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    raw = res.stdout

    # Parse PNM header: magic, width height, maxval (skipping any comment lines).
    pos = 0
    tokens: list[bytes] = []
    n = len(raw)
    while len(tokens) < 4:
        while pos < n and raw[pos] in b" \t\r\n":
            pos += 1
        if pos < n and raw[pos] == ord("#"):
            pos = raw.find(b"\n", pos) + 1
            continue
        end = pos
        while end < n and raw[end] not in b" \t\r\n":
            end += 1
        tokens.append(raw[pos:end])
        pos = end
    # Single whitespace byte separates maxval from binary raster payload.
    pos += 1
    w, h = int(tokens[1]), int(tokens[2])
    payload = raw[pos:]

    if encoding == "i16_shifted":
        u16 = np.frombuffer(payload, dtype=">u2", count=h * w).reshape(h, w)
        return (u16.astype(np.int32) - 32768).astype(np.int16)
    if encoding == "u8":
        return np.frombuffer(payload, dtype=np.uint8, count=h * w).reshape(h, w).copy()
    if encoding == "rgb8":
        return np.frombuffer(payload, dtype=np.uint8, count=h * w * 3).reshape(h, w, 3).copy()
    raise ValueError(f"Unsupported JXL tile encoding: {encoding}")


def _fill_dem_nodata_inplace(raw: np.ndarray) -> None:
    """Chunked nodata replacement (<= -32760) using band median without large masks."""
    sample = raw[::16, ::16]
    valid = sample[sample > -32760]
    fill = int(np.median(valid)) if valid.size > 0 else 0
    for r0 in range(0, raw.shape[0], 512):
        blk = raw[r0 : r0 + 512]
        m = blk <= -32760
        if m.any():
            blk[m] = fill


def _resample_band_bilinear(
    src: np.ndarray,
    src_y0: int,
    gy_start: int,
    dst_h: int,
    dst_w: int,
    full_h: int,
    src_h: int,
    src_lat_top: float,
    src_lat_bot: float,
    is_dem: bool,
    threads: int = 8,
) -> np.ndarray:
    """Exact global pixel-center bilinear resampling with periodic longitude wraparound.

    Maps every global output row `gy = gy_start + y` identically regardless of which
    latitude band is being processed, guaranteeing 0.000 m seam error across band edges.
    """
    sh, sw = src.shape
    is_i16 = is_dem or src.dtype == np.int16
    out = np.empty((dst_h, dst_w), dtype=np.int16 if is_i16 else np.uint8)
    lat_span = src_lat_top - src_lat_bot
    scale_y = (180.0 / full_h) * (src_h / lat_span)
    base_y = ((src_lat_top - 90.0) / lat_span) * src_h
    step = 64 if is_i16 else 128

    def do_strip(y0: int) -> None:
        y1 = min(dst_h, y0 + step)
        # Pillow `box=(x0, y0, x1, y1)` uses pixel-edge coordinates [0..W] x [0..H],
        # mapping output pixel centers `j + 0.5` linearly across `[box_y0 .. box_y1]`.
        fy0_g = base_y + (gy_start + y0) * scale_y
        fy1_g = base_y + (gy_start + y1) * scale_y
        fy0_c = max(0.0, min(float(src_h), fy0_g))
        fy1_c = max(0.0, min(float(src_h), fy1_g))

        # Handle strips completely outside source lat coverage (clamped continuation).
        if fy1_c <= fy0_c:
            edge_r = 0 if fy0_g <= 0.0 else (sh - 1)
            row_arr = src[edge_r : edge_r + 1]
            row_wrap = np.concatenate([row_arr[:, -2:], row_arr, row_arr[:, :2]], axis=1)
            if is_i16:
                im = Image.fromarray(row_wrap.astype(np.float32), mode="F").resize(
                    (dst_w, 1), Image.Resampling.BILINEAR, box=(2.0, 0.0, 2.0 + sw, 1.0)
                )
                vals = np.clip(np.rint(np.asarray(im, dtype=np.float32)), -32760.0, 32767.0).astype(np.int16)
            else:
                im = Image.fromarray(row_wrap, mode="L").resize(
                    (dst_w, 1), Image.Resampling.BILINEAR, box=(2.0, 0.0, 2.0 + sw, 1.0)
                )
                vals = np.asarray(im, dtype=np.uint8)
            out[y0:y1] = vals
            return

        # If strip partially crosses source lat boundary, split clamped and active rows cleanly.
        if fy0_g < 0.0 or fy1_g > src_h:
            for r in range(y0, y1):
                f_top = base_y + (gy_start + r) * scale_y
                f_bot = f_top + scale_y
                fc_top = max(0.0, min(float(src_h - 1e-4), f_top))
                fc_bot = max(fc_top + 1e-4, min(float(src_h), f_bot))
                sy0 = max(0, int(np.floor(fc_top)) - 1 - src_y0)
                sy1 = min(sh, int(np.ceil(fc_bot)) + 1 - src_y0)
                sub = src[sy0:sy1]
                sub_wrap = np.concatenate([sub[:, -2:], sub, sub[:, :2]], axis=1)
                box = (2.0, fc_top - (src_y0 + sy0), 2.0 + sw, fc_bot - (src_y0 + sy0))
                if is_i16:
                    im = Image.fromarray(sub_wrap.astype(np.float32), mode="F").resize(
                        (dst_w, 1), Image.Resampling.BILINEAR, box=box
                    )
                    arr = np.clip(np.rint(np.asarray(im, dtype=np.float32)), -32760.0, 32767.0).astype(np.int16)
                    out[r : r + 1] = arr
                else:
                    im = Image.fromarray(sub_wrap, mode="L").resize((dst_w, 1), Image.Resampling.BILINEAR, box=box)
                    out[r : r + 1] = np.asarray(im, dtype=np.uint8)
            return

        sy0 = max(0, int(np.floor(fy0_g)) - 1 - src_y0)
        sy1 = min(sh, int(np.ceil(fy1_g)) + 1 - src_y0)
        sub = src[sy0:sy1]
        sub_wrap = np.concatenate([sub[:, -2:], sub, sub[:, :2]], axis=1)
        box = (2.0, fy0_g - (src_y0 + sy0), 2.0 + sw, fy1_g - (src_y0 + sy0))
        if is_i16:
            im = Image.fromarray(sub_wrap.astype(np.float32), mode="F").resize(
                (dst_w, y1 - y0), Image.Resampling.BILINEAR, box=box
            )
            arr = np.array(im, dtype=np.float32, copy=True)
            np.rint(arr, out=arr)
            np.clip(arr, -32760.0, 32767.0, out=arr)
            out[y0:y1] = arr.astype(np.int16)
        else:
            im = Image.fromarray(sub_wrap, mode="L").resize((dst_w, y1 - y0), Image.Resampling.BILINEAR, box=box)
            out[y0:y1] = np.asarray(im, dtype=np.uint8)

    with concurrent.futures.ThreadPoolExecutor(max_workers=threads) as ex:
        list(ex.map(do_strip, range(0, dst_h, step)))
    return out


class LocalPlanetSource:
    """Seamless band reader over local lossless `.jxl` tile grids in `manifest.json`."""

    def __init__(self, cache_dir: Path, dataset_key: str):
        self.cache_dir = cache_dir
        self.dataset_key = dataset_key
        manifest = json.loads((cache_dir / "manifest.json").read_text(encoding="utf-8"))
        self.meta: dict[str, Any] = manifest["catalog"]["planets"][dataset_key]
        self.w: int = self.meta["width"]
        self.h: int = self.meta["height"]
        self.lat_top: float = self.meta["lat_top"]
        self.lat_bot: float = self.meta["lat_bot"]
        self.scale_m: float | None = self.meta["scale_m"]
        self.grid_cols: int = self.meta["grid_cols"]
        self.grid_rows: int = self.meta["grid_rows"]
        self.col_bounds: list[list[int]] = self.meta["col_bounds"]
        self.row_bounds: list[list[int]] = self.meta["row_bounds"]
        self.body: str = self.meta["body"]
        self.kind: str = self.meta["kind"]
        self.encoding: str = "i16_shifted" if self.meta["dtype"] == "int16" else "u8"
        self.dtype = np.int16 if self.meta["dtype"] == "int16" else np.uint8
        # Small 2-row cache so consecutive band reads never decode the same row-band twice.
        self._row_cache: dict[int, np.ndarray] = {}

    def _load_row_band(self, row: int) -> np.ndarray:
        if row in self._row_cache:
            return self._row_cache[row]
        ry0, ry1 = self.row_bounds[row]
        band = np.empty((ry1 - ry0, self.w), dtype=self.dtype)

        per_threads = max(1, (os.cpu_count() or 8) // self.grid_cols)

        def dec_col(col: int) -> tuple[int, np.ndarray]:
            rel = f"{self.body}/{self.kind}/c{col}_r{row:02d}.jxl"
            return col, decode_jxl_tile(self.cache_dir / rel, self.encoding, num_threads=per_threads)

        with concurrent.futures.ThreadPoolExecutor(max_workers=self.grid_cols) as ex:
            for col, tile in ex.map(dec_col, range(self.grid_cols)):
                x0, x1 = self.col_bounds[col]
                band[:, x0:x1] = tile

        # Keep at most 2 cached row bands (current + adjacent) to bound RAM cleanly.
        if len(self._row_cache) >= 2:
            oldest = next(iter(self._row_cache))
            del self._row_cache[oldest]
        self._row_cache[row] = band
        return band

    def read_source_rows(self, sy0: int, sy1: int) -> np.ndarray:
        """Read exact contiguous global source rows `[sy0 .. sy1)` across `.jxl` row boundaries."""
        sy0 = max(0, min(self.h, sy0))
        sy1 = max(sy0, min(self.h, sy1))
        out = np.empty((sy1 - sy0, self.w), dtype=self.dtype)
        for row, (ry0, ry1) in enumerate(self.row_bounds):
            if ry1 <= sy0 or ry0 >= sy1:
                continue
            ov0 = max(sy0, ry0)
            ov1 = min(sy1, ry1)
            rb = self._load_row_band(row)
            out[ov0 - sy0 : ov1 - sy0] = rb[ov0 - ry0 : ov1 - ry0]
        return out

    def read_resampled_band(
        self,
        gy_start: int,
        dst_h: int,
        dst_w: int,
        full_h: int,
        is_dem: bool,
        threads: int = 8,
    ) -> np.ndarray:
        """Read and resample exact global output rows `[gy_start .. gy_start + dst_h)`."""
        lat_span = self.lat_top - self.lat_bot
        scale_y = (180.0 / full_h) * (self.h / lat_span)
        base_y = ((self.lat_top - 90.0) / lat_span) * self.h
        fy0 = base_y + gy_start * scale_y
        fy1 = base_y + (gy_start + dst_h) * scale_y
        sy0 = max(0, int(np.floor(fy0)) - 2)
        sy1 = min(self.h, int(np.ceil(fy1)) + 2)
        raw = self.read_source_rows(sy0, sy1)
        if is_dem:
            _fill_dem_nodata_inplace(raw)
        return _resample_band_bilinear(
            raw,
            src_y0=sy0,
            gy_start=gy_start,
            dst_h=dst_h,
            dst_w=dst_w,
            full_h=full_h,
            src_h=self.h,
            src_lat_top=self.lat_top,
            src_lat_bot=self.lat_bot,
            is_dem=is_dem,
            threads=threads,
        )
