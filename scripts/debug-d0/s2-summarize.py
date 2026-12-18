#!/usr/bin/env python3
"""Read-only S2 summary: OpenOCD output -> states/PC and addr2line mapping."""
import json
import re
import subprocess
import sys
from pathlib import Path

root = Path(sys.argv[1] if len(sys.argv) > 1 else '.')
run = root / 'deliverables/evidence/debug-d0/s3/s2/openocd-run.txt'
err = root / 'deliverables/evidence/debug-d0/s3/s2/openocd-run.err.txt'
# New runner writes OpenOCD's stderr log; stdout may be empty.
if (not run.exists()) or (not run.read_text(encoding='utf-8-sig', errors='replace').strip()):
    if err.exists():
        run = err
elf = root / 'deliverables/evidence/debug-d0/s3/s2/owner-receiver.elf'
a2l = Path('/mnt/c/Users/Administrator/.rustup/toolchains/esp/xtensa-esp-elf/bin/xtensa-esp32s3-elf-addr2line.exe')

text = run.read_text(encoding='utf-8-sig', errors='replace') if run.exists() else ''
lines = text.splitlines()
states = {}
pcs = {}
errors = []
for line in lines:
    m = re.match(r'.*cpu([01]) state=(\S+)', line)
    if m:
        states.setdefault('cpu' + m.group(1), []).append(m.group(2))
    m = re.search(r'cpu([01]) .*pc .*?(0x[0-9a-fA-F]+)', line)
    if m:
        pcs.setdefault('cpu' + m.group(1), []).append(m.group(2))
    if re.search(r'(error|failed|Error|Failed|WARN|LIBUSB)', line):
        errors.append(line)

mappings = {}
for cpu, values in pcs.items():
    mappings[cpu] = []
    for pc in values:
        entry = {'pc': pc}
        if a2l.exists() and elf.exists():
            try:
                p = subprocess.run([str(a2l), '-e', str(elf), '-f', '-C', pc], capture_output=True, text=True, timeout=10)
                entry['addr2line'] = [x for x in p.stdout.splitlines() if x.strip()]
            except Exception as exc:
                entry['addr2line_error'] = str(exc)
        mappings[cpu].append(entry)

print(json.dumps({
    'run_exists': run.exists(),
    'states': states,
    'pc': pcs,
    'errors_or_warnings': errors[:30],
    'mappings': mappings,
    'tail': lines[-30:],
}, ensure_ascii=False, indent=2))
