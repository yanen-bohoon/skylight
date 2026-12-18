#!/usr/bin/env python3
"""原型 1:1 验收用的截图差异工具（参考图 vs Rune --snap 输出）。

只依赖 Pillow。逐像素比较 RGB；默认把每通道差 <= 8 视为抗锯齿/字体微差（可用 --threshold 调）。
输出：差异像素数 / 占比 / 最大通道差 / 均差，并写一张差异热图（不同像素标红、相同像素压暗）。

用法：
  python3 img-diff.py 参考.png 候选.png [--out diff.png] [--threshold 8] [--max-ratio 0.001]
退出码：0 = 差异占比 <= --max-ratio；1 = 超限；2 = 尺寸不一致或读图失败。
"""
import argparse
import sys

from PIL import Image, ImageChops


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("reference")
    ap.add_argument("candidate")
    ap.add_argument("--out", default="diff.png")
    ap.add_argument("--threshold", type=int, default=8, help="单通道差 <= 此值算相同")
    ap.add_argument("--max-ratio", type=float, default=0.001, help="允许的差异像素占比")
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

    diff = ImageChops.difference(a, b)
    gray = diff.convert("L")
    # 每个像素取 RGB 最大通道差，避免单通道小差被均值淹没。
    r, g, bl = diff.split()
    maxc = ImageChops.lighter(ImageChops.lighter(r, g), bl)
    pixels = maxc.tobytes()  # L 模式：一字节一像素
    total = len(pixels)
    changed = sum(1 for v in pixels if v > args.threshold)
    ratio = changed / total if total else 0.0
    max_delta = max(pixels) if pixels else 0
    mean = sum(pixels) / total if total else 0.0

    # 热图：相同的压到 20% 亮度，不同的像素用灰度标出（红通道拉满便于人眼定位）。
    heat = Image.new("RGB", a.size)
    heat.putdata([
        (v > args.threshold and 255 or 0, v > args.threshold and 0 or 0, 0)
        for v in pixels
    ])
    heat.save(args.out)

    print(
        f"SIZE {a.size[0]}x{a.size[1]} TOTAL {total} CHANGED {changed} "
        f"RATIO {ratio:.6f} MAX_DELTA {max_delta} MEAN_DELTA {mean:.3f} "
        f"THRESHOLD {args.threshold} HEATMAP {args.out}"
    )
    return 0 if ratio <= args.max_ratio else 1


if __name__ == "__main__":
    sys.exit(main())
