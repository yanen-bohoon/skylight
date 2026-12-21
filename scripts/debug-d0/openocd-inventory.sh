#!/usr/bin/env bash
# D0 只读 OpenOCD 候选清单：哈希、版本、U5 脚本的 include 链与事件钩子。
#
# 用法：
#   scripts/debug-d0/openocd-inventory.sh <openocd-root> [--version]
#
# <openocd-root> 是包含 bin/openocd.exe 与 share/openocd/scripts 的目录。
# --version 只执行 `openocd --version`（不连接探针、不枚举 USB、不写设备）；
# 不带该参数时连 --version 都不执行。
#
# 本脚本不写任何文件、不安装、不修改 PATH/注册表/驱动；只读文件并打印。
set -euo pipefail

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  echo "usage: $0 <openocd-root> [--version]" >&2
  exit 2
fi

ROOT=${1%/}
RUN_VERSION=${2:-}
EXE="$ROOT/bin/openocd.exe"
SCRIPTS="$ROOT/share/openocd/scripts"

if [ ! -d "$ROOT" ]; then
  echo "not found: $ROOT" >&2
  exit 1
fi

echo "== root"
echo "$ROOT"
echo "== executable"
if [ -f "$EXE" ]; then
  stat -c '%n %s bytes' "$EXE"
  file "$EXE"
  sha256sum "$EXE"
else
  echo "missing: $EXE"
fi

echo "== versions"
if [ "$RUN_VERSION" = "--version" ]; then
  # 只读版本查询；OpenOCD 的 --version 在连接任何探针之前退出。
  timeout 30 "$EXE" --version 2>&1 || true
else
  echo "skipped (pass --version to run openocd --version)"
fi

echo "== U5 / STM32 family scripts"
if [ -d "$SCRIPTS" ]; then
  find "$SCRIPTS" -type f \( -iname '*stm32u5*' -o -iname '*stm32x5*' -o -iname '*nucleo*u5*' \) -print0 2>/dev/null \
    | sort -z | while IFS= read -r -d '' f; do
        stat -c '%s %n' "$f"
        sha256sum "$f"
      done

  echo "== include graph (U5 target + common)"
  for f in "$SCRIPTS/target/stm32u5x.cfg" "$SCRIPTS/target/stm32x5x_common.cfg"; do
    [ -f "$f" ] || continue
    echo "-- $f"
    grep -nE '^\s*source \[find' "$f" || true
  done

  echo "== event hooks / writes in U5 target + common"
  for f in "$SCRIPTS/target/stm32u5x.cfg" "$SCRIPTS/target/stm32x5x_common.cfg"; do
    [ -f "$f" ] || continue
    echo "-- $f"
    grep -nE 'configure -event|mmw|mww|mrw|reset_config|adapter speed|flash bank|bindto|telnet_port|gdb_port|tcl_port' "$f" || true
  done

  echo "== interface files"
  for f in "$SCRIPTS/interface/stlink.cfg" "$SCRIPTS/interface/stlink-dap.cfg"; do
    [ -f "$f" ] || continue
    stat -c '%s %n' "$f"
    sha256sum "$f"
    grep -nE 'adapter driver|vid_pid|transport select' "$f" || true
  done

  echo "== layout check"
  for f in "$SCRIPTS/target/cortex_m.cfg" "$SCRIPTS/target/st/stm32u5x.cfg" "$SCRIPTS/target/stm32x5x-common.cfg"; do
    if [ -e "$f" ]; then echo "present: $f"; else echo "missing: $f"; fi
  done

  echo "== U5A5 / board mentions"
  grep -rniE 'u5a5|stm32u5a5|nucleo[-_]u5a5' "$SCRIPTS" 2>/dev/null | head -20 || true
else
  echo "missing scripts dir: $SCRIPTS" >&2
fi

echo "== host-side installer/service/registry/auto-update artifacts"
find "$ROOT" -type f \( -iname '*.inf' -o -iname '*.sys' -o -iname '*.reg' -o -iname '*.ps1' \
  -o -iname '*.bat' -o -iname '*.cmd' -o -iname '*install*' -o -iname '*setup*' -o -iname '*update*' \) 2>/dev/null | head -50 || true
echo "== executable imports"
strings -a "$EXE" 2>/dev/null | grep -aiE '^[A-Za-z0-9_.-]+\.dll$' | sort -u || true
