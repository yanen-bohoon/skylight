#!/usr/bin/env python3
"""原型 1:1 验收用的截图差异工具（参考图 vs Rune --snap 输出）。

只依赖 Pillow。逐像素比较 RGB；默认把每通道差 <= 8 视为抗锯齿/字体微差（可用 --threshold 调）。

输出：
  - 总体/掩膜后/文字区/非文字区的差异像素数、分母、占比、最大通道差与均差；
  - 一张差异热图：不同像素标纯红 (255,0,0)，相同像素压暗到原图 20% 亮度。
  - 可选文字区掩膜图（--text-mask-out），便于人工复验分类边界。

文字区/非文字区的划分（可复验）：
  * `--tree TREE.json`：Rune `--tree` 输出；每个带非空 `text` 的元素取
    `(rect.x, rect.y, textSize.w, textSize.h)` 作为字形布局框（缺 textSize 时退回 rect 宽高），
    按 `--text-pad`（默认 1px）外扩；多行/wrap 的元素使用 textSize 的总宽高。
  * `--text-box X,Y,W,H`：直接给出文字框（可与 --tree 叠加）。
  文字框之间取并集，不在框内的像素一律算「非文字区」（背景、边框、圆角、图标、阴影、
  滚动条等）——图标是矢量绘制，明确属于非文字区，用来捕获图标形状/颜色差异。
  文字框可能盖在掩膜区域上：`--mask` 优先，先从所有分类中剔除，再从文字框扣掉被掩膜部分。

掩膜（`--mask X,Y,W,H`，可重复）按位图并集计数：重叠块不会重复扣分母，越界坐标裁剪到画布，
完全越界/零面积的块忽略。掩膜像素既不进分子也不进分母。

退出码：0 = 差异占比 <= --max-ratio（若给了 --max-nontext-ratio，且非文字占比 <= 该值）；
1 = 超限；2 = 尺寸不一致、读图失败或参数错误。

用法：
  python3 img-diff.py 参考.png 候选.png [--out diff.png] [--threshold 8] [--max-ratio 0.001]
                        [--mask X,Y,W,H ...] [--tree tree.json] [--text-box X,Y,W,H ...]
                        [--text-pad 1] [--max-nontext-ratio 0.001] [--text-mask-out mask.png]
"""
import argparse
import json
import sys

from PIL import Image, ImageChops


def build_mask(size, specs):
    """把掩膜块并成一张位图，返回 (bytes, 像素数)。重叠不重复计数，越界裁剪。"""
    width, height = size
    bits = bytearray(width * height)
    for spec in specs:
        if isinstance(spec, str):
            try:
                x, y, w, h = (int(part) for part in spec.split(","))
            except ValueError:
                raise ValueError(f"BAD_MASK {spec}")
        else:
            try:
                x, y, w, h = (int(v) for v in spec)
            except (TypeError, ValueError):
                raise ValueError(f"BAD_MASK {spec!r}")
        x0, y0 = max(0, x), max(0, y)
        x1, y1 = min(width, x + max(0, w)), min(height, y + max(0, h))
        if x1 <= x0 or y1 <= y0:
            continue
        for yy in range(y0, y1):
            start = yy * width + x0
            bits[start:start + (x1 - x0)] = b"\x01" * (x1 - x0)
    return bytes(bits), sum(bits)


def text_boxes_from_tree(tree, width, height, pad=1):
    """从 Rune --tree JSON 提取文字布局框；返回裁剪后的 (x0,y0,x1,y1) 列表。"""
    boxes = []
    elements = tree.get("elements") if isinstance(tree, dict) else None
    if not isinstance(elements, list):
        return boxes
    for element in elements:
        if not isinstance(element, dict):
            continue
        value = element.get("text")
        if not isinstance(value, str) or value == "":
            continue
        rect = element.get("rect")
        if not isinstance(rect, (list, tuple)) or len(rect) < 4:
            continue
        size = element.get("textSize")
        if isinstance(size, (list, tuple)) and len(size) >= 2:
            tw, th = float(size[0]), float(size[1])
        else:
            tw, th = float(rect[2]), float(rect[3])
        if element.get("role") == "textbox" and tw > 0.0:
            # text_input 的 textSize 只给文字尺寸；文本画在输入框内（.dsl-input 左内边距 8，
            # 垂直居中），用元素框 + 8px 与居中 y 定位字形框。
            bx = float(rect[0]) + 8.0
            by = float(rect[1]) + max(0.0, (float(rect[3]) - th) / 2.0)
            boxes.append((bx, by, tw, th))
        else:
            boxes.append((float(rect[0]), float(rect[1]), tw, th))
    return clip_boxes(boxes, width, height, pad)


