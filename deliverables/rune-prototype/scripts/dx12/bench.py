"""Windows x64. Launch only isolated Skylight fixture processes."""
import csv
import ctypes as c
import json
import os
import statistics
import subprocess
import sys
import time
from pathlib import Path

exe, folder, mode = Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve(), sys.argv[3]
folder.mkdir(parents=True, exist_ok=True)
kernel = c.windll.kernel32
ui = c.windll.user32


def memory(p):
    # PROCESS_MEMORY_COUNTERS_EX2 (Win11 x64)
    counters = (c.c_uint64 * 12)()
    counters[0] = c.sizeof(counters)
    if not kernel.K32GetProcessMemoryInfo(c.c_void_p(int(p._handle)), counters, counters[0]):
        raise c.WinError()
    assert counters[10] > 0
    return [round(counters[i] / 1048576, 2) for i in (2, 10, 9)]


def resize(pid, wide):
    @c.WINFUNCTYPE(c.c_bool, c.c_void_p, c.c_void_p)
    def visit(hwnd, _):
        owner = c.c_ulong()
        h = c.c_void_p(hwnd)
        ui.GetWindowThreadProcessId(h, c.byref(owner))
        if owner.value == pid and ui.IsWindowVisible(h):
            ui.SetWindowPos(h, 0, 0, 0, *( (1420, 880) if wide else (1100, 700)), 0x16)
        return True
    ui.EnumWindows(visit, 0)


def run(cap, scene, seconds, feed=0, change=False, full=False):
    home = folder / str(time.time_ns())
    home.mkdir()
    env = dict(os.environ, TEST_CAP=str(cap), SKYLIGHT_HOME=str(home),
               SKYLIGHT_SOURCE="fixture", SKYLIGHT_PERF_FEED=str(feed),
               SKYLIGHT_R3_FRAME_LOG=str(home / "frames.csv"),
               SKYLIGHT_INSTANCE=home.name)
    if full:
        env["TEST_FULL"] = "1"
    samples = []
    with (home / "trace").open("wb") as stream:
        size = ["--size", "1200x760"] if mode in ("compare", "release", "reverse") else []
        p = subprocess.Popen([exe, "--scene", scene] + size, env=env, cwd=home,
                             stdout=stream, stderr=subprocess.STDOUT)
        try:
            for i in range(seconds):
                time.sleep(1)
                assert p.poll() is None, (home, p.returncode)
                samples.append(memory(p))
                if change and i >= 2:
                    resize(p.pid, i % 2)
        finally:
            p.kill()
            p.wait()
    (home / "memory.json").write_text(json.dumps(samples))
    rows = list(csv.DictReader((home / "frames.csv").open()))
    gpu_rows = [r for r in rows if r["outcome"] == "Drawn" and r["drawable"]]
    draws = [float(r["at_ms"]) for r in gpu_rows if float(r["at_ms"]) >= 3000]
    delta = sorted(b-a for a,b in zip(draws, draws[1:]))
    trace = (home / "trace").read_text(errors="replace").splitlines()
    presents = [list(map(int, r.split()[1:])) for r in trace if r.startswith("PRESENT ")]
    alloc = [list(map(int, r.split()[1:])) for r in trace if r.startswith("ALLOC ")]
    total = burst = high = post = 0
    presented = False
    for r in trace:
        if r.startswith("ALLOC "):
            n = int(r.split()[1])
            total += n
            burst += n
            high = max(high, burst)
        elif r.startswith("PRESENT "):
            if presented:
                post = max(post, burst)
            presented = True
            burst = 0
    adapter = next((r for r in trace if r.startswith("rune: GPU ")), "")
    if "Dx12, DiscreteGpu" not in adapter or not gpu_rows:
        raise RuntimeError(f"No discrete DX12 output in {home}")
    if mode != "release" and (not presents or not alloc):
        raise RuntimeError(f"Missing diagnostic events in {home}")
    if full and "FULL_OK" not in trace:
        raise RuntimeError(f"Full-heap test failed in {home}")
    info = dict(id=home.name, cap=cap, scene=scene, seconds=seconds, feed=feed, resize=change,
                memory=[round(statistics.median(v),2) for v in zip(*samples[-min(10, seconds//2):])],
                gpu=[r for r in trace if r.startswith("GPU ")], frames=len(presents),
                sizes=sorted(set(tuple(r[:2]) for r in presents)),
                last=presents[-1][2:] if presents else [], peak=list(map(max,zip(*alloc))),
                aux=list(map(max,zip(*(r[3:] for r in presents)))), total=total, burst=high,
                full="FULL_OK" in trace, draws=len(draws), adapter=adapter,
                drawable=len(gpu_rows), post=post)
    if feed and delta:
        info.update(end_ms=draws[-1], fps=round(1000*len(delta)/sum(delta),2),
                    p95=round(delta[int(.95*len(delta))],2), p99=round(delta[int(.99*len(delta))],2))
    print(json.dumps(info), flush=True)
    with (folder / "results.jsonl").open("a") as out:
        print(json.dumps(info), file=out)


if mode == "probe":
    run(65536, "log-active", 7, 3000, True, True)
if mode == "compare":
    for cap in (1000000,65536,131072,131072,65536,1000000):
        run(cap, "idle", 32)
        run(cap, "log-active", 24, 3000)
if mode == "coverage":
    for cap in (1000000,131072,65536):
        for scene in ("r2-split-v","r2-split-h","ui-copy-observe-expired","r1-tree-hover","settings"):
            run(cap, scene, 6, change=True)
    run(65536, "log-active", 120, 3000)
if mode == "release":
    run(65536, "idle", 32)
    run(65536, "log-active", 24, 3000)
if mode == "reverse":
    for cap in (131072,65536,1000000):
        run(cap, "log-active", 24, 3000)

if mode == "snap":
    import hashlib
    for scene in ("idle", "log-2000", "r2-split-v", "r2-split-h",
                  "ui-copy-observe-expired", "r1-tree-hover", "settings"):
        for cap in (1000000,131072,65536):
            home = folder / f"{scene}-{cap}"
            home.mkdir()
            env = dict(os.environ, TEST_CAP=str(cap), SKYLIGHT_HOME=str(home),
                       SKYLIGHT_SOURCE="fixture", SKYLIGHT_INSTANCE=home.name)
            with (home / "trace").open("wb") as stream:
                subprocess.run([exe, "--scene", scene, "--size", "1200x760", "--scale", "1",
                                "--snap", "frame.png"], env=env, cwd=home, timeout=60,
                               stdout=stream, stderr=subprocess.STDOUT, check=True)
            digest = hashlib.sha256((home / "frame.png").read_bytes()).hexdigest()
            print(scene, cap, digest, flush=True)
