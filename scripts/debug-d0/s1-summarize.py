#!/usr/bin/env python3
"""Read-only S1 observation summary: serial log + PnP NDJSON."""
import json
import re
import sys
from datetime import datetime
from pathlib import Path

root = Path(sys.argv[1] if len(sys.argv) > 1 else '.')
serial = root / 'deliverables/evidence/debug-d0/s3/s1/serial-11min.txt'
pnp = root / 'deliverables/evidence/debug-d0/s3/s1/pnp-11min.ndjson'

def ts(value):
    # PowerShell emits 7 fractional digits; fromisoformat accepts at most 6.
    value = re.sub(r'(\.\d{6})\d+', r'\1', value)
    return datetime.fromisoformat(value.replace('Z', '+00:00'))

text = serial.read_text(encoding='utf-8', errors='replace') if serial.exists() else ''
open_times = re.findall(r'^# OPEN at=(\S+)', text, re.M)
disc = re.findall(r'^# (?:DISCONNECT|OPEN_FAILED) at=(\S+)', text, re.M)
end = re.findall(r'^# END at=(\S+)', text, re.M)
rx = re.findall(r'^RX ready .*$', text, re.M)
reset_lines = [line for line in text.splitlines() if ('rst:' in line or 'ESP-ROM:' in line or 'boot: Loaded app' in line)]
teva = re.findall(r'^(TEVA1|TEV_JSON).*$', text, re.M)
rx_times = []
for m in re.finditer(r'^# CHUNK at=(\S+)[^\n]*\n(.*?)(?=^# |\Z)', text, re.M | re.S):
    if 'RX ready' in m.group(2):
        rx_times.append(ts(m.group(1)))
gaps = []
for a, b in zip(rx_times, rx_times[1:]):
    gaps.append((b - a).total_seconds())
pnp_rows = []
if pnp.exists():
    for line in pnp.read_text(encoding='utf-8-sig', errors='replace').splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            pnp_rows.append(json.loads(line))
        except Exception:
            pass
ports = sorted({tuple(r.get('ports', [])) for r in pnp_rows})
ids = sorted({d.get('id') for r in pnp_rows for d in r.get('devs', [])})
print(json.dumps({
    'serial': {
        'open_count': len(open_times),
        'open_times': open_times,
        'disconnect_or_open_failed_count': len(disc),
        'disconnect_or_open_failed_times': disc,
        'end_times': end,
        'rx_ready_count': len(rx),
        'rx_ready_first': rx_times[0].isoformat() if rx_times else None,
        'rx_ready_last': rx_times[-1].isoformat() if rx_times else None,
        'rx_ready_span_sec': round((rx_times[-1] - rx_times[0]).total_seconds(), 3) if len(rx_times) >= 2 else None,
        'max_rx_gap_sec': round(max(gaps), 3) if gaps else None,
        'gaps_over_7s': [round(g, 3) for g in gaps if g > 7],
        'reset_or_boot_lines': reset_lines,
        'teva_or_tev_json_lines': len(teva),
        'frames_nonzero_lines': [line for line in rx if (m := re.search(r'frames=(\d+)', line)) and int(m.group(1)) != 0],
        'frames_partial_lines': [line for line in rx if not re.search(r'frames=\d+', line)],
    },
    'pnp': {
        'rows': len(pnp_rows),
        'ports_sets': [list(p) for p in ports],
        'device_ids': ids,
        'first': pnp_rows[0]['at'] if pnp_rows else None,
        'last': pnp_rows[-1]['at'] if pnp_rows else None,
    },
}, ensure_ascii=False, indent=2))
