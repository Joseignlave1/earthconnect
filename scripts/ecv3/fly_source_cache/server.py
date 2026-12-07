#!/usr/bin/env python3
"""Ephemeral Fly.io streaming lossless source compressor for Moon, Mars, and Earth.

Fetches raw USGS S3 GeoTIFF strips (Moon/Mars) and Copernicus GLO-30 DEM/WBM +
Sentinel-2 Quarterly Cloudless Mosaics (Earth), compresses them 100% losslessly
with cjxl -d 0 -e 5 (and zstd -9 for Earth binary/AA masks) via stdin pipes
(zero giant temporary PNM files on disk), and serves them with HTTP Range
resume + SHA-256 verification + immediate DELETE cleanup.
"""

from __future__ import annotations

import concurrent.futures
import gc
import gzip
import hashlib
import json
import math
import os
import shutil
import struct
import subprocess
import threading
import time
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import numpy as np
import rasterio
from PIL import Image
from rasterio.crs import CRS
from rasterio.enums import Resampling
from rasterio.transform import from_bounds
from rasterio.warp import reproject, transform_bounds

from earth_land_packs import EARTH_LAND_PACK_IDS

Image.MAX_IMAGE_PIXELS = None

PORT = int(os.environ.get("PORT", "8080"))
API_TOKEN = os.environ.get("API_TOKEN", "")
OUT_DIR = Path(os.environ.get("OUT_DIR", "/tmp/ecv3_out"))
MAX_BUILD_WORKERS = int(os.environ.get("MAX_BUILD_WORKERS", "2"))
IO_WORKERS = int(os.environ.get("IO_WORKERS", "24"))
CJXL_EFFORT = int(os.environ.get("CJXL_EFFORT", "5"))
CPU_COUNT = os.cpu_count() or 8
CJXL_THREADS = max(2, CPU_COUNT // max(1, MAX_BUILD_WORKERS))
MIN_DISK_FREE_BYTES = 1_500_000_000  # 1.5 GB safety floor on Fly rootfs

# ── Planet (Moon / Mars) USGS S3 specs ────────────────────────────────────────
PLANET_DATASETS: dict[str, dict[str, Any]] = {
    "moon_dem": {
        "body": "moon",
        "kind": "dem",
        "url": "https://asc-pds-services.s3.us-west-2.amazonaws.com/mosaic/LolaKaguya_Topo/Lunar_LRO_LOLAKaguya_DEMmerge_60N60S_512ppd.tif",
        "lat_top": 60.0,
        "lat_bot": -60.0,
        "scale_m": 0.5,
        "grid_cols": 4,
        "grid_rows": 8,
    },
    "moon_dem_lola": {
        "body": "moon",
        "kind": "dem_lola",
        "url": "https://asc-pds-services.s3.us-west-2.amazonaws.com/mosaic/Lunar_LRO_LOLA_Global_LDEM_118m_Mar2014.tif",
        "lat_top": 90.0,
        "lat_bot": -90.0,
        "scale_m": 0.5,
        "grid_cols": 4,
        "grid_rows": 12,
    },
    "moon_albedo": {
        "body": "moon",
        "kind": "albedo",
        "url": "https://asc-pds-services.s3.us-west-2.amazonaws.com/mosaic/LRO_WAC_Mosaic_Global_303ppd.tif",
        "lat_top": 90.0,
        "lat_bot": -90.0,
        "scale_m": None,
        "grid_cols": 4,
        "grid_rows": 12,
    },
    "moon_albedo_v3": {
        "body": "moon",
        "kind": "albedo_v3",
        "url": "https://asc-pds-services.s3.us-west-2.amazonaws.com/mosaic/Lunar_LRO_LROC-WAC_Mosaic_global_100m_June2013.tif",
        "lat_top": 90.0,
        "lat_bot": -90.0,
        "scale_m": None,
        "grid_cols": 4,
        "grid_rows": 12,
    },
    "mars_dem": {
        "body": "mars",
        "kind": "dem",
        "url": "https://asc-pds-services.s3.us-west-2.amazonaws.com/mosaic/Mars/HRSC_MOLA_Blend/Mars_HRSC_MOLA_BlendDEM_Global_200mp_v2.tif",
        "lat_top": 90.0,
        "lat_bot": -90.0,
        "scale_m": 1.0,
        "grid_cols": 4,
        "grid_rows": 12,
    },
    "mars_albedo": {
        "body": "mars",
        "kind": "albedo",
        "url": "https://asc-pds-services.s3.us-west-2.amazonaws.com/mosaic/Mars/THEMIS_controlled_mosaics/AA_mosaics/THEMIS_DayIR_ControlledMosaics_100m_v2_oct2018.tif",
        "lat_top": 65.0,
        "lat_bot": -65.0,
        "scale_m": None,
        "grid_cols": 4,
        "grid_rows": 12,
    },
    "mars_albedo_v12": {
        "body": "mars",
        "kind": "albedo_v12",
        "url": "https://asc-pds-services.s3.us-west-2.amazonaws.com/mosaic/Mars_MO_THEMIS-IR-Day_mosaic_global_100m_v12.tif",
        "lat_top": 90.0,
        "lat_bot": -90.0,
        "scale_m": None,
        "grid_cols": 4,
        "grid_rows": 12,
    },
}

# 16 equirectangular Robbins Controlled MRO CTX 100 m tiles (+30..-30 deg, 45 deg lon each):
#   MC08..MC15 = North (+30..0 deg), col 0..7 (-180..-135 .. +135..+180)
#   MC16..MC23 = South (0..-30 deg), col 0..7 (-180..-135 .. +135..+180)
MARS_CTX_BASE = (
    "https://asc-pds-services.s3.us-west-2.amazonaws.com/mosaic/Mars/Mars_MRO_CTX_Equi_Mosaics_Robbins/100mpp"
)
MARS_CTX_TILE_W = 26674
MARS_CTX_TILE_H = 17782  # 2 bands of 8891 rows each (30 deg / 2 = 15 deg per band)
MARS_CTX_ROWS_PER_HEMI = 2

# 8 equirectangular WAC_EMP 643nm 304ppd tiles (+60..-60 deg) ordered into -180..+180 deg quarters:
#   c0 = -180..-90 (2250), c1 = -90..0 (3150), c2 = 0..+90 (0450), c3 = +90..+180 (1350)
WAC_EMP_BASE = (
    "https://pds.mcp.nasa.gov/data/store/img/lunar_reconnaissance_orbiter/pds4/lroc/"
    "lro-l-lroc-5-rdr/LROLRC_2001/EXTRAS/BROWSE/WAC_EMP"
)
WAC_EMP_LON_TAGS = ("2250", "3150", "0450", "1350")
WAC_EMP_TILE_W = 27360
WAC_EMP_TILE_H = 18240  # 4 bands of 4560 rows each (60 deg / 4 = 15 deg per band)
WAC_EMP_ROWS_PER_HEMI = 4

# ── Earth L5 canvas constants (exact match to scripts/ecv3/pack_earth_ecv3.py) ─
INNER = 508
GUTTER = 2
BASE_COLS = 32
BASE_ROWS = 16
LEVEL_COUNT = 6
MAX_LEVEL = LEVEL_COUNT - 1  # 5
BANDS = 16
LON_BLKS = 32
LAT_STEP = 180.0 / BANDS  # 11.25°
LON_STEP = 360.0 / LON_BLKS  # 11.25°
FULL_W = (BASE_COLS << MAX_LEVEL) * INNER  # 520,192
FULL_H = (BASE_ROWS << MAX_LEVEL) * INNER  # 260,096
PACK_W_L5 = ((BASE_COLS << MAX_LEVEL) // LON_BLKS) * INNER  # 16,256
PACK_H_L5 = ((BASE_ROWS << MAX_LEVEL) // BANDS) * INNER  # 16,256
PAD_L5 = GUTTER << MAX_LEVEL  # 64
EARTH_OUT_W = PACK_W_L5 + 2 * PAD_L5  # 16,384
EARTH_OUT_H = PACK_H_L5 + 2 * PAD_L5  # 16,384

COP_BASE = "https://copernicus-dem-30m.s3.eu-central-1.amazonaws.com"
S2_BASE = "https://data.source.coop/tge-labs/sentinel-2-quarterly-cloudless-mosaics"
WGS84 = CRS.from_epsg(4326)
GDAL_ENV = {
    "AWS_NO_SIGN_REQUEST": "YES",
    "GDAL_DISABLE_READDIR_ON_OPEN": "EMPTY_DIR",
    "GDAL_HTTP_MULTIRANGE": "YES",
    "GDAL_HTTP_MERGE_CONSECUTIVE_RANGES": "YES",
    "GDAL_HTTP_MAX_RETRY": "5",
    "GDAL_HTTP_RETRY_DELAY": "1",
    "GDAL_HTTP_TIMEOUT": "45",
    "CPL_VSIL_CURL_ALLOWED_EXTENSIONS": ".tif",
    "VSI_CACHE": "TRUE",
    "VSI_CACHE_SIZE": "67108864",
}


def http_range(url: str, start: int, length: int) -> bytes:
    end = start + length - 1
    for attempt in range(6):
        try:
            req = urllib.request.Request(url, headers={"Range": f"bytes={start}-{end}"})
            with urllib.request.urlopen(req, timeout=60) as r:
                data = r.read()
            if len(data) != length:
                raise IOError(f"Short range read: got {len(data)} != {length}")
            return data
        except Exception:
            if attempt == 5:
                raise
            time.sleep(1.5 * (attempt + 1))
    raise RuntimeError("unreachable")


class RemoteStripTiff:
    TYPE_SIZES = {1: 1, 3: 2, 4: 4, 16: 8}
    TYPE_FMTS = {1: "B", 3: "H", 4: "I", 16: "Q"}

    def __init__(self, url: str):
        self.url = url
        hdr = http_range(url, 0, 16)
        self.order = "<" if hdr[:2] == b"II" else ">"
        self.big = struct.unpack(self.order + "H", hdr[2:4])[0] == 43
        ifd_off = struct.unpack(self.order + ("Q" if self.big else "I"), hdr[8:16] if self.big else hdr[4:8])[0]
        ifd_buf = http_range(url, ifd_off, 65536)
        n = struct.unpack(self.order + ("Q" if self.big else "H"), ifd_buf[: 8 if self.big else 2])[0]
        ent_sz, off0 = (20, 8) if self.big else (12, 2)
        self.tags: dict[int, tuple[int, int, bytes]] = {}
        for i in range(n):
            o = off0 + i * ent_sz
            if self.big:
                tag, typ, cnt = struct.unpack(self.order + "HHQ", ifd_buf[o : o + 12])
                raw = ifd_buf[o + 12 : o + 20]
            else:
                tag, typ, cnt = struct.unpack(self.order + "HHI", ifd_buf[o : o + 8])
                raw = ifd_buf[o + 8 : o + 12]
            self.tags[tag] = (typ, cnt, raw)

        self.w = self._tag_int(256)
        self.h = self._tag_int(257)
        self.bps = self._tag_int(258, 8)
        self.comp = self._tag_int(259, 1)
        self.sf = self._tag_int(339, 1)
        self.rps = self._tag_int(278, 1)
        assert self.comp == 1 and self.rps == 1, f"Expected uncompressed rps=1, got comp={self.comp} rps={self.rps}"
        if self.bps == 16 and self.sf == 2:
            self.dtype = np.dtype(self.order + "i2")
            self.dtype_name = "int16"
        elif self.bps == 16:
            self.dtype = np.dtype(self.order + "u2")
            self.dtype_name = "uint16"
        else:
            self.dtype = np.dtype("u1")
            self.dtype_name = "uint8"
        self.row_bytes = self.w * (self.bps // 8)
        offs = self._strip_offsets(0, 2)
        assert offs[1] == offs[0] + self.row_bytes, "Non-contiguous strips!"
        self.data_base = offs[0]

    def _tag_int(self, tag: int, default: int = 0) -> int:
        if tag not in self.tags:
            return default
        typ, cnt, raw = self.tags[tag]
        sz = self.TYPE_SIZES[typ]
        max_inline = 8 if self.big else 4
        if cnt * sz <= max_inline:
            return struct.unpack(self.order + self.TYPE_FMTS[typ], raw[:sz])[0]
        off = struct.unpack(self.order + ("Q" if self.big else "I"), raw)[0]
        return struct.unpack(self.order + self.TYPE_FMTS[typ], http_range(self.url, off, sz))[0]

    def _strip_offsets(self, start: int, count: int) -> list[int]:
        typ, _, raw = self.tags[273]
        sz = self.TYPE_SIZES[typ]
        base = struct.unpack(self.order + ("Q" if self.big else "I"), raw)[0]
        buf = http_range(self.url, base + start * sz, count * sz)
        return list(struct.unpack(self.order + self.TYPE_FMTS[typ] * count, buf))

    def read_rows(self, y0: int, y1: int, workers: int = 24) -> np.ndarray:
        y0 = max(0, min(self.h, y0))
        y1 = max(y0, min(self.h, y1))
        rows = y1 - y0
        if rows <= 0:
            return np.zeros((0, self.w), dtype=self.dtype)
        start = self.data_base + y0 * self.row_bytes
        total = rows * self.row_bytes
        buf = bytearray(total)
        mv = memoryview(buf)
        chunk = 8 * 1024 * 1024
        ranges = [(s, min(chunk, total - s)) for s in range(0, total, chunk)]

        def fetch_into(seg: tuple[int, int]) -> None:
            s, ln = seg
            mv[s : s + ln] = http_range(self.url, start + s, ln)

        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
            list(ex.map(fetch_into, ranges))
        mv.release()
        return np.frombuffer(buf, dtype=self.dtype).reshape(rows, self.w)


def _split_bounds(total: int, parts: int) -> list[tuple[int, int]]:
    return [(i * total // parts, (i + 1) * total // parts) for i in range(parts)]


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def encode_jxl_lossless_pipe(arr: np.ndarray, out_path: Path, threads: int) -> dict[str, Any]:
    """Stream uint8 (H,W), uint8 (H,W,3), or int16 (H,W) straight into cjxl stdin pipe."""
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_path.with_suffix(out_path.suffix + ".tmp")

    if arr.ndim == 2 and arr.dtype == np.uint8:
        h, w = arr.shape
        hdr = f"P5\n{w} {h}\n255\n".encode("ascii")
        mode = "u8"
    elif arr.ndim == 3 and arr.shape[2] == 3 and arr.dtype == np.uint8:
        h, w, _ = arr.shape
        hdr = f"P6\n{w} {h}\n255\n".encode("ascii")
        mode = "rgb8"
    elif arr.ndim == 2 and arr.dtype.kind == "i" and arr.dtype.itemsize == 2:
        h, w = arr.shape
        hdr = f"P5\n{w} {h}\n65535\n".encode("ascii")
        mode = "i16_shifted"
    else:
        raise ValueError(f"Unsupported array for JXL: shape={arr.shape} dtype={arr.dtype}")

    cmd = [
        "cjxl",
        "-",
        str(tmp_path),
        "-d",
        "0",
        "-e",
        str(CJXL_EFFORT),
        f"--num_threads={threads}",
    ]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    assert proc.stdin is not None
    try:
        proc.stdin.write(hdr)
        strip = 256
        if mode == "i16_shifted":
            for y0 in range(0, h, strip):
                blk = (arr[y0 : min(h, y0 + strip)].astype(np.int32) + 32768).astype(">u2")
                proc.stdin.write(memoryview(blk).cast("B"))
        else:
            for y0 in range(0, h, strip):
                blk = np.ascontiguousarray(arr[y0 : min(h, y0 + strip)])
                proc.stdin.write(memoryview(blk).cast("B"))
        proc.stdin.close()
        proc.stdin = None
    except BrokenPipeError:
        try:
            proc.stdin.close()
        except Exception:
            pass
        proc.stdin = None
    except Exception:
        proc.kill()
        proc.wait()
        tmp_path.unlink(missing_ok=True)
        raise
    _, err = proc.communicate()
    if proc.returncode != 0:
        tmp_path.unlink(missing_ok=True)
        raise RuntimeError(f"cjxl failed ({proc.returncode}): {err.decode(errors='replace')[:400]}")

    os.replace(tmp_path, out_path)
    return {
        "size": out_path.stat().st_size,
        "sha256": sha256_file(out_path),
        "width": w,
        "height": h,
        "encoding": mode,
    }


def encode_earth_masks_zst(
    alpha_l5: np.ndarray,
    non_ocean_l5: np.ndarray,
    covered: np.ndarray,
    out_path: Path,
    threads: int,
) -> dict[str, Any]:
    """Pack alpha_l5 (u8) + non_ocean_l5 (u8) + packbits(covered) with 12-byte header via zstd -9."""
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_path.with_suffix(out_path.suffix + ".tmp")
    h, w = alpha_l5.shape
    hdr = b"EMSK" + struct.pack("<II", h, w)
    cmd = ["zstd", "-9", f"-T{min(4, threads)}", "-f", "-o", str(tmp_path)]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    assert proc.stdin is not None
    try:
        proc.stdin.write(hdr)
        strip = 512
        for y0 in range(0, h, strip):
            proc.stdin.write(memoryview(np.ascontiguousarray(alpha_l5[y0 : min(h, y0 + strip)])).cast("B"))
        for y0 in range(0, h, strip):
            proc.stdin.write(memoryview(np.ascontiguousarray(non_ocean_l5[y0 : min(h, y0 + strip)])).cast("B"))
        cov_bits = np.packbits(covered.reshape(-1))
        proc.stdin.write(memoryview(cov_bits).cast("B"))
        proc.stdin.close()
        proc.stdin = None
    except BrokenPipeError:
        try:
            proc.stdin.close()
        except Exception:
            pass
        proc.stdin = None
    except Exception:
        proc.kill()
        proc.wait()
        tmp_path.unlink(missing_ok=True)
        raise
    _, err = proc.communicate()
    if proc.returncode != 0:
        tmp_path.unlink(missing_ok=True)
        raise RuntimeError(f"zstd failed ({proc.returncode}): {err.decode(errors='replace')[:400]}")

    os.replace(tmp_path, out_path)
    return {
        "size": out_path.stat().st_size,
        "sha256": sha256_file(out_path),
        "width": w,
        "height": h,
        "encoding": "emsk_zst_v1",
    }


# ── Earth tile fetchers (exact match to scripts/ecv3/pack_earth_ecv3.py) ──────
def pack_canvas_bounds(band: int, lon_blk: int) -> tuple[float, float, float, float]:
    dlon = 360.0 / FULL_W
    dlat = 180.0 / FULL_H
    lat_top = 90.0 - band * LAT_STEP
    lat_bot = lat_top - LAT_STEP
    lon_left = -180.0 + lon_blk * LON_STEP
    lon_right = lon_left + LON_STEP
    return (
        lon_left - PAD_L5 * dlon,
        lat_bot - PAD_L5 * dlat,
        lon_right + PAD_L5 * dlon,
        lat_top + PAD_L5 * dlat,
    )


def fetch_copernicus_tile(
    name: str,
    lon0: float,
    lat0: float,
    lon1: float,
    lat1: float,
    out_w: int,
    out_h: int,
) -> tuple[int, int, int, int, np.ndarray, np.ndarray, np.ndarray] | None:
    dem_url = f"/vsicurl/{COP_BASE}/{name}/{name}.tif"
    wbm_url = f"/vsicurl/{COP_BASE}/{name}/AUXFILES/{name}_WBM.tif"
    for attempt in range(5):
        try:
            with rasterio.Env(**GDAL_ENV):
                with rasterio.open(dem_url) as src:
                    tb = src.bounds
                    shift = None
                    for s in (0.0, -360.0, 360.0):
                        if tb.left + s < lon1 and tb.right + s > lon0:
                            shift = s
                            break
                    if shift is None or tb.bottom >= lat1 or tb.top <= lat0:
                        return None

                    ileft = max(lon0, tb.left + shift)
                    iright = min(lon1, tb.right + shift)
                    ibot = max(lat0, tb.bottom)
                    itop = min(lat1, tb.top)

                    dlon = (lon1 - lon0) / out_w
                    dlat = (lat1 - lat0) / out_h
                    x0 = max(0, int(math.floor((ileft - lon0) / dlon)))
                    x1 = min(out_w, int(math.ceil((iright - lon0) / dlon)))
                    y0 = max(0, int(math.floor((lat1 - itop) / dlat)))
                    y1 = min(out_h, int(math.ceil((lat1 - ibot) / dlat)))
                    if x1 <= x0 or y1 <= y0:
                        return None

                    win_w = x1 - x0
                    win_h = y1 - y0
                    w_left = lon0 + x0 * dlon - shift
                    w_right = lon0 + x1 * dlon - shift
                    w_top = lat1 - y0 * dlat
                    w_bot = lat1 - y1 * dlat

                    ovs = src.overviews(1)
                    if ovs and ovs[0] == 2:
                        with rasterio.open(dem_url, overview_level=0) as ov_src:
                            win = ov_src.window(w_left, w_bot, w_right, w_top)
                            dem = ov_src.read(
                                1,
                                window=win,
                                out_shape=(win_h, win_w),
                                resampling=Resampling.bilinear,
                                boundless=True,
                                fill_value=0.0,
                            )
                    else:
                        win = src.window(w_left, w_bot, w_right, w_top)
                        dem = src.read(
                            1,
                            window=win,
                            out_shape=(win_h, win_w),
                            resampling=Resampling.bilinear,
                            boundless=True,
                            fill_value=0.0,
                        )

                dem = np.nan_to_num(dem.astype(np.float32), nan=0.0)
                dem_i16 = np.clip(np.rint(dem * 2.0), -32767, 32767).astype(np.int16)

                try:
                    with rasterio.open(wbm_url) as wsrc:
                        wwin = wsrc.window(w_left, w_bot, w_right, w_top)
                        wraw = wsrc.read(1, window=wwin, boundless=True, fill_value=1)
                        land_u8 = np.where(wraw == 0, 255, 0).astype(np.uint8)
                        land_res = np.asarray(
                            Image.fromarray(land_u8, mode="L").resize((win_w, win_h), Image.Resampling.BOX),
                            dtype=np.float32,
                        ) * (1.0 / 255.0)
                        non_ocean_raw = np.where(wraw != 1, 255, 0).astype(np.uint8)
                        non_ocean_u8 = np.asarray(
                            Image.fromarray(non_ocean_raw, mode="L").resize((win_w, win_h), Image.Resampling.BOX),
                            dtype=np.uint8,
                        )
                except Exception:
                    land_res = (dem > 0.25).astype(np.float32)
                    non_ocean_u8 = np.where(dem > 0.25, 255, 0).astype(np.uint8)

                alpha_u8 = np.clip(np.rint(128.0 + land_res * 127.0), 128, 255).astype(np.uint8)
                return x0, y0, x1, y1, dem_i16, alpha_u8, non_ocean_u8
        except Exception as exc:
            if attempt == 4:
                raise RuntimeError(f"Copernicus fetch failed: {dem_url}") from exc
            time.sleep(1.0 * (attempt + 1))
    raise RuntimeError("unreachable")


def s2_reflectance_to_srgb(r: np.ndarray, g: np.ndarray, b: np.ndarray) -> np.ndarray:
    rf = np.maximum(0.0, r.astype(np.float32) * (1.0 / 2800.0) - 0.008)
    gf = np.maximum(0.0, g.astype(np.float32) * (1.0 / 2800.0) - 0.008)
    bf = np.maximum(0.0, b.astype(np.float32) * (1.0 / 2800.0) - 0.008)
    rf = rf / (1.0 + 0.16 * rf)
    gf = gf / (1.0 + 0.16 * gf)
    bf = bf / (1.0 + 0.16 * bf)
    lin = np.clip(np.stack([rf, gf, bf], axis=-1), 0.0, 1.0)
    srgb = np.where(lin <= 0.0031308, lin * 12.92, 1.055 * np.power(lin, 1.0 / 2.4) - 0.055)
    return np.clip(np.rint(srgb * 255.0), 0, 255).astype(np.uint8)


def fetch_sentinel2_tile(
    quarter: str,
    folder: str,
    ov_level: int,
    lon0: float,
    lat0: float,
    lon1: float,
    lat1: float,
    out_w: int,
    out_h: int,
) -> list[tuple[int, int, int, int, np.ndarray, np.ndarray]] | None:
    base = f"/vsicurl/{S2_BASE}/{quarter}/{folder}"
    urls = [f"{base}/B04.tif", f"{base}/B03.tif", f"{base}/B02.tif"]
    for attempt in range(5):
        try:
            with rasterio.Env(**GDAL_ENV):
                bands_arr = []
                src_crs = None
                src_transform = None
                src_bounds = None
                for u in urls:
                    with rasterio.open(u, overview_level=ov_level) as src:
                        if src_crs is None:
                            src_crs = src.crs
                            src_transform = src.transform
                            src_bounds = src.bounds
                        bands_arr.append(src.read(1))

            w_left, w_bot, w_right, w_top = transform_bounds(src_crs, WGS84, *src_bounds, densify_pts=21)
            lon_ranges = [(-180.0, -165.0), (165.0, 180.0)] if (w_right - w_left > 180.0) else [(w_left, w_right)]
            dlon = (lon1 - lon0) / out_w
            dlat = (lat1 - lat0) / out_h
            src_stack = np.stack(bands_arr, axis=0)
            results: list[tuple[int, int, int, int, np.ndarray, np.ndarray]] = []

            for rl, rr in lon_ranges:
                for shift in (0.0, -360.0, 360.0):
                    sl, sr = rl + shift, rr + shift
                    if sl >= lon1 or sr <= lon0 or w_bot >= lat1 or w_top <= lat0:
                        continue
                    ileft = max(lon0, sl)
                    iright = min(lon1, sr)
                    ibot = max(lat0, w_bot)
                    itop = min(lat1, w_top)
                    x0 = max(0, int(math.floor((ileft - lon0) / dlon)))
                    x1 = min(out_w, int(math.ceil((iright - lon0) / dlon)))
                    y0 = max(0, int(math.floor((lat1 - itop) / dlat)))
                    y1 = min(out_h, int(math.ceil((lat1 - ibot) / dlat)))
                    if x1 <= x0 or y1 <= y0:
                        continue

                    win_w = x1 - x0
                    win_h = y1 - y0
                    dst_left = lon0 + x0 * dlon - shift
                    dst_right = lon0 + x1 * dlon - shift
                    dst_top = lat1 - y0 * dlat
                    dst_bot = lat1 - y1 * dlat
                    dst_tf = from_bounds(dst_left, dst_bot, dst_right, dst_top, win_w, win_h)

                    dst_i16 = np.full((3, win_h, win_w), -32768, dtype=np.int16)
                    reproject(
                        source=src_stack,
                        destination=dst_i16,
                        src_transform=src_transform,
                        src_crs=src_crs,
                        src_nodata=-32768,
                        dst_transform=dst_tf,
                        dst_crs=WGS84,
                        dst_nodata=-32768,
                        resampling=Resampling.bilinear,
                    )
                    valid = (dst_i16[0] != -32768) & (dst_i16[1] != -32768) & (dst_i16[2] != -32768)
                    if not np.any(valid):
                        continue
                    rgb = s2_reflectance_to_srgb(dst_i16[0], dst_i16[1], dst_i16[2])
                    results.append((x0, y0, x1, y1, rgb, valid))
            return results if results else None
        except Exception as exc:
            if attempt == 4:
                raise RuntimeError(f"Sentinel-2 fetch failed: {quarter}/{folder}") from exc
            time.sleep(1.0 * (attempt + 1))
    raise RuntimeError("unreachable")


# ── Server state & build manager ──────────────────────────────────────────────
class CacheServerState:
    def __init__(self) -> None:
        OUT_DIR.mkdir(parents=True, exist_ok=True)
        with gzip.open("/app/earth_sources_index.json.gz", "rt", encoding="utf-8") as f:
            self.earth_packs: dict[str, dict[str, Any]] = json.load(f)["packs"]
        self.tiffs: dict[str, RemoteStripTiff] = {}
        self.tiffs_lock = threading.Lock()
        self.jobs: dict[str, dict[str, Any]] = {}
        self.jobs_lock = threading.Lock()
        self.pool = concurrent.futures.ThreadPoolExecutor(max_workers=MAX_BUILD_WORKERS)

    def get_tiff(self, ds_key: str) -> RemoteStripTiff:
        with self.tiffs_lock:
            rt = self.tiffs.get(ds_key)
            if rt is None:
                rt = RemoteStripTiff(PLANET_DATASETS[ds_key]["url"])
                self.tiffs[ds_key] = rt
            return rt

    def catalog(self) -> dict[str, Any]:
        planets: dict[str, Any] = {}
        for ds_key, spec in PLANET_DATASETS.items():
            rt = self.get_tiff(ds_key)
            xs = _split_bounds(rt.w, spec["grid_cols"])
            ys = _split_bounds(rt.h, spec["grid_rows"])
            planets[ds_key] = {
                "body": spec["body"],
                "kind": spec["kind"],
                "url": spec["url"],
                "width": rt.w,
                "height": rt.h,
                "dtype": rt.dtype_name,
                "lat_top": spec["lat_top"],
                "lat_bot": spec["lat_bot"],
                "scale_m": spec["scale_m"],
                "grid_cols": spec["grid_cols"],
                "grid_rows": spec["grid_rows"],
                "col_bounds": xs,
                "row_bounds": ys,
            }
        planets["moon_albedo_emp"] = {
            "body": "moon",
            "kind": "albedo_emp",
            "url": WAC_EMP_BASE,
            "width": WAC_EMP_TILE_W * 4,
            "height": WAC_EMP_TILE_H * 2,
            "dtype": "uint8",
            "lat_top": 60.0,
            "lat_bot": -60.0,
            "scale_m": None,
            "grid_cols": 4,
            "grid_rows": 8,
            "col_bounds": _split_bounds(WAC_EMP_TILE_W * 4, 4),
            "row_bounds": _split_bounds(WAC_EMP_TILE_H * 2, 8),
        }
        planets["mars_albedo_ctx"] = {
            "body": "mars",
            "kind": "albedo_ctx",
            "url": MARS_CTX_BASE,
            "width": MARS_CTX_TILE_W * 8,
            "height": MARS_CTX_TILE_H * 2,
            "dtype": "int16",
            "lat_top": 30.0,
            "lat_bot": -30.0,
            "scale_m": 0.03125,
            "grid_cols": 8,
            "grid_rows": 4,
            "col_bounds": _split_bounds(MARS_CTX_TILE_W * 8, 8),
            "row_bounds": _split_bounds(MARS_CTX_TILE_H * 2, 4),
        }
        return {
            "planets": planets,
            "earth": {
                "land_pack_ids": list(EARTH_LAND_PACK_IDS),
                "width": EARTH_OUT_W,
                "height": EARTH_OUT_H,
                "pad_l5": PAD_L5,
                "dem_scale_m": 0.5,
            },
        }

    def _wait_for_disk(self) -> None:
        deadline = time.time() + 180.0
        while shutil.disk_usage(OUT_DIR).free < MIN_DISK_FREE_BYTES:
            if time.time() > deadline:
                raise RuntimeError("Disk space low on Fly server; waiting for client DELETE timed out")
            time.sleep(2.0)

    def trigger_job(self, job_id: str, skip_paths: set[str]) -> dict[str, Any]:
        with self.jobs_lock:
            cur = self.jobs.get(job_id)
            if cur is not None and cur["state"] in ("queued", "building", "ready"):
                return dict(cur)
            entry = {
                "job_id": job_id,
                "state": "queued",
                "error": None,
                "build_sec": None,
                "files": [],
            }
            self.jobs[job_id] = entry
        self.pool.submit(self._run_job, job_id, skip_paths)
        return dict(entry)

    def get_status(self, job_id: str) -> dict[str, Any]:
        with self.jobs_lock:
            cur = self.jobs.get(job_id)
            if cur is None:
                return {"job_id": job_id, "state": "unknown", "error": None, "files": []}
            return dict(cur)

    def cleanup_job(self, job_id: str) -> None:
        with self.jobs_lock:
            cur = self.jobs.pop(job_id, None)
        if cur:
            for fi in cur.get("files", []):
                p = OUT_DIR / fi["path"]
                p.unlink(missing_ok=True)

    def _run_job(self, job_id: str, skip_paths: set[str]) -> None:
        t0 = time.time()
        with self.jobs_lock:
            if job_id in self.jobs:
                self.jobs[job_id]["state"] = "building"
        try:
            self._wait_for_disk()
            if job_id.startswith("earth_p"):
                pid = int(job_id[7:])
                files = self._build_earth_pack(pid, skip_paths)
            elif job_id.startswith("moon_albedo_emp_q"):
                # Job IDs: moon_albedo_emp_q{0..7} -> hemi = q // 4 (0=N, 1=S), col = q % 4
                q_idx = int(job_id[len("moon_albedo_emp_q") :])
                files = self._build_wac_emp_quadrant(q_idx // 4, q_idx % 4, skip_paths)
            elif job_id.startswith("mars_albedo_ctx_q"):
                # Job IDs: mars_albedo_ctx_q{0..15} -> hemi = q // 8 (0=MC08..15, 1=MC16..23), col = q % 8
                q_idx = int(job_id[len("mars_albedo_ctx_q") :])
                files = self._build_mars_ctx_quad(q_idx // 8, q_idx % 8, skip_paths)
            else:
                # e.g. moon_dem_r0, mars_albedo_r11
                ds_key, r_str = job_id.rsplit("_r", 1)
                row = int(r_str)
                files = self._build_planet_row(ds_key, row, skip_paths)
            with self.jobs_lock:
                if job_id in self.jobs:
                    self.jobs[job_id].update(
                        state="ready",
                        build_sec=round(time.time() - t0, 2),
                        files=files,
                    )
            print(
                f"[READY] {job_id}: {len(files)} files "
                f"({sum(f['size'] for f in files) / 1e6:.1f} MB) in {time.time() - t0:.1f}s",
                flush=True,
            )
        except Exception as exc:
            print(f"[ERROR] {job_id}: {exc}", flush=True)
            with self.jobs_lock:
                if job_id in self.jobs:
                    self.jobs[job_id].update(
                        state="error",
                        error=str(exc),
                        build_sec=round(time.time() - t0, 2),
                    )
        finally:
            gc.collect()

    def _build_wac_emp_quadrant(self, hemi: int, col: int, skip_paths: set[str]) -> list[dict[str, Any]]:
        """Fetch one 499 MB WAC_EMP_643NM 304ppd GeoTIFF in a SINGLE HTTP GET and slice into 4 15-deg rows."""
        ns = "N" if hemi == 0 else "S"
        lon_tag = WAC_EMP_LON_TAGS[col]
        url = f"{WAC_EMP_BASE}/WAC_EMP_643NM_E300{ns}{lon_tag}_304P.TIF"
        row_base = hemi * WAC_EMP_ROWS_PER_HEMI
        row_h = WAC_EMP_TILE_H // WAC_EMP_ROWS_PER_HEMI  # 4560

        needed = []
        for sub_r in range(WAC_EMP_ROWS_PER_HEMI):
            row = row_base + sub_r
            rel = f"moon/albedo_emp/c{col}_r{row:02d}.jxl"
            if rel not in skip_paths:
                needed.append((sub_r, row, rel))
        if not needed:
            return []

        t_fetch = time.time()
        raw_bytes = None
        for attempt in range(5):
            try:
                req = urllib.request.Request(url, headers={"User-Agent": "earth-connect-ecv3-cache/1.0"})
                with urllib.request.urlopen(req, timeout=180) as r:
                    raw_bytes = r.read()
                break
            except Exception:
                if attempt == 4:
                    raise
                time.sleep(2.0 * (attempt + 1))
        assert raw_bytes is not None
        # Parse uncompressed TIFF header directly in memory (zero extra HTTP requests!)
        order = "<" if raw_bytes[:2] == b"II" else ">"
        big = struct.unpack_from(order + "H", raw_bytes, 2)[0] == 43
        ifd_off = struct.unpack_from(order + ("Q" if big else "I"), raw_bytes, 8 if big else 4)[0]
        n = struct.unpack_from(order + ("Q" if big else "H"), raw_bytes, ifd_off)[0]
        ent_sz, off0 = (20, 8) if big else (12, 2)
        tags: dict[int, tuple[int, int, bytes]] = {}
        for i in range(n):
            o = ifd_off + off0 + i * ent_sz
            if big:
                tag, typ, cnt = struct.unpack_from(order + "HHQ", raw_bytes, o)
                raw = raw_bytes[o + 12 : o + 20]
            else:
                tag, typ, cnt = struct.unpack_from(order + "HHI", raw_bytes, o)
                raw = raw_bytes[o + 8 : o + 12]
            tags[tag] = (typ, cnt, raw)
        tfmts = {1: "B", 3: "H", 4: "I", 16: "Q"}
        typ273, _, raw273 = tags[273]
        base273 = struct.unpack(order + ("Q" if big else "I"), raw273)[0]
        data_base = struct.unpack_from(order + tfmts[typ273], raw_bytes, base273)[0]
        img = np.frombuffer(raw_bytes, dtype=np.uint8, count=WAC_EMP_TILE_H * WAC_EMP_TILE_W, offset=data_base).reshape(
            WAC_EMP_TILE_H, WAC_EMP_TILE_W
        )
        print(
            f"[FETCH] WAC_EMP E300{ns}{lon_tag} ({len(raw_bytes) / 1e6:.1f} MB) in {time.time() - t_fetch:.1f}s",
            flush=True,
        )

        x0, x1 = col * WAC_EMP_TILE_W, (col + 1) * WAC_EMP_TILE_W
        files: list[dict[str, Any]] = []
        for sub_r, row, rel in needed:
            y0_local = sub_r * row_h
            y1_local = (sub_r + 1) * row_h
            tile = img[y0_local:y1_local]
            info = encode_jxl_lossless_pipe(tile, OUT_DIR / rel, threads=CJXL_THREADS)
            info.update(
                path=rel,
                col=col,
                row=row,
                x0=x0,
                y0=row * row_h,
                x1=x1,
                y1=(row + 1) * row_h,
            )
            files.append(info)
        del img, raw_bytes
        return files

    def _build_mars_ctx_quad(self, hemi: int, col: int, skip_paths: set[str]) -> list[dict[str, Any]]:
        """Fetch one Robbins Controlled CTX 100mpp MC quadrangle, apply ISIS3 Offset/Scale, slice into 2 15-deg rows."""
        mc_num = 8 + hemi * 8 + col
        mc_name = f"MC{mc_num:02d}"
        tif_url = f"{MARS_CTX_BASE}/{mc_name}_100mpp.16bit.tif"
        aux_url = f"{tif_url}.aux.xml"
        row_base = hemi * MARS_CTX_ROWS_PER_HEMI
        row_h = MARS_CTX_TILE_H // MARS_CTX_ROWS_PER_HEMI  # 8891

        needed = []
        for sub_r in range(MARS_CTX_ROWS_PER_HEMI):
            row = row_base + sub_r
            rel = f"mars/albedo_ctx/c{col}_r{row:02d}.jxl"
            if rel not in skip_paths:
                needed.append((sub_r, row, rel))
        if not needed:
            return []

        t_fetch = time.time()
        aux_xml = urllib.request.urlopen(aux_url, timeout=30).read().decode("utf-8", "replace")
        band_el = ET.fromstring(aux_xml).find("PAMRasterBand")
        assert band_el is not None
        offset = float(band_el.findtext("Offset") or "0.0")
        scale = float(band_el.findtext("Scale") or "1.0")

        raw_bytes = None
        for attempt in range(5):
            try:
                req = urllib.request.Request(tif_url, headers={"User-Agent": "earth-connect-ecv3-cache/1.0"})
                with urllib.request.urlopen(req, timeout=180) as r:
                    raw_bytes = r.read()
                break
            except Exception:
                if attempt == 4:
                    raise
                time.sleep(2.0 * (attempt + 1))
        assert raw_bytes is not None

        with rasterio.MemoryFile(raw_bytes) as memfile:
            with memfile.open() as ds:
                raw_i16 = ds.read(1)
        del raw_bytes

        if raw_i16.shape != (MARS_CTX_TILE_H, MARS_CTX_TILE_W):
            # Crop or edge-pad by 1-2 px if any MC quad differs slightly
            fixed = np.full((MARS_CTX_TILE_H, MARS_CTX_TILE_W), -32768, dtype=np.int16)
            ch = min(MARS_CTX_TILE_H, raw_i16.shape[0])
            cw = min(MARS_CTX_TILE_W, raw_i16.shape[1])
            fixed[:ch, :cw] = raw_i16[:ch, :cw]
            raw_i16 = fixed

        valid = raw_i16 > -32760
        cal = raw_i16.astype(np.float32) * scale + offset
        del raw_i16
        # Store at 1/32 DN precision (scale_m = 0.03125) so 27..70 reflectance preserves ~1,376 smooth levels.
        out_i16 = np.clip(np.rint(cal * 32.0), 1.0, 32767.0).astype(np.int16)
        out_i16[~valid] = 0
        # Quick stats on valid pixels (subsampled 16x for speed)
        s_v = cal[::16, ::16][valid[::16, ::16]]
        p1, p50, p99 = (float(x) for x in np.percentile(s_v, [1, 50, 99])) if s_v.size else (0.0, 0.0, 0.0)
        nd_pct = 100.0 * (1.0 - float(valid.mean()))
        del cal, valid
        print(
            f"[FETCH] {mc_name}_100mpp (off={offset:.1f}, sc={scale:.5f}, p1/50/99={p1:.1f}/{p50:.1f}/{p99:.1f}, "
            f"nodata={nd_pct:.2f}%) in {time.time() - t_fetch:.1f}s",
            flush=True,
        )

        x0, x1 = col * MARS_CTX_TILE_W, (col + 1) * MARS_CTX_TILE_W
        files: list[dict[str, Any]] = []
        for sub_r, row, rel in needed:
            y0_local = sub_r * row_h
            y1_local = (sub_r + 1) * row_h
            tile = out_i16[y0_local:y1_local]
            info = encode_jxl_lossless_pipe(tile, OUT_DIR / rel, threads=CJXL_THREADS)
            info.update(
                path=rel,
                col=col,
                row=row,
                x0=x0,
                y0=row * row_h,
                x1=x1,
                y1=(row + 1) * row_h,
            )
            files.append(info)
        del out_i16
        return files

    def _build_planet_row(self, ds_key: str, row: int, skip_paths: set[str]) -> list[dict[str, Any]]:
        spec = PLANET_DATASETS[ds_key]
        rt = self.get_tiff(ds_key)
        ys = _split_bounds(rt.h, spec["grid_rows"])
        xs = _split_bounds(rt.w, spec["grid_cols"])
        y0, y1 = ys[row]
        body, kind = spec["body"], spec["kind"]

        cols_needed = []
        for col, (x0, x1) in enumerate(xs):
            rel = f"{body}/{kind}/c{col}_r{row:02d}.jxl"
            if rel not in skip_paths:
                cols_needed.append((col, x0, x1, rel))
        if not cols_needed:
            return []

        t_fetch = time.time()
        band = rt.read_rows(y0, y1, workers=IO_WORKERS)
        print(
            f"[FETCH] {ds_key} r{row:02d} ({y1 - y0}x{rt.w} {rt.dtype_name}) in {time.time() - t_fetch:.1f}s",
            flush=True,
        )

        # Encode columns sequentially per job (MAX_BUILD_WORKERS=2 already saturates 16 vCPUs
        # at 8 threads each, keeping max 2 cjxl processes and low peak RAM).
        files: list[dict[str, Any]] = []
        for col, x0, x1, rel in cols_needed:
            tile = band[:, x0:x1]
            info = encode_jxl_lossless_pipe(tile, OUT_DIR / rel, threads=CJXL_THREADS)
            info.update(
                path=rel,
                col=col,
                row=row,
                x0=x0,
                y0=y0,
                x1=x1,
                y1=y1,
            )
            files.append(info)
        del band
        return files

    def _load_earth_copernicus(
        self, cop_list: list[str], bounds: tuple[float, float, float, float]
    ) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        out_w, out_h = EARTH_OUT_W, EARTH_OUT_H
        alpha_l5 = np.full((out_h, out_w), 128, dtype=np.uint8)
        non_ocean_l5 = np.zeros((out_h, out_w), dtype=np.uint8)
        dem_l5 = np.zeros((out_h, out_w), dtype=np.int16)
        if not cop_list:
            return alpha_l5, non_ocean_l5, dem_l5
        with concurrent.futures.ThreadPoolExecutor(max_workers=IO_WORKERS) as ex:
            futs = [ex.submit(fetch_copernicus_tile, name, *bounds, out_w, out_h) for name in cop_list]
            for fut in concurrent.futures.as_completed(futs):
                res = fut.result()
                if res is None:
                    continue
                x0, y0, x1, y1, d_tile, a_tile, no_tile = res
                mask = (a_tile > 128) | (d_tile != 0) | (no_tile > 0)
                if np.any(mask):
                    dst_a = alpha_l5[y0:y1, x0:x1]
                    dst_d = dem_l5[y0:y1, x0:x1]
                    dst_no = non_ocean_l5[y0:y1, x0:x1]
                    dst_a[mask] = np.maximum(dst_a[mask], a_tile[mask])
                    dst_no[mask] = np.maximum(dst_no[mask], no_tile[mask])
                    dst_d[mask] = d_tile[mask]
        return alpha_l5, non_ocean_l5, dem_l5

    def _overlay_earth_s2(
        self,
        quarter: str,
        folders: list[str],
        bounds: tuple[float, float, float, float],
        rgb_l5: np.ndarray,
        covered: np.ndarray,
    ) -> None:
        if not folders:
            return
        with concurrent.futures.ThreadPoolExecutor(max_workers=IO_WORKERS) as ex:
            futs = [
                ex.submit(fetch_sentinel2_tile, quarter, folder, 1, *bounds, EARTH_OUT_W, EARTH_OUT_H)
                for folder in folders
            ]
            for fut in concurrent.futures.as_completed(futs):
                patches = fut.result()
                if not patches:
                    continue
                for x0, y0, x1, y1, rgb_p, valid in patches:
                    dst_c = covered[y0:y1, x0:x1]
                    write_m = valid & (~dst_c)
                    if np.any(write_m):
                        rgb_l5[y0:y1, x0:x1][write_m] = rgb_p[write_m]
                        dst_c[write_m] = True

    def _build_earth_pack(self, pid: int, skip_paths: set[str]) -> list[dict[str, Any]]:
        pinfo = self.earth_packs.get(str(pid))
        if not pinfo:
            return []
        rel_dem = f"earth/p{pid:03d}_dem.jxl"
        rel_masks = f"earth/p{pid:03d}_masks.zst"
        rel_rgb = f"earth/p{pid:03d}_rgb.jxl"
        need_dem = rel_dem not in skip_paths
        need_masks = rel_masks not in skip_paths
        need_rgb = rel_rgb not in skip_paths
        if not (need_dem or need_masks or need_rgb):
            return []

        band, lon_blk = pinfo["band"], pinfo["lon_blk"]
        bounds = pack_canvas_bounds(band, lon_blk)
        alpha_l5, non_ocean_l5, dem_l5 = self._load_earth_copernicus(pinfo["cop"], bounds)
        land_frac = float((alpha_l5 > 130).mean())
        if land_frac < 1e-6:
            return []

        rgb_l5 = np.zeros((EARTH_OUT_H, EARTH_OUT_W, 3), dtype=np.uint8)
        covered = np.zeros((EARTH_OUT_H, EARTH_OUT_W), dtype=bool)
        if need_rgb or need_masks:
            self._overlay_earth_s2(pinfo["pri_q"], pinfo["s2_pri"], bounds, rgb_l5, covered)
            land_mask = alpha_l5 > 130
            uncovered_land = float((land_mask & (~covered)).sum()) / max(1, int(land_mask.sum()))
            if uncovered_land > 0.0025 and pinfo["s2_fb"]:
                self._overlay_earth_s2(pinfo["fb_q"], pinfo["s2_fb"], bounds, rgb_l5, covered)
            ocean = non_ocean_l5 == 0
            rgb_l5[ocean] = 0
            covered[ocean] = False
            del ocean, land_mask

        # Exact polar pad clamp matching pack_earth_ecv3.py
        if band in (0, BANDS - 1):
            for arr in (rgb_l5, alpha_l5, non_ocean_l5, dem_l5, covered):
                if band == 0:
                    arr[:PAD_L5] = arr[PAD_L5 : PAD_L5 + 1]
                else:
                    arr[-PAD_L5:] = arr[-PAD_L5 - 1 : -PAD_L5]

        files: list[dict[str, Any]] = []
        has_rgb = bool(covered.any())
        if need_masks:
            info = encode_earth_masks_zst(alpha_l5, non_ocean_l5, covered, OUT_DIR / rel_masks, threads=CJXL_THREADS)
            info.update(
                path=rel_masks, pack_id=pid, band=band, lon_blk=lon_blk, land_frac=round(land_frac, 6), has_rgb=has_rgb
            )
            files.append(info)
        del alpha_l5, non_ocean_l5, covered

        if need_dem:
            info = encode_jxl_lossless_pipe(dem_l5, OUT_DIR / rel_dem, threads=CJXL_THREADS)
            info.update(path=rel_dem, pack_id=pid, band=band, lon_blk=lon_blk)
            files.append(info)
        del dem_l5

        if need_rgb and has_rgb:
            info = encode_jxl_lossless_pipe(rgb_l5, OUT_DIR / rel_rgb, threads=CJXL_THREADS)
            info.update(path=rel_rgb, pack_id=pid, band=band, lon_blk=lon_blk)
            files.append(info)
        del rgb_l5
        return files


STATE = CacheServerState()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args: Any) -> None:
        return  # Keep stdout clean for build progress logs

    def _auth_ok(self) -> bool:
        if not API_TOKEN:
            return True
        return self.headers.get("Authorization") == f"Bearer {API_TOKEN}"

    def _send_json(self, code: int, obj: Any) -> None:
        raw = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _safe_out_path(self, rel: str) -> Path | None:
        clean = Path(rel)
        if clean.is_absolute() or ".." in clean.parts:
            return None
        full = (OUT_DIR / clean).resolve()
        if not str(full).startswith(str(OUT_DIR.resolve())):
            return None
        return full

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/health":
            du = shutil.disk_usage(OUT_DIR)
            self._send_json(
                200,
                {
                    "ok": True,
                    "cpus": CPU_COUNT,
                    "max_build_workers": MAX_BUILD_WORKERS,
                    "disk_free_mb": int(du.free / 1e6),
                    "jobs": len(STATE.jobs),
                },
            )
            return

        if not self._auth_ok():
            self._send_json(401, {"error": "unauthorized"})
            return

        if path == "/catalog":
            self._send_json(200, STATE.catalog())
            return

        if path.startswith("/status/"):
            job_id = path[len("/status/") :]
            self._send_json(200, STATE.get_status(job_id))
            return

        if path.startswith("/file/"):
            rel = urllib.parse.unquote(path[len("/file/") :])
            fpath = self._safe_out_path(rel)
            if fpath is None or not fpath.is_file():
                self._send_json(404, {"error": "not found"})
                return
            total = fpath.stat().st_size
            rng = self.headers.get("Range")
            start, end = 0, total - 1
            status = 200
            if rng and rng.startswith("bytes="):
                spec = rng[6:].split(",")[0].strip()
                s_str, e_str = spec.split("-", 1)
                if s_str:
                    start = int(s_str)
                if e_str:
                    end = min(total - 1, int(e_str))
                if start >= total or start > end:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{total}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                status = 206

            length = end - start + 1
            self.send_response(status)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(length))
            if status == 206:
                self.send_header("Content-Range", f"bytes {start}-{end}/{total}")
            self.end_headers()
            try:
                with open(fpath, "rb") as f:
                    f.seek(start)
                    rem = length
                    while rem > 0:
                        chunk = f.read(min(1 << 20, rem))
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                        rem -= len(chunk)
            except (BrokenPipeError, ConnectionResetError):
                return
            return

        self._send_json(404, {"error": "unknown route"})

    def do_POST(self) -> None:
        if not self._auth_ok():
            self._send_json(401, {"error": "unauthorized"})
            return
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        if path.startswith("/build/"):
            job_id = path[len("/build/") :]
            skip_raw = qs.get("skip", [""])[0]
            skip_paths = {s.strip() for s in skip_raw.split(",") if s.strip()}
            st = STATE.trigger_job(job_id, skip_paths)
            self._send_json(202 if st["state"] in ("queued", "building") else 200, st)
            return

        if path.startswith("/cleanup/"):
            job_id = path[len("/cleanup/") :]
            STATE.cleanup_job(job_id)
            self._send_json(200, {"cleaned": job_id})
            return

        self._send_json(404, {"error": "unknown route"})

    def do_DELETE(self) -> None:
        if not self._auth_ok():
            self._send_json(401, {"error": "unauthorized"})
            return
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        if path.startswith("/file/"):
            rel = urllib.parse.unquote(path[len("/file/") :])
            fpath = self._safe_out_path(rel)
            if fpath is not None:
                fpath.unlink(missing_ok=True)
            self._send_json(200, {"deleted": rel})
            return
        self._send_json(404, {"error": "unknown route"})


def main() -> None:
    print(
        f"ECV3 Lossless Source Cache Server starting on :{PORT} | "
        f"cpus={CPU_COUNT} build_workers={MAX_BUILD_WORKERS} cjxl_threads={CJXL_THREADS} "
        f"effort={CJXL_EFFORT} io={IO_WORKERS}",
        flush=True,
    )
    srv = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    srv.serve_forever()


if __name__ == "__main__":
    main()
