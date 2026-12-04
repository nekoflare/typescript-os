#!/usr/bin/env python3
"""Live kernel profiler for JSOS in QEMU (make run-profile).

Runs QEMU (the command after "--"), samples its threads with perf events (the
kernel interface behind `perf kvm`), attributes guest samples to the kernel's
symbols (--elf: kernel/bin-ARCH/jsos), and serves a web app with the results
while the VM runs. Where it has debug information (jsosc -g; jsos.debug beside
it, which it names), symbols are shown by the names
and places it gives them (Mixer.fill, src/aud/mixer.ts:339), and hot
instructions by the source lines they came from.

Two perf events are recorded on the QEMU process:
  cycles:G  counts only while a vCPU executes guest code.  A sample whose IP
            is a guest address is attributed to that guest symbol or to guest
            user mode.  A cycles:G sample that is reported in host mode is
            NMI skid (the overflow interrupt arrived after the VM exit), so
            it is guest time whose location is unknown.
  cycles:H  counts only host code on QEMU threads: KVM exit handling (host
            kernel) and device emulation (QEMU user code).
Halted vCPUs produce no samples; that time is idle.

  kprof.py --elf jsos [--port N] [--period N] -- qemu ...
  kprof.py --load profile.json.gz [--elf jsos] [--port N]
"""

import argparse
import bisect
import gzip
import http.server
import json
import os
import re
import signal
import struct
import subprocess
import sys
import threading
import time
import urllib.parse

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from jsnames import js_name  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
BUCKET_NS = 20_000_000          # timeline resolution: 20 ms
COARSE = 50                     # fine buckets per coarse (1 s) rollup

# Symbol-table ids of the pseudo symbols; real symbols follow them.
PSEUDO = [
    ("[guest user]", "user"),
    ("[guest kernel: outside the ELF]", "kernel"),
    ("[guest kernel: low address (firmware/boot)]", "kernel"),
    ("[guest, NMI skid]", "skid"),
    ("[host: KVM exits]", "host"),
    ("[host: QEMU device emulation]", "host"),
    ("[QEMU other threads]", "other"),
]
SYM_USER, SYM_KNOSYM, SYM_LOWMEM, SYM_SKID, SYM_KVM, SYM_QEMU, SYM_OTHER = range(len(PSEUDO))
CATS = ["kernel", "user", "skid", "host", "other"]
CAT_INDEX = {c: i for i, c in enumerate(CATS)}

# perf_event_header.misc cpumode values
MISC_KERNEL, MISC_USER, MISC_GUEST_KERNEL, MISC_GUEST_USER = 1, 2, 4, 5

log_file = None


def log(*args):
    msg = "[kprof] " + " ".join(str(a) for a in args)
    if log_file:
        log_file.write(time.strftime("%H:%M:%S ") + msg + "\n")
        log_file.flush()


def say(*args):
    """Print to the terminal (QEMU serial shares it) and the log."""
    log(*args)
    sys.stderr.write("\r[kprof] " + " ".join(str(a) for a in args) + "\r\n")
    sys.stderr.flush()


# ---------------------------------------------------------------- symbols