def clip_boxes(boxes, width, height, pad):
    out = []
    for x, y, w, h in boxes:
        x0, y0 = int(max(0, x - pad)), int(max(0, y - pad))
        x1 = int(min(width, x + max(0.0, w) + pad + 0.999))
        y1 = int(min(height, y + max(0.0, h) + pad + 0.999))
        if x1 > x0 and y1 > y0:
            out.append((x0, y0, x1, y1))
    return out


def boxes_to_bitmap(size, boxes):
    width, height = size
    bits = bytearray(width * height)
    for x0, y0, x1, y1 in boxes:
        for yy in range(max(0, y0), min(height, y1)):
            start = yy * width + max(0, x0)
            end = yy * width + min(width, x1)
            if end > start:
                bits[start:end] = b"\x01" * (end - start)
    return bytes(bits)


def compute_metrics(reference, candidate, threshold, mask_specs, text_boxes):
    """纯计算入口（测试可直接调用）。

    `text_boxes` 是已裁剪的像素框 `[(x0, y0, x1, y1), ...]`；可用 `clip_boxes` 从
    `(x, y, w, h)` 换算。返回 dict（含逐像素 deltas/mask_bits/text_bits 供出图与测试）。
    """
    width, height = reference.size
    if candidate.size != reference.size:
        return {"size_mismatch": True, "reference": reference.size, "candidate": candidate.size}
    mask_bits, mask_total = build_mask(reference.size, mask_specs)
    text_bits = boxes_to_bitmap(reference.size, text_boxes or [])

    diff = ImageChops.difference(reference, candidate)
    r, g, b = diff.split()
    maxc = ImageChops.lighter(ImageChops.lighter(r, g), b)
    deltas = maxc.tobytes()

    total = width * height
    nontext_total = text_total = 0
    changed = text_changed = nontext_changed = 0
    max_delta = text_max = nontext_max = 0
    sum_delta = text_sum = nontext_sum = 0
    for i, delta in enumerate(deltas):
        if delta > max_delta:
            max_delta = delta
        if mask_bits[i]:
            continue
        if text_bits[i]:
            text_total += 1
            text_sum += delta
            if delta > text_max:
                text_max = delta
            if delta > threshold:
                changed += 1
                text_changed += 1
        else:
            nontext_total += 1
            nontext_sum += delta
            if delta > nontext_max:
                nontext_max = delta
            if delta > threshold:
                changed += 1
                nontext_changed += 1
    compare_total = total - mask_total
    assert text_total + nontext_total == compare_total
    return {
        "size": reference.size,
        "total": compare_total,
        "masked": mask_total,
        "changed": changed,
        "ratio": changed / compare_total if compare_total else 0.0,
        "max_delta": max_delta,
        "mean_delta": (text_sum + nontext_sum) / compare_total if compare_total else 0.0,
        "text_total": text_total,
        "text_changed": text_changed,
        "text_ratio": text_changed / text_total if text_total else 0.0,
        "text_max_delta": text_max,
        "text_mean_delta": text_sum / text_total if text_total else 0.0,
        "nontext_total": nontext_total,
        "nontext_changed": nontext_changed,
        "nontext_ratio": nontext_changed / nontext_total if nontext_total else 0.0,
        "nontext_max_delta": nontext_max,
        "nontext_mean_delta": nontext_sum / nontext_total if nontext_total else 0.0,
        "deltas": deltas,
        "mask_bits": mask_bits,
        "text_bits": text_bits,
    }


