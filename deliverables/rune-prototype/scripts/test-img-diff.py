#!/usr/bin/env python3
"""img-diff.py 单元测试：掩膜并集、全遮、越界、重叠文字框、文字/非文字分类、热图口径。"""
import os
import subprocess
import sys
import tempfile
import unittest

from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "img-diff.py")
sys.path.insert(0, HERE)

import importlib.util

spec = importlib.util.spec_from_file_location("img_diff", SCRIPT)
img_diff = importlib.util.module_from_spec(spec)
spec.loader.exec_module(img_diff)


class MaskUnionTest(unittest.TestCase):
    def test_overlapping_masks_count_union_once(self):
        bits, count = img_diff.build_mask((10, 10), ["0,0,5,5", "2,2,5,5"])
        self.assertEqual(count, 25 + 25 - 9)  # 3x3 重叠只算一次
        self.assertEqual(sum(bits), count)

    def test_duplicate_mask_counted_once(self):
        _, count = img_diff.build_mask((4, 4), ["0,0,4,4", "0,0,4,4"])
        self.assertEqual(count, 16)

    def test_out_of_bounds_is_clipped(self):
        bits, count = img_diff.build_mask((10, 10), ["-5,-5,8,8", "8,8,100,100", "20,20,5,5"])
        self.assertEqual(count, 3 * 3 + 2 * 2)  # 第一块裁到 (0..3)x(0..3)
        self.assertEqual(sum(bits), count)

    def test_zero_or_negative_area_ignored(self):
        _, count = img_diff.build_mask((10, 10), ["0,0,0,5", "0,0,5,-3", "20,0,5,5"])
        self.assertEqual(count, 0)

    def test_bad_mask_raises(self):
        with self.assertRaises(ValueError):
            img_diff.build_mask((10, 10), ["1,2,3"])


class MetricsTest(unittest.TestCase):
    def _pair(self, width=10, height=10):
        ref = Image.new("RGB", (width, height), (0, 0, 0))
        cand = ref.copy()
        return ref, cand

    def test_mask_overlap_does_not_shrink_denominator_twice(self):
        ref, cand = self._pair()
        cand.putpixel((0, 0), (255, 255, 255))
        result = img_diff.compute_metrics(ref, cand, 8, ["0,0,5,5", "0,0,5,5"], [])
        self.assertEqual(result["masked"], 25)
        self.assertEqual(result["total"], 75)
        self.assertEqual(result["changed"], 0)

    def test_full_mask_yields_zero_total_and_zero_ratio(self):
        ref, cand = self._pair()
        cand.putpixel((1, 1), (255, 255, 255))
        result = img_diff.compute_metrics(ref, cand, 8, ["-10,-10,100,100"], [])
        self.assertEqual(result["masked"], 100)
        self.assertEqual(result["total"], 0)
        self.assertEqual(result["changed"], 0)
        self.assertEqual(result["ratio"], 0.0)
        self.assertEqual(result["text_ratio"], 0.0)
        self.assertEqual(result["nontext_ratio"], 0.0)

    def test_text_and_nontext_are_partitioned(self):
        ref, cand = self._pair()
        # 文字框 (0,0)-(3,3)：改了 2 个文字像素；文字框外改了 1 个非文字像素。
        cand.putpixel((0, 0), (255, 255, 255))
        cand.putpixel((1, 1), (255, 255, 255))
        cand.putpixel((9, 9), (255, 255, 255))
        text_boxes = img_diff.clip_boxes([(0, 0, 3, 3)], 10, 10, 0)
        result = img_diff.compute_metrics(ref, cand, 8, [], text_boxes)
        self.assertEqual(result["text_total"], 9)
        self.assertEqual(result["text_changed"], 2)
        self.assertEqual(result["nontext_total"], 91)
        self.assertEqual(result["nontext_changed"], 1)
        self.assertAlmostEqual(result["ratio"], 3 / 100)
        self.assertEqual(result["text_max_delta"], 255)
        self.assertEqual(result["nontext_max_delta"], 255)

    def test_mask_takes_precedence_over_text_box(self):
        ref, cand = self._pair()
        cand.putpixel((0, 0), (255, 255, 255))
        text_boxes = img_diff.clip_boxes([(0, 0, 5, 5)], 10, 10, 0)
        result = img_diff.compute_metrics(ref, cand, 8, ["0,0,5,5"], text_boxes)
        self.assertEqual(result["masked"], 25)
        self.assertEqual(result["text_total"], 0)
        self.assertEqual(result["changed"], 0)

    def test_size_mismatch(self):
        a = Image.new("RGB", (4, 4))
        b = Image.new("RGB", (5, 4))
        result = img_diff.compute_metrics(a, b, 8, [], [])
        self.assertTrue(result["size_mismatch"])

    def test_text_boxes_from_tree_uses_text_size_and_pad(self):
        tree = {"elements": [
            {"rect": [10, 20, 500, 20], "text": "设备状态", "textSize": [52, 20]},
            {"rect": [0, 0, 5, 5], "text": "", "textSize": [5, 5]},
            {"rect": [0, 0, 5, 5], "textSize": [5, 5]},
        ]}
        boxes = img_diff.text_boxes_from_tree(tree, 100, 100, pad=1)
        self.assertEqual(boxes, [(9, 19, 63, 41)])

    def test_heatmap_darkens_same_pixels_and_reds_changed(self):
        ref = Image.new("RGB", (3, 1), (100, 200, 50))
        cand = Image.new("RGB", (3, 1), (100, 200, 50))
        cand.putpixel((1, 0), (255, 255, 255))
        with tempfile.TemporaryDirectory() as tmp:
            out = os.path.join(tmp, "heat.png")
            deltas = bytes([0, 255, 0])
            img_diff.write_heatmap(ref, out, deltas, 8)
            heat = Image.open(out).convert("RGB")
            self.assertEqual(heat.getpixel((0, 0)), (20, 40, 10))
            self.assertEqual(heat.getpixel((1, 0)), (255, 0, 0))
            self.assertEqual(heat.getpixel((2, 0)), (20, 40, 10))


