#!/usr/bin/env python3
"""把参考图与候选图并排拼成一张对照图（左参考、右候选），供人工复核。

用法：python3 img-side-by-side.py 参考.png 候选.png 输出.png [--gap 4]
两图尺寸必须一致；中间画一条深灰分隔线。
"""
import argparse
import sys

from PIL import Image


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("reference")
    ap.add_argument("candidate")
    ap.add_argument("out")
    ap.add_argument("--gap", type=int, default=4)
    args = ap.parse_args()
    try:
        a = Image.open(args.reference).convert("RGB")
        b = Image.open(args.candidate).convert("RGB")
    except OSError as e:
        print(f"READ_ERROR {e}")
        return 2
    if a.size != b.size:
        print(f"SIZE_MISMATCH reference={a.size} candidate={b.size}")
        return 2
    gap = max(1, args.gap)
    canvas = Image.new("RGB", (a.width * 2 + gap, a.height), (24, 24, 26))
    canvas.paste(a, (0, 0))
    canvas.paste(b, (a.width + gap, 0))
    canvas.save(args.out)
    print(f"SIDE_BY_SIDE {args.out} {canvas.width}x{canvas.height}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