def write_heatmap(reference, out_path, deltas, threshold):
    """相同像素压暗原图到 20%，不同像素标纯红。"""
    width, height = reference.size
    ref_bytes = reference.tobytes()
    out = bytearray(width * height * 3)
    for i, delta in enumerate(deltas):
        base = i * 3
        if delta > threshold:
            out[base] = 255
            out[base + 1] = 0
            out[base + 2] = 0
        else:
            out[base] = (ref_bytes[base] * 20) // 100
            out[base + 1] = (ref_bytes[base + 1] * 20) // 100
            out[base + 2] = (ref_bytes[base + 2] * 20) // 100
    Image.frombytes("RGB", (width, height), bytes(out)).save(out_path)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("reference")
    ap.add_argument("candidate")
    ap.add_argument("--out", default="diff.png")
    ap.add_argument("--threshold", type=int, default=8, help="单通道差 <= 此值算相同")
    ap.add_argument("--max-ratio", type=float, default=0.001, help="允许的整体差异像素占比")
    ap.add_argument("--max-nontext-ratio", type=float, default=None,
                    help="可选：非文字区差异像素占比上限（给了才参与退出码）")
    ap.add_argument("--mask", action="append", default=[], metavar="X,Y,W,H",
                    help="排除区域（可重复，按并集计数），如 1142,0,138,40")
    ap.add_argument("--tree", default=None, metavar="TREE.json",
                    help="Rune --tree 输出；用其中的文字元素界定文字区，其余为非文字区")
    ap.add_argument("--text-box", action="append", default=[], metavar="X,Y,W,H",
                    help="显式文字框（可重复，与 --tree 取并集）")
    ap.add_argument("--text-pad", type=int, default=1, help="文字布局框外扩像素（默认 1）")
    ap.add_argument("--text-mask-out", default=None, metavar="PNG",
                    help="可选：写出文字区掩膜（白=文字区，灰=掩膜区，黑=非文字区）")
    args = ap.parse_args(argv)

    try:
        reference = Image.open(args.reference).convert("RGB")
        candidate = Image.open(args.candidate).convert("RGB")
    except OSError as e:
        print(f"READ_ERROR {e}")
        return 2
    if reference.size != candidate.size:
        print(f"SIZE_MISMATCH reference={reference.size} candidate={candidate.size}")
        return 2

    width, height = reference.size
    explicit_boxes = []
    for spec in args.text_box:
        try:
            explicit_boxes.append(tuple(int(part) for part in spec.split(",")))
        except ValueError:
            print(f"BAD_TEXT_BOX {spec}")
            return 2
    if any(len(box) != 4 for box in explicit_boxes):
        print("BAD_TEXT_BOX")
        return 2
    boxes = clip_boxes([(float(b[0]), float(b[1]), float(b[2]), float(b[3])) for b in explicit_boxes],
                       width, height, args.text_pad)
    if args.tree:
        try:
            with open(args.tree, "r", encoding="utf-8") as fh:
                tree = json.load(fh)
        except (OSError, ValueError) as e:
            print(f"READ_TREE_ERROR {e}")
            return 2
        boxes.extend(text_boxes_from_tree(tree, width, height, args.text_pad))

    try:
        result = compute_metrics(reference, candidate, args.threshold, args.mask, boxes)
    except ValueError as e:
        print(str(e))
        return 2
    if result.get("size_mismatch"):
        print(f"SIZE_MISMATCH reference={result['reference']} candidate={result['candidate']}")
        return 2

    write_heatmap(reference, args.out, result["deltas"], args.threshold)
    if args.text_mask_out:
        # 白 = 文字区；中灰 = 掩膜区；黑 = 非文字区。
        mask_pixels = bytearray(width * height)
        for i in range(width * height):
            if result["mask_bits"][i]:
                mask_pixels[i] = 128
            elif result["text_bits"][i]:
                mask_pixels[i] = 255
        Image.frombytes("L", (width, height), bytes(mask_pixels)).save(args.text_mask_out)

    print(
        f"SIZE {width}x{height} TOTAL {result['total']} CHANGED {result['changed']} "
        f"RATIO {result['ratio']:.6f} MAX_DELTA {result['max_delta']} "
        f"MEAN_DELTA {result['mean_delta']:.3f} THRESHOLD {args.threshold} "
        f"MASKED {result['masked']} HEATMAP {args.out}"
    )
    print(
        f"TEXT_TOTAL {result['text_total']} TEXT_CHANGED {result['text_changed']} "
        f"TEXT_RATIO {result['text_ratio']:.6f} TEXT_MAX_DELTA {result['text_max_delta']} "
        f"TEXT_MEAN_DELTA {result['text_mean_delta']:.3f}"
    )
    print(
        f"NONTEXT_TOTAL {result['nontext_total']} NONTEXT_CHANGED {result['nontext_changed']} "
        f"NONTEXT_RATIO {result['nontext_ratio']:.6f} NONTEXT_MAX_DELTA {result['nontext_max_delta']} "
        f"NONTEXT_MEAN_DELTA {result['nontext_mean_delta']:.3f}"
    )
    failed = result["ratio"] > args.max_ratio
    if args.max_nontext_ratio is not None and result["nontext_ratio"] > args.max_nontext_ratio:
        failed = True
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
