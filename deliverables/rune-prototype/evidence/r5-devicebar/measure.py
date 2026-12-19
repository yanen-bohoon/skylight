#!/usr/bin/env python3
"""R5 设备摘要栏移除：从 Rune --tree JSON 提取内容区/日志区位置与挂载行数。

用法：python3 -I measure.py <before.json> <after.json>
只读输入文件；输出直接写 stdout（由调用方重定向为 measurements.txt）。
"""
import json
import re
import sys

CONTENT = "rune-frame/window/body/sh-content"


def load(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def by_path(tree):
    return {el["path"]: el for el in tree["elements"]}


def content_children(elements):
    """sh-content 的直接子元素（保持树顺序）。"""
    out = []
    prefix = CONTENT + "/"
    for el in elements:
        path = el["path"]
        if path.startswith(prefix) and "/" not in path[len(prefix):]:
            out.append(el)
    return out


def rect(el):
    if el is None:
        return "MISSING"
    x, y, w, h = el["rect"]
    return f"x={x:g} y={y:g} w={w:g} h={h:g}"


def mounted_rows(elements):
    rows = [el for el in elements if re.fullmatch(r"log-\d+", el.get("key") or "")]
    seqs = sorted(int(el["key"].split("-")[1]) for el in rows)
    return rows, seqs


def report(name, tree):
    elements = tree["elements"]
    paths = by_path(tree)
    print(f"== {name} (viewport={tree.get('viewport')} scale={tree.get('scale')})")
    children = content_children(elements)
    print(f"content_children n={len(children)}")
    for el in children:
        key = el.get("key") or el["path"].rsplit("/", 1)[-1]
        print(f"  child key={key} rect[{rect(el)}]")
    for key in ("device-card", "host-stream-banner", "tabs", "tab-active", "pane-actions",
                "log-area", "log-stack", "log", "send-bar", "empty-state", "device-drawer",
                "device-COM20", "device-COM19", "device-manage", "session-row"):
        hits = [el for el in elements if (el.get("key") or "") == key]
        if hits:
            for el in hits:
                print(f"  key={key} rect[{rect(el)}] path={el['path']}")
        else:
            print(f"  key={key} MISSING")
    for needle in ("设备状态", "未发现设备"):
        hits = [el for el in elements if needle in (el.get("text") or "")]
        print(f"  text[{needle}] count={len(hits)}")
    rows, seqs = mounted_rows(elements)
    if rows:
        print(f"  mounted_log_rows={len(rows)} seq={seqs[0]}..{seqs[-1]}")
        print(f"  first_row_rect[{rect(rows[0])}] last_row_rect[{rect(rows[-1])}]")
    else:
        print("  mounted_log_rows=0")
    print()


def main():
    if len(sys.argv) != 3:
        print(__doc__, file=sys.stderr)
        return 2
    before = load(sys.argv[1])
    after = load(sys.argv[2])
    report("BEFORE", before)
    report("AFTER", after)

    pb = by_path(before)
    pa = by_path(after)
    print("== DELTA (after - before)")
    for key in ("device-card", "tabs", "pane-actions", "log-area", "log", "send-bar"):
        eb = next((el for el in before["elements"] if (el.get("key") or "") == key), None)
        ea = next((el for el in after["elements"] if (el.get("key") or "") == key), None)
        if eb and ea:
            x0, y0, w0, h0 = eb["rect"]
            x1, y1, w1, h1 = ea["rect"]
            print(f"  {key}: dx={x1-x0:g} dy={y1-y0:g} dw={w1-w0:g} dh={h1-h0:g}")
        elif eb or ea:
            print(f"  {key}: before={'present' if eb else 'absent'} after={'present' if ea else 'absent'}")
    rb, sb = mounted_rows(before["elements"])
    ra, sa = mounted_rows(after["elements"])
    print(f"  mounted_log_rows: before={len(rb)} after={len(ra)} delta={len(ra)-len(rb)}")
    print(f"  device_card_mentions: before={sum(1 for el in before['elements'] if 'device-card' in el['path'])}"
          f" after={sum(1 for el in after['elements'] if 'device-card' in el['path'])}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
