#!/usr/bin/env python3
"""Pipelined, multi-machine, resumable, SHA-256-verified local downloader for Fly.io source cache.

Downloads lossless Moon (SLDEM2015 + WAC), Mars (HRSC/MOLA + THEMIS), and Earth
(Copernicus GLO-30 DEM + WBM masks + Sentinel-2 sRGB) into:
  ~/.cache/earth_connect_sources/{moon,mars,earth}/

Features:
  - Multi-machine scaling: pass --instance-ids id1,id2,... to pin each worker to its
    own Fly machine via the `fly-force-instance-id` header, sharing one job queue.
  - 100% resumable: skips already-verified files from manifest.json and uses HTTP
    Range resume on .part files so zero Antel bytes are ever re-downloaded.
  - Pipelined prefetch: keeps N jobs building ahead per Fly machine while downloading
    files concurrently locally.
  - Immediate Fly disk cleanup: calls DELETE /file/... as soon as SHA-256 passes.
  - Local disk safety floor: stops cleanly if free space drops below --min-free-gb.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import json
import os
import queue
import shutil
import threading
import time
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any


class FlyClient:
    def __init__(self, base_url: str, token: str, instance_id: str | None = None):
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.instance_id = instance_id

    def _headers(self, extra: dict[str, str] | None = None) -> dict[str, str]:
        h = {"Authorization": f"Bearer {self.token}"}
        if self.instance_id:
            h["fly-force-instance-id"] = self.instance_id
        if extra:
            h.update(extra)
        return h

    def request_json(self, method: str, path: str, timeout: int = 30) -> Any:
        url = f"{self.base_url}{path}"
        for attempt in range(6):
            try:
                req = urllib.request.Request(url, method=method, headers=self._headers())
                with urllib.request.urlopen(req, timeout=timeout) as r:
                    return json.loads(r.read().decode("utf-8"))
            except Exception:
                if attempt == 5:
                    raise
                time.sleep(1.5 * (attempt + 1))
        raise RuntimeError("unreachable")

    def download_resumable(
        self,
        rel_path: str,
        dst_path: Path,
        expected_size: int,
        expected_sha256: str,
    ) -> int:
        """Download rel_path into dst_path via .part + HTTP Range resume, verify SHA-256."""
        dst_path.parent.mkdir(parents=True, exist_ok=True)
        part_path = dst_path.with_suffix(dst_path.suffix + ".part")
        url = f"{self.base_url}/file/{urllib.parse.quote(rel_path)}"

        for attempt in range(10):
            existing = part_path.stat().st_size if part_path.exists() else 0
            if existing > expected_size:
                part_path.unlink(missing_ok=True)
                existing = 0
            if existing < expected_size:
                headers = self._headers({"Range": f"bytes={existing}-"} if existing > 0 else None)
                try:
                    req = urllib.request.Request(url, headers=headers)
                    with urllib.request.urlopen(req, timeout=60) as r:
                        mode = "ab" if (existing > 0 and r.status == 206) else "wb"
                        if mode == "wb":
                            existing = 0
                        with open(part_path, mode) as f:
                            while True:
                                chunk = r.read(1 << 19)  # 512 KB chunks
                                if not chunk:
                                    break
                                f.write(chunk)
                                existing += len(chunk)
                except Exception as exc:
                    if attempt == 9:
                        raise RuntimeError(f"Download failed after 10 attempts ({rel_path}): {exc}") from exc
                    time.sleep(min(15.0, 2.0 * (attempt + 1)))
                    continue

            if existing != expected_size:
                if attempt == 9:
                    raise RuntimeError(f"Size mismatch for {rel_path}: got {existing} != {expected_size}")
                time.sleep(2.0)
                continue

            h = hashlib.sha256()
            with open(part_path, "rb") as f:
                for chunk in iter(lambda: f.read(1 << 20), b""):
                    h.update(chunk)
            got_sha = h.hexdigest()
            if got_sha != expected_sha256:
                part_path.unlink(missing_ok=True)
                if attempt == 9:
                    raise RuntimeError(f"SHA-256 mismatch for {rel_path}: {got_sha} != {expected_sha256}")
                time.sleep(2.0)
                continue

            os.replace(part_path, dst_path)
            return expected_size

        raise RuntimeError("unreachable")


class ManifestStore:
    def __init__(self, out_dir: Path):
        self.out_dir = out_dir
        self.path = out_dir / "manifest.json"
        self.lock = threading.Lock()
        if self.path.exists():
            self.data: dict[str, Any] = json.loads(self.path.read_text(encoding="utf-8"))
        else:
            self.data = {"catalog": {}, "files": {}, "completed_jobs": []}

    def set_catalog(self, catalog: dict[str, Any]) -> None:
        with self.lock:
            self.data["catalog"] = catalog
            self._save_unlocked()

    def has_verified_file(self, rel_path: str) -> bool:
        with self.lock:
            entry = self.data["files"].get(rel_path)
        if not entry:
            return False
        p = self.out_dir / rel_path
        return p.is_file() and p.stat().st_size == entry["size"]

    def is_job_completed(self, job_id: str) -> bool:
        with self.lock:
            return job_id in self.data["completed_jobs"]

    def record_file(self, info: dict[str, Any]) -> None:
        with self.lock:
            self.data["files"][info["path"]] = info
            self._save_unlocked()

    def mark_job_completed(self, job_id: str) -> None:
        with self.lock:
            if job_id not in self.data["completed_jobs"]:
                self.data["completed_jobs"].append(job_id)
                self._save_unlocked()

    def _save_unlocked(self) -> None:
        self.out_dir.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(self.data, indent=2), encoding="utf-8")
        os.replace(tmp, self.path)


def _planet_row_jobs(catalog: dict[str, Any], ds: str, rows: list[int] | None = None) -> list[tuple[str, list[str]]]:
    meta = catalog["planets"][ds]
    row_list = rows if rows is not None else list(range(meta["grid_rows"]))
    return [
        (f"{ds}_r{r}", [f"{meta['body']}/{meta['kind']}/c{c}_r{r:02d}.jxl" for c in range(meta["grid_cols"])])
        for r in row_list
    ]


def build_job_plan(catalog: dict[str, Any], bodies: list[str]) -> list[tuple[str, list[str]]]:
    """Return ordered list of (job_id, expected_rel_paths_for_skip_check)."""
    jobs: list[tuple[str, list[str]]] = []
    row_specs: dict[str, list[tuple[str, list[int] | None]]] = {
        "moon": [("moon_dem", None), ("moon_albedo", None)],
        "moon_albedo_v3": [("moon_albedo_v3", None)],
        "moon_dem_lola_polar": [("moon_dem_lola", [0, 1, 2, 9, 10, 11])],
        "mars": [("mars_dem", None), ("mars_albedo", None)],
        "mars_albedo_v12_polar": [("mars_albedo_v12", [0, 1, 2, 9, 10, 11])],
    }
    for body in bodies:
        for ds, rows in row_specs.get(body, []):
            jobs.extend(_planet_row_jobs(catalog, ds, rows))
        if body == "moon_albedo_emp":
            jobs.extend(
                (f"moon_albedo_emp_q{q}", [f"moon/albedo_emp/c{q % 4}_r{(q // 4) * 4 + sr:02d}.jxl" for sr in range(4)])
                for q in range(8)
            )
        elif body == "mars_albedo_ctx":
            jobs.extend(
                (f"mars_albedo_ctx_q{q}", [f"mars/albedo_ctx/c{q % 8}_r{(q // 8) * 2 + sr:02d}.jxl" for sr in range(2)])
                for q in range(16)
            )
        elif body == "earth":
            jobs.extend(
                (
                    f"earth_p{pid:03d}",
                    [f"earth/p{pid:03d}_masks.zst", f"earth/p{pid:03d}_dem.jxl", f"earth/p{pid:03d}_rgb.jxl"],
                )
                for pid in catalog["earth"]["land_pack_ids"]
            )
    return jobs


def _poll_ready_job(
    client: FlyClient, tag: str, in_flight: list[str], skip_map: dict[str, list[str]]
) -> tuple[str, dict[str, Any]]:
    while True:
        for jid in list(in_flight):
            st = client.request_json("GET", f"/status/{jid}")
            if st["state"] == "unknown":
                print(f"[{tag} REQUEUE] {jid} unknown on server, re-triggering...", flush=True)
                skip_list = skip_map.get(jid, [])
                q = f"?skip={urllib.parse.quote(','.join(skip_list))}" if skip_list else ""
                client.request_json("POST", f"/build/{jid}{q}")
                continue
            if st["state"] in ("ready", "error"):
                return jid, st
        time.sleep(2.0)


def _download_job_files(
    client: FlyClient,
    store: ManifestStore,
    out_dir: Path,
    dl_pool: concurrent.futures.ThreadPoolExecutor,
    files: list[dict[str, Any]],
) -> tuple[int, int, list[str]]:
    def dl_one(fi: dict[str, Any]) -> int:
        rel = fi["path"]
        sz = client.download_resumable(rel, out_dir / rel, fi["size"], fi["sha256"])
        store.record_file(fi)
        client.request_json("DELETE", f"/file/{urllib.parse.quote(rel)}")
        return sz

    futs = [dl_pool.submit(dl_one, fi) for fi in files]
    job_bytes, job_files, errs = 0, 0, []
    for fut in futs:
        try:
            job_bytes += fut.result()
            job_files += 1
        except Exception as exc:
            errs.append(str(exc))
    return job_bytes, job_files, errs


def _run_machine_worker(
    client: FlyClient,
    args: argparse.Namespace,
    store: ManifestStore,
    job_q: queue.Queue[tuple[str, list[str]]],
    total_pending: int,
    t_start: float,
    stats: dict[str, int],
    stats_lock: threading.Lock,
    stop_event: threading.Event,
    failed_jobs: list[tuple[str, str]],
) -> None:
    tag = client.instance_id[:8] if client.instance_id else "vm0"
    in_flight: list[str] = []
    skip_map: dict[str, list[str]] = {}

    def enqueue_prefetch() -> None:
        while len(in_flight) < args.prefetch and not stop_event.is_set():
            try:
                jid, skip_list = job_q.get_nowait()
            except queue.Empty:
                break
            skip_map[jid] = skip_list
            q = f"?skip={urllib.parse.quote(','.join(skip_list))}" if skip_list else ""
            client.request_json("POST", f"/build/{jid}{q}")
            in_flight.append(jid)

    with concurrent.futures.ThreadPoolExecutor(max_workers=args.dl_workers) as dl_pool:
        enqueue_prefetch()
        while in_flight:
            free_gb = shutil.disk_usage(args.out_dir).free / 1e9
            if free_gb < args.min_free_gb:
                if not stop_event.is_set():
                    print(f"[STOP] Local disk free {free_gb:.1f} GB < floor {args.min_free_gb:.1f} GB.", flush=True)
                stop_event.set()
                for jid in in_flight:
                    try:
                        client.request_json("POST", f"/cleanup/{jid}")
                    except Exception:
                        pass
                break

            ready_jid, ready_st = _poll_ready_job(client, tag, in_flight, skip_map)
            in_flight.remove(ready_jid)
            enqueue_prefetch()

            if ready_st["state"] == "error":
                err = ready_st.get("error", "unknown")
                print(f"[{tag} JOB ERROR] {ready_jid}: {err}", flush=True)
                with stats_lock:
                    failed_jobs.append((ready_jid, err))
                client.request_json("POST", f"/cleanup/{ready_jid}")
                continue

            files = ready_st.get("files", [])
            t_dl = time.time()
            job_bytes, job_files, errs = _download_job_files(client, store, args.out_dir, dl_pool, files)
            for err in errs:
                print(f"[{tag} DL ERROR] {ready_jid}: {err}", flush=True)
                with stats_lock:
                    failed_jobs.append((ready_jid, err))
            client.request_json("POST", f"/cleanup/{ready_jid}")
            if errs:
                continue

            store.mark_job_completed(ready_jid)
            rate_job = job_bytes / max(0.1, time.time() - t_dl) / 1e6
            free_gb_now = shutil.disk_usage(args.out_dir).free / 1e9
            with stats_lock:
                stats["jobs_done"] += 1
                stats["bytes"] += job_bytes
                stats["files"] += job_files
                jd, bs = stats["jobs_done"], stats["bytes"]
            rate_avg = bs / max(0.1, time.time() - t_start) / 1e6
            bsec = ready_st.get("build_sec")
            print(
                f"[{jd:3d}/{total_pending}] [{tag}] {ready_jid:14s} | "
                f"{len(files)}f {job_bytes / 1e6:6.1f} MB ({rate_job:4.1f} MB/s, build {bsec}s) | "
                f"total {bs / 1e9:5.2f} GB ({rate_avg:4.1f} MB/s avg) | free {free_gb_now:5.1f} GB",
                flush=True,
            )


def _parse_args() -> argparse.Namespace:
    ap = argparse.ArgumentParser(description="Pull lossless planetary sources from ephemeral Fly.io proxy.")
    ap.add_argument("--base-url", required=True)
    ap.add_argument("--token", required=True)
    ap.add_argument("--out-dir", type=Path, default=Path.home() / ".cache/earth_connect_sources")
    ap.add_argument("--bodies", type=str, default="moon,mars,earth")
    ap.add_argument("--instance-ids", type=str, default="", help="Comma-separated Fly machine IDs to fan out across")
    ap.add_argument("--prefetch", type=int, default=3, help="Jobs to build ahead per Fly machine")
    ap.add_argument("--dl-workers", type=int, default=3, help="Concurrent file downloads per Fly machine")
    ap.add_argument("--min-free-gb", type=float, default=15.0, help="Stop cleanly if local free disk drops below this")
    return ap.parse_args()


def main() -> None:
    args = _parse_args()
    bodies = [b.strip().lower() for b in args.bodies.split(",") if b.strip()]
    instance_ids: list[str | None] = [x.strip() for x in args.instance_ids.split(",") if x.strip()] or [None]
    args.out_dir.mkdir(parents=True, exist_ok=True)
    store = ManifestStore(args.out_dir)

    print(f"Connecting to {args.base_url} across {len(instance_ids)} machine(s) ...", flush=True)
    clients = [FlyClient(args.base_url, args.token, iid) for iid in instance_ids]
    for cl in clients:
        health = cl.request_json("GET", "/health")
        tag = cl.instance_id[:8] if cl.instance_id else "default"
        print(f"  [{tag}] healthy: {health}", flush=True)

    catalog = clients[0].request_json("GET", "/catalog")
    store.set_catalog(catalog)

    all_jobs = build_job_plan(catalog, bodies)
    pending: list[tuple[str, list[str]]] = []
    skipped_jobs = 0
    for job_id, expected_rels in all_jobs:
        if store.is_job_completed(job_id):
            skipped_jobs += 1
            continue
        if not [r for r in expected_rels if not store.has_verified_file(r)]:
            store.mark_job_completed(job_id)
            skipped_jobs += 1
            continue
        pending.append((job_id, [r for r in expected_rels if store.has_verified_file(r)]))

    print(
        f"Plan: {len(all_jobs)} total jobs | {skipped_jobs} already done | {len(pending)} remaining | "
        f"bodies={bodies} | machines={len(clients)} | out={args.out_dir}",
        flush=True,
    )
    if not pending:
        print("All requested sources are already downloaded and verified locally!", flush=True)
        return

    job_q: queue.Queue[tuple[str, list[str]]] = queue.Queue()
    for item in pending:
        job_q.put(item)

    t_start = time.time()
    stats_lock = threading.Lock()
    stop_event = threading.Event()
    stats = {"bytes": 0, "files": 0, "jobs_done": 0}
    failed_jobs: list[tuple[str, str]] = []

    threads = [
        threading.Thread(
            target=_run_machine_worker,
            args=(cl, args, store, job_q, len(pending), t_start, stats, stats_lock, stop_event, failed_jobs),
            daemon=False,
        )
        for cl in clients
    ]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    print(
        f"\nDone: {stats['jobs_done']}/{len(pending)} jobs | {stats['files']} files | "
        f"{stats['bytes'] / 1e9:.2f} GB in {(time.time() - t_start) / 60:.1f} min | "
        f"failed={len(failed_jobs)}",
        flush=True,
    )
    if failed_jobs:
        for jid, err in failed_jobs:
            print(f"  FAILED {jid}: {err}", flush=True)
        raise SystemExit(1)


if __name__ == "__main__":
    main()