class Symbols:
    def __init__(self, elf):
        self.elf = elf
        self.names = [n for n, _ in PSEUDO]
        self.cats = [c for _, c in PSEUDO]
        self.info = [{"name": n, "cat": c, "pseudo": True} for n, c in PSEUDO]
        self.starts = []
        self.ends = []
        self.ids = []
        if elf:
            self._load_elf(elf)

    def _load_elf(self, elf):
        out = subprocess.run(["nm", "-S", "-n", elf], capture_output=True,
                             text=True, check=True).stdout
        rows = []
        for line in out.splitlines():
            parts = line.split()
            if len(parts) == 4 and parts[2] in "tTwW":
                rows.append((int(parts[0], 16), int(parts[1], 16), parts[3]))
            elif len(parts) == 3 and parts[1] in "tTwW":
                rows.append((int(parts[0], 16), 0, parts[2]))
        rows.sort()
        # Symbols without a size (assembly labels) extend to the next one.
        for i, (addr, size, name) in enumerate(rows):
            if size == 0:
                nxt = rows[i + 1][0] if i + 1 < len(rows) else addr + 16
                size = max(nxt - addr, 1)
            if self.starts and addr == self.starts[-1]:
                continue        # alias at the same address: keep the first
            sid = len(self.names)
            # "hex": JavaScript numbers cannot hold 64-bit addresses exactly.
            entry = {"name": name, "cat": "kernel", "addr": addr,
                     "hex": f"{addr:#x}", "size": size}
            self.names.append(name)
            self.cats.append("kernel")
            self.info.append(entry)
            self.starts.append(addr)
            self.ends.append(addr + size)
            self.ids.append(sid)
        log("loaded", len(self.starts), "symbols from", elf)
        self._debug_names(elf)

    def _debug_names(self, elf):
        """Names and places from the debug information, where it has them:
        it names a function by its C name, which jsnames.py reads as the
        source has it (Mixer.fill rather than js_ZMixer_002efill_Z90), and
        jsosc -g says where it is (src/aud/mixer.ts:339). The symbol's own
        name is kept as "sym"."""
        entries = [e for e in self.info if "addr" in e]
        try:
            out = subprocess.run(
                ["llvm-symbolizer", "--obj", elf, "--functions=short", "--inlining=false"],
                input="".join(f"{e['addr']:#x}\n" for e in entries),
                capture_output=True, text=True, check=True).stdout
        except (OSError, subprocess.CalledProcessError) as e:
            log("no debug names:", e)
            return
        lines = out.split("\n")
        named = 0
        for i, e in enumerate(entries):
            if 3 * i + 1 >= len(lines):
                break
            fn, loc = js_name(lines[3 * i]), lines[3 * i + 1]
            src = self.source_place(loc)
            if src:
                e["src"] = src
            if fn and fn != "??" and fn != e["name"]:
                e["sym"] = e["name"]
                e["name"] = fn
                self.names[self._sid(e)] = fn
                named += 1
        log("named", named, "symbols from the debug information")

    def _sid(self, entry):
        return self.ids[bisect.bisect_left(self.starts, entry["addr"])]

    def source_place(self, loc):
        """FILE:LINE[:COL] from llvm-symbolizer or objdump -l as a short
        "path:line" (relative to the kernel's directory), or None."""
        m = re.match(r"(.*?):(\d+)(?::\d+)?(?: \(discriminator \d+\))?$", loc.strip())
        if not m or m.group(1) in ("", "??") or m.group(2) == "0":
            return None
        path = m.group(1)
        if os.path.isabs(path):
            base = os.path.dirname(os.path.dirname(os.path.abspath(self.elf)))
            path = os.path.relpath(path, base)
        return f"{path}:{m.group(2)}"

    def lookup(self, ip):
        i = bisect.bisect_right(self.starts, ip) - 1
        if i >= 0 and ip < self.ends[i]:
            return self.ids[i]
        return SYM_LOWMEM if ip < 1 << 47 else SYM_KNOSYM

    def by_name(self, name):
        try:
            return self.names.index(name)
        except ValueError:
            return None


# ---------------------------------------------------------------- profile