class CliTest(unittest.TestCase):
    def test_cli_exit_codes_and_tree_classification(self):
        with tempfile.TemporaryDirectory() as tmp:
            ref_path = os.path.join(tmp, "ref.png")
            cand_path = os.path.join(tmp, "cand.png")
            tree_path = os.path.join(tmp, "tree.json")
            out_path = os.path.join(tmp, "diff.png")
            mask_path = os.path.join(tmp, "textmask.png")
            ref = Image.new("RGB", (20, 10), (0, 0, 0))
            cand = Image.new("RGB", (20, 10), (0, 0, 0))
            cand.putpixel((1, 1), (255, 255, 255))   # 文字框内
            cand.putpixel((15, 5), (255, 255, 255))  # 非文字
            ref.save(ref_path)
            cand.save(cand_path)
            tree_path_obj = {"elements": [
                {"rect": [0, 0, 4, 4], "text": "ab", "textSize": [4, 4]},
            ]}
            import json
            with open(tree_path, "w", encoding="utf-8") as fh:
                json.dump(tree_path_obj, fh)
            proc = subprocess.run(
                [sys.executable, SCRIPT, ref_path, cand_path, "--threshold", "8",
                 "--max-ratio", "0.02", "--mask", "1142,0,138,40", "--tree", tree_path,
                 "--text-pad", "0", "--out", out_path, "--text-mask-out", mask_path],
                capture_output=True, text=True)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertIn("TOTAL 200 CHANGED 2", proc.stdout)
            self.assertIn("TEXT_TOTAL 16 TEXT_CHANGED 1", proc.stdout)
            self.assertIn("NONTEXT_TOTAL 184 NONTEXT_CHANGED 1", proc.stdout)
            self.assertTrue(os.path.exists(out_path))
            self.assertEqual(Image.open(mask_path).getpixel((0, 0)), 255)
            self.assertEqual(Image.open(mask_path).getpixel((19, 9)), 0)
            # --max-nontext-ratio 超限退出 1
            proc2 = subprocess.run(
                [sys.executable, SCRIPT, ref_path, cand_path, "--threshold", "8",
                 "--max-ratio", "1.0", "--max-nontext-ratio", "0.001", "--tree", tree_path,
                 "--text-pad", "0", "--out", out_path],
                capture_output=True, text=True)
            self.assertEqual(proc2.returncode, 1)
            # 尺寸不一致退出 2
            Image.new("RGB", (21, 10)).save(cand_path)
            proc3 = subprocess.run(
                [sys.executable, SCRIPT, ref_path, cand_path, "--out", out_path],
                capture_output=True, text=True)
            self.assertEqual(proc3.returncode, 2)
            self.assertIn("SIZE_MISMATCH", proc3.stdout)


if __name__ == "__main__":
    unittest.main()