class Profile:
    """Samples aggregated into 20 ms buckets per lane and symbol."""

    def __init__(self, syms):
        self.syms = syms
        self.lock = threading.Lock()
        self.lanes = []             # display names; vCPUs first
        self.lane_of_tid = {}
        self.fine = []              # per bucket: {(lane, sym): samples}
        self.coarse = []            # per second: {(lane, sym): samples}
        self.cat_rows = []          # per bucket: flat [lane*len(CATS)+cat]
        self.ip_counts = {}         # guest kernel ip -> samples (whole run)
        self.freq = []              # (bucket, host MHz) estimates
        self.t0 = None
        self.samples = 0
        self.lost = 0
        self.period = 0
        self.status = "starting"
        self.started_wall = time.time()
        self.qemu_cmd = []
        self.version = 0

    def ensure_lanes(self, names):
        for n in names:
            if n not in self.lanes:
                self.lanes.append(n)
                for row in self.cat_rows:
                    row.extend([0] * len(CATS))

    def _bucket(self, b):
        while len(self.fine) <= b:
            self.fine.append({})
            self.cat_rows.append([0] * (len(self.lanes) * len(CATS)))
        while len(self.coarse) <= b // COARSE:
            self.coarse.append({})

    def add(self, t, lane, sym, ip=None):
        if self.t0 is None:
            self.t0 = t
        b = max(0, (t - self.t0) // BUCKET_NS)
        with self.lock:
            self._bucket(b)
            key = (lane, sym)
            fb = self.fine[b]
            fb[key] = fb.get(key, 0) + 1
            cb = self.coarse[b // COARSE]
            cb[key] = cb.get(key, 0) + 1
            cat = CAT_INDEX[self.syms.cats[sym]]
            self.cat_rows[b][lane * len(CATS) + cat] += 1
            if ip is not None:
                self.ip_counts[ip] = self.ip_counts.get(ip, 0) + 1
            self.samples += 1

    def now_bucket(self):
        if self.t0 is None:
            return 0
        return len(self.fine)

    def add_freq(self, mhz):
        with self.lock:
            self.freq.append((len(self.fine), mhz))

    # ---- queries (caller holds no lock; each takes it)

    def window_sum(self, b0, b1, lanes):
        """Sum {(lane, sym): n} over fine buckets [b0, b1)."""
        total = {}

        def merge(d):
            for (lane, sym), n in d.items():
                if lanes is None or lane in lanes:
                    k = (lane, sym)
                    total[k] = total.get(k, 0) + n

        with self.lock:
            b1 = min(b1, len(self.fine))
            b = max(0, b0)
            while b < b1:
                if b % COARSE == 0 and b + COARSE <= b1 and b // COARSE < len(self.coarse):
                    merge(self.coarse[b // COARSE])
                    b += COARSE
                else:
                    merge(self.fine[b])
                    b += 1
        return total

    def series(self, sym, b0, b1, cols, lanes):
        b1 = min(b1, len(self.fine))
        span = max(b1 - b0, 1)
        out = [0] * cols
        with self.lock:
            for b in range(max(b0, 0), b1):
                fb = self.fine[b]
                c = (b - b0) * cols // span
                for (lane, s), n in fb.items():
                    if s == sym and (lanes is None or lane in lanes):
                        out[c] += n
        return out

    def to_json(self):
        with self.lock:
            return {
                "format": "kprof-1",
                "bucket_ns": BUCKET_NS,
                "period": self.period,
                "lanes": self.lanes,
                "symbols": self.syms.info,
                "fine": [[[l, s, n] for (l, s), n in fb.items()] for fb in self.fine],
                "ip_counts": [[ip, n] for ip, n in self.ip_counts.items()],
                "freq": self.freq,
                "samples": self.samples,
                "lost": self.lost,
                "started_wall": self.started_wall,
                "qemu_cmd": self.qemu_cmd,
                "elf": self.syms.elf,
            }

    @classmethod
    def from_json(cls, data, syms):
        p = cls(syms)
        syms.info = data["symbols"]
        syms.names = [s["name"] for s in syms.info]
        syms.cats = [s["cat"] for s in syms.info]
        for sid, s in enumerate(syms.info):
            if "addr" in s:
                syms.starts.append(s["addr"])
                syms.ends.append(s["addr"] + s["size"])
                syms.ids.append(sid)
        p.period = data["period"]
        p.lanes = data["lanes"]
        p.t0 = 0
        for b, rows in enumerate(data["fine"]):
            p._bucket(b)
            for lane, sym, n in rows:
                p.fine[b][(lane, sym)] = n
                cb = p.coarse[b // COARSE]
                cb[(lane, sym)] = cb.get((lane, sym), 0) + n
                p.cat_rows[b][lane * len(CATS) + CAT_INDEX[syms.cats[sym]]] += n
        p.ip_counts = {ip: n for ip, n in data["ip_counts"]}
        p.freq = [tuple(f) for f in data["freq"]]
        p.samples = data["samples"]
        p.lost = data["lost"]
        p.started_wall = data["started_wall"]
        p.qemu_cmd = data.get("qemu_cmd", [])
        p.status = "loaded"
        return p


# ---------------------------------------------------------------- perf

# perf_event_open(2) directly, the same kernel interface `perf kvm record`
# uses, so the ring buffers can be drained every 50 ms for the live view
# (perf record only writes when a buffer is half full).

import ctypes
import mmap

libc = ctypes.CDLL(None, use_errno=True)
libc.syscall.restype = ctypes.c_long
NR_perf_event_open = 298
PERF_EVENT_IOC_ID = 0x80082407
PERF_EVENT_IOC_SET_OUTPUT = 0x2405
PERF_RECORD_LOST = 2
PERF_RECORD_SAMPLE = 9
S_IP, S_TID, S_TIME, S_ID = 1 << 0, 1 << 1, 1 << 2, 1 << 6
F_SAMPLE_ID_ALL, F_EXCLUDE_HOST, F_EXCLUDE_GUEST = 1 << 18, 1 << 19, 1 << 20
EV_GUEST, EV_HOST = 0, 1
PAGE = mmap.PAGESIZE


def perf_open(tid, period, flags):
    attr = bytearray(128)
    # type HARDWARE, size, config CPU_CYCLES, period, sample_type, read_format, flags
    struct.pack_into("<IIQQQQQ", attr, 0, 0, len(attr), 0, period,
                     S_IP | S_TID | S_TIME | S_ID, 0, flags)
    buf = (ctypes.c_char * len(attr)).from_buffer(attr)
    fd = libc.syscall(NR_perf_event_open, buf, tid, -1, -1, 0)
    if fd < 0:
        err = ctypes.get_errno()
        raise OSError(err, f"perf_event_open(tid {tid}): {os.strerror(err)}")
    return fd


class Ring:
    def __init__(self, fd, pages):
        self.fd = fd
        self.map = mmap.mmap(fd, (1 + pages) * PAGE, mmap.MAP_SHARED,
                             mmap.PROT_READ | mmap.PROT_WRITE)
        off, size = struct.unpack_from("<QQ", self.map, 1040)
        self.off = off or PAGE
        self.size = size or pages * PAGE

    def drain(self):
        """Return the unread bytes and mark them consumed."""
        head, tail = struct.unpack_from("<QQ", self.map, 1024)
        if head == tail:
            return b""
        start = self.off + tail % self.size
        n = head - tail
        end = start + n
        limit = self.off + self.size
        if end <= limit:
            data = self.map[start:end]
        else:
            data = self.map[start:limit] + self.map[self.off:self.off + end - limit]
        struct.pack_into("<Q", self.map, 1032, head)
        return data


class Sampler:
    """Per-thread cycles:G and cycles:H events on every QEMU thread."""

    def __init__(self, prof, qemu_pid, period):
        self.prof = prof
        self.pid = qemu_pid
        self.period = period
        self.rings = {}         # tid -> Ring
        self.fds = {}           # tid -> [fd, ...]
        self.event_of_id = {}   # sample id -> EV_GUEST / EV_HOST
        self.failed = set()

    def attach(self, tid, name):
        m = re.match(r"CPU (\d+)/KVM", name)
        try:
            if m:
                lane_name = f"vCPU {m.group(1)}"
                g = perf_open(tid, self.period, F_EXCLUDE_HOST)
                h = perf_open(tid, self.period, F_EXCLUDE_GUEST)
                fds = [(g, EV_GUEST), (h, EV_HOST)]
                pages = 128
            else:
                lane_name = "QEMU other threads"
                h = perf_open(tid, self.period, F_EXCLUDE_GUEST)
                fds = [(h, EV_HOST)]
                pages = 8
        except OSError as e:
            if tid not in self.failed:
                log("cannot attach", tid, name, e)
            self.failed.add(tid)
            return
        ring = Ring(fds[0][0], pages)
        for fd, ev in fds:
            idbuf = ctypes.c_uint64()
            libc.ioctl(fd, PERF_EVENT_IOC_ID, ctypes.byref(idbuf))
            self.event_of_id[idbuf.value] = ev
            if fd != fds[0][0]:
                if libc.ioctl(fd, PERF_EVENT_IOC_SET_OUTPUT, fds[0][0]) != 0:
                    log("SET_OUTPUT failed for", tid)
        self.rings[tid] = ring
        self.fds[tid] = [fd for fd, _ in fds]
        with self.prof.lock:
            self.prof.ensure_lanes([lane_name])
            self.prof.lane_of_tid[tid] = self.prof.lanes.index(lane_name)

    def scan(self):
        try:
            tids = {int(t) for t in os.listdir(f"/proc/{self.pid}/task")}
        except OSError:
            return
        for tid in tids - set(self.rings) - self.failed:
            name = thread_name(self.pid, tid)
            if name is not None:
                self.attach(tid, name)
        for tid in set(self.rings) - tids:
            self.poll_one(tid)
            self.detach(tid)

    def detach(self, tid):
        ring = self.rings.pop(tid)
        ring.map.close()
        for fd in self.fds.pop(tid):
            os.close(fd)

    def poll_one(self, tid):
        data = self.rings[tid].drain()
        out = []
        off = 0
        n = len(data)
        while off + 8 <= n:
            typ, misc, size = struct.unpack_from("<IHH", data, off)
            if size < 8:
                break
            if typ == PERF_RECORD_SAMPLE:
                ip, _, stid, t, sid = struct.unpack_from("<QIIQQ", data, off + 8)
                out.append((t, stid, ip, misc, sid))
            elif typ == PERF_RECORD_LOST:
                self.prof.lost += struct.unpack_from("<QQ", data, off + 8)[1]
            off += size
        return out

    def poll(self):
        batch = []
        for tid in list(self.rings):
            batch.extend(self.poll_one(tid))
        batch.sort()
        prof = self.prof
        lookup = prof.syms.lookup
        for t, tid, ip, misc, sid in batch:
            lane = prof.lane_of_tid.get(tid)
            if lane is None:
                continue
            mode = misc & 7
            if self.event_of_id.get(sid) == EV_GUEST:
                if mode == MISC_GUEST_KERNEL:
                    sym = lookup(ip)
                    prof.add(t, lane, sym, ip)
                elif mode == MISC_GUEST_USER:
                    prof.add(t, lane, SYM_USER)
                else:
                    # A guest-only counter overflowed, but the NMI landed
                    # after the VM exit: guest time at an unknown place.
                    prof.add(t, lane, SYM_SKID)
            elif prof.lanes[lane] == "QEMU other threads":
                prof.add(t, lane, SYM_OTHER)
            elif mode == MISC_KERNEL:
                prof.add(t, lane, SYM_KVM)
            elif mode == MISC_USER:
                prof.add(t, lane, SYM_QEMU)

    def run(self, stop):
        last_scan = 0
        while not stop.is_set():
            now = time.monotonic()
            if now - last_scan >= 1.0:
                self.scan()
                last_scan = now
            self.poll()
            stop.wait(0.05)
        self.poll()
        for tid in list(self.rings):
            self.detach(tid)


def thread_name(pid, tid):
    try:
        with open(f"/proc/{pid}/task/{tid}/comm") as f:
            return f.read().strip()
    except OSError:
        return None


def vcpu_threads(pid):
    out = {}
    try:
        for tid in os.listdir(f"/proc/{pid}/task"):
            name = thread_name(pid, tid) or ""
            m = re.match(r"CPU (\d+)/KVM", name)
            if m:
                out[int(m.group(1))] = int(tid)
    except OSError:
        pass
    return out


def freq_sampler(prof, qemu_pid, stop):
    """Once a second, record the mean clock of host CPUs running vCPUs."""
    while not stop.wait(1.0):
        cpus = set()
        for tid in vcpu_threads(qemu_pid).values():
            try:
                with open(f"/proc/{qemu_pid}/task/{tid}/stat") as f:
                    fields = f.read().rsplit(")", 1)[1].split()
                cpus.add(int(fields[36]))
            except (OSError, IndexError, ValueError):
                pass
        mhz = []
        for c in cpus:
            try:
                with open(f"/sys/devices/system/cpu/cpu{c}/cpufreq/scaling_cur_freq") as f:
                    mhz.append(int(f.read()) / 1000)
            except (OSError, ValueError):
                pass
        if mhz and prof.t0 is not None:
            prof.add_freq(sum(mhz) / len(mhz))


# ---------------------------------------------------------------- web

class Handler(http.server.BaseHTTPRequestHandler):
    prof = None
    annotate_cache = {}

    def log_message(self, fmt, *args):
        log("http", fmt % args)

    def send(self, code, body, ctype="application/json"):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, separators=(",", ":")).encode()
        elif isinstance(body, str):
            body = body.encode()
        enc = self.headers.get("Accept-Encoding", "")
        if len(body) > 4096 and "gzip" in enc:
            body = gzip.compress(body, 5)
            gz = True
        else:
            gz = False
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "no-store")
        if gz:
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        url = urllib.parse.urlparse(self.path)
        q = {k: v[0] for k, v in urllib.parse.parse_qs(url.query).items()}
        try:
            if url.path in ("/", "/index.html"):
                with open(os.path.join(HERE, "index.html"), "rb") as f:
                    self.send(200, f.read(), "text/html; charset=utf-8")
            elif url.path == "/api/meta":
                self.send(200, self.meta(q))
            elif url.path == "/api/timeline":
                self.send(200, self.timeline(q))
            elif url.path == "/api/top":
                self.send(200, self.top(q))
            elif url.path == "/api/series":
                self.send(200, self.series(q))
            elif url.path == "/api/annotate":
                self.send(200, self.annotate(q))
            elif url.path == "/api/download":
                data = gzip.compress(json.dumps(self.prof.to_json()).encode(), 6)
                self.send_response(200)
                self.send_header("Content-Type", "application/gzip")
                self.send_header("Content-Disposition",
                                 'attachment; filename="kprof.json.gz"')
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            else:
                self.send(404, {"error": "not found"})
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:      # report instead of killing the server
            log("error", self.path, repr(e))
            self.send(500, {"error": repr(e)})

    def lanes_arg(self, q):
        if not q.get("lanes"):
            return None
        return {int(x) for x in q["lanes"].split(",") if x != ""}

    def meta(self, q):
        p = self.prof
        with p.lock:
            nsyms = len(p.syms.info)
            since = int(q.get("syms_since", 0))
            return {
                "status": p.status,
                "bucket_ns": BUCKET_NS,
                "coarse": COARSE,
                "period": p.period,
                "lanes": p.lanes,
                "cats": CATS,
                "buckets": len(p.fine),
                "samples": p.samples,
                "lost": p.lost,
                "started_wall": p.started_wall,
                "freq": p.freq,
                "symbols": p.syms.info[since:nsyms],
                "symbols_total": nsyms,
                "qemu_cmd": p.qemu_cmd,
                "elf": p.syms.elf,
            }

    def timeline(self, q):
        p = self.prof
        since = int(q.get("since", 0))
        with p.lock:
            rows = p.cat_rows[since:]
            # The last bucket is still filling; the client refetches it.
            return {"since": since, "width": len(p.lanes) * len(CATS),
                    "rows": rows}

    def window(self, q):
        b0 = int(q.get("b0", 0))
        b1 = int(q.get("b1", self.prof.now_bucket()))
        return b0, b1

    def top(self, q):
        p = self.prof
        b0, b1 = self.window(q)
        lanes = self.lanes_arg(q)
        total = p.window_sum(b0, b1, lanes)
        per_sym = {}
        for (lane, sym), n in total.items():
            e = per_sym.setdefault(sym, [0, {}])
            e[0] += n
            e[1][lane] = e[1].get(lane, 0) + n
        rows = sorted(per_sym.items(), key=lambda kv: -kv[1][0])
        limit = int(q.get("limit", 200))
        return {
            "b0": b0, "b1": b1,
            "total": sum(e[0] for _, e in rows),
            "rows": [{"sym": s, "n": e[0], "lanes": e[1]} for s, e in rows[:limit]],
            "nrows": len(rows),
        }

    def series(self, q):
        b0, b1 = self.window(q)
        cols = max(1, min(int(q.get("cols", 300)), 2000))
        sym = int(q["sym"])
        return {"b0": b0, "b1": b1, "cols": cols,
                "data": self.prof.series(sym, b0, b1, cols, self.lanes_arg(q))}

    def annotate(self, q):
        p = self.prof
        sym = int(q["sym"])
        info = p.syms.info[sym]
        if "addr" not in info:
            if sym not in (SYM_KNOSYM, SYM_LOWMEM) or not p.syms.starts:
                return {"error": "no code for this symbol"}
            with p.lock:
                hits = [(n, ip) for ip, n in p.ip_counts.items()
                        if p.syms.lookup(ip) == sym]
            hits.sort(reverse=True)
            return {"sym": sym, "addresses": [[f"{ip:#x}", n] for n, ip in hits[:40]]}
        if not p.syms.elf or not os.path.exists(p.syms.elf):
            return {"error": "the kernel's ELF is not available"}
        start, end = info["addr"], info["addr"] + info["size"]
        lines = self.annotate_cache.get(sym)
        if lines is None:
            # -l: the source lines (and functions inlined) instructions came from.
            out = subprocess.run(
                ["objdump", "-d", "-l", "--no-show-raw-insn", "-M", "intel",
                 f"--start-address={start:#x}", f"--stop-address={end:#x}",
                 p.syms.elf], capture_output=True, text=True).stdout
            lines = []
            fn, src = None, None
            for line in out.splitlines():
                m = re.match(r"\s*([0-9a-f]+):\s+(.*)", line)
                if m:
                    lines.append([int(m.group(1), 16), m.group(2).strip(), (fn or "") + (" " if fn and src else "") + (src or "")])
                    continue
                f = re.match(r"^(\S.*)\(\):$", line)
                if f:
                    fn = f.group(1)
                    continue
                place = p.syms.source_place(line) if line.strip() and not line.startswith(" ") else None
                if place:
                    src = place
            self.annotate_cache[sym] = lines
        with p.lock:
            counts = [p.ip_counts.get(addr, 0) for addr, _, _ in lines]
            # Skid: attribute IPs that fall between instructions to the
            # previous instruction.
            addrs = [a for a, _, _ in lines]
            for ip, n in p.ip_counts.items():
                if start <= ip < end:
                    i = bisect.bisect_right(addrs, ip) - 1
                    if i >= 0 and addrs[i] != ip:
                        counts[i] += n
        # (Where an instruction is from, without the function when it's this one: not inlined.)
        own = info["name"] + " "
        return {"sym": sym, "lines": [[f"{a:x}", t, c, where[len(own):] if where.startswith(own) else where]
                                      for (a, t, where), c in zip(lines, counts)]}


def serve(prof, port):
    Handler.prof = prof
    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


# ---------------------------------------------------------------- main

def save(prof, out_dir):
    os.makedirs(out_dir, exist_ok=True)
    name = time.strftime("kprof-%Y%m%d-%H%M%S.json.gz", time.localtime(prof.started_wall))
    path = os.path.join(out_dir, name)
    with gzip.open(path, "wt") as f:
        json.dump(prof.to_json(), f, separators=(",", ":"))
    return path


def open_browser(url):
    try:
        subprocess.Popen(["xdg-open", url], stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL, start_new_session=True)
    except OSError:
        pass


def main():
    global log_file
    ap = argparse.ArgumentParser()
    ap.add_argument("--elf")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--period", type=int, default=1_000_000,
                    help="guest cycles between samples (1e6 = ~4.4 kHz per busy vCPU)")
    ap.add_argument("--out", default=".", help="directory for saved profiles")
    ap.add_argument("--log", help="log file (default OUT/kprof.log)")
    ap.add_argument("--browser", type=int, default=1)
    ap.add_argument("--lock", help="hold an exclusive flock on this file while QEMU runs")
    ap.add_argument("--load", help="view a saved profile instead of running QEMU")
    ap.add_argument("qemu", nargs=argparse.REMAINDER)
    args = ap.parse_args()
    qemu_cmd = args.qemu[1:] if args.qemu[:1] == ["--"] else args.qemu

    os.makedirs(args.out, exist_ok=True)
    log_file = open(args.log or os.path.join(args.out, "kprof.log"), "a")
    url = f"http://127.0.0.1:{args.port}/"

    if args.load:
        with gzip.open(args.load, "rt") as f:
            data = json.load(f)
        prof = Profile.from_json(data, Symbols(None))
        prof.syms.elf = args.elf or data.get("elf")
        serve(prof, args.port)
        say(f"viewing {args.load} at {url} (Ctrl-C to quit)")
        if args.browser:
            open_browser(url)
        try:
            while True:
                time.sleep(3600)
        except KeyboardInterrupt:
            return 0

    if not qemu_cmd:
        ap.error("give the QEMU command after --")
    try:
        with open("/proc/sys/kernel/perf_event_paranoid") as f:
            paranoid = int(f.read())
    except (OSError, ValueError):
        paranoid = 0
    if paranoid > 0:
        say(f"kernel.perf_event_paranoid is {paranoid}; guest sampling needs <= 0:")
        say("  sudo sysctl kernel.perf_event_paranoid=-1")
        return 1

    lock_fd = None
    if args.lock:
        import fcntl
        lock_fd = open(args.lock, "a")
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            say(f"{args.lock} is locked: another VM is using the disk")
            return 1

    syms = Symbols(args.elf)
    prof = Profile(syms)
    prof.period = args.period
    prof.qemu_cmd = qemu_cmd
    try:
        serve(prof, args.port)
    except OSError as e:
        say(f"cannot listen on port {args.port}: {e}; set PROFILE_PORT")
        return 1

    # Ctrl-C in the terminal reaches QEMU (stdio serial) and us; QEMU quits
    # on it, and we finish once QEMU has gone.
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    qemu = subprocess.Popen(qemu_cmd)
    log("qemu pid", qemu.pid, " ".join(qemu_cmd))

    deadline = time.time() + 30
    while time.time() < deadline and qemu.poll() is None:
        if vcpu_threads(qemu.pid):
            break
        time.sleep(0.05)
    time.sleep(0.2)     # let the remaining vCPU threads appear
    vcpus = vcpu_threads(qemu.pid)
    if not vcpus:
        say("QEMU started no KVM vCPU threads; profiling needs -accel kvm")
        return qemu.wait()
    prof.ensure_lanes([f"vCPU {i}" for i in sorted(vcpus)])

    sampler = Sampler(prof, qemu.pid, args.period)
    sampler.scan()
    if not sampler.rings:
        say("could not open perf events on the QEMU threads; see", log_file.name)
    stop = threading.Event()

    def sample_loop():
        try:
            sampler.run(stop)
        except Exception as e:
            log("sampler failed:", repr(e))
            prof.status = f"sampler failed: {e}"

    st = threading.Thread(target=sample_loop, daemon=True)
    st.start()
    threading.Thread(target=freq_sampler, args=(prof, qemu.pid, stop),
                     daemon=True).start()
    prof.status = "live"
    say(f"profiler live at {url}  ({len(vcpus)} vCPUs, period {args.period} cycles)")
    if args.browser:
        open_browser(url)

    rc = qemu.wait()
    if lock_fd:
        lock_fd.close()     # the disk is free again; keep serving the profile
    stop.set()
    st.join(10)
    prof.status = "finished"
    path = save(prof, args.out)
    say(f"VM exited ({rc}); {prof.samples} samples saved to {path}")
    say(f"web app still at {url} - press Ctrl-C to quit")
    signal.signal(signal.SIGINT, signal.default_int_handler)
    try:
        while True:
            time.sleep(3600)
    except KeyboardInterrupt:
        pass
    return rc


if __name__ == "__main__":
    sys.exit(main())
