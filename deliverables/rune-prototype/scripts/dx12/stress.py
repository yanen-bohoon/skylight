"""Exercise the exact Rune allocator, without requiring a D3D device."""
import subprocess
import sys
import tempfile
from pathlib import Path

src = (Path(sys.argv[1]) / "crates/rune-gpu/src/dx12/descriptor_heap.rs").read_text(encoding="utf8")
allocator = src[src.index("struct RangeFreeList"):src.index("/// Shader-visible `CBV_SRV_UAV` heap")]
with tempfile.TemporaryDirectory() as tmp:
    path = Path(tmp) / "stress.rs"
    path.write_text("use std::ops::Range;\n" + allocator + """
fn main() {
    for cap in [65536, 131072, 1000000] {
        let mut heap = RangeFreeList::new(cap);
        let n = cap / 4;
        for _ in 0..100_000 {
            let a = heap.allocate(n).unwrap();
            let b = heap.allocate(n).unwrap();
            let c = heap.allocate(n).unwrap();
            let d = heap.allocate(n).unwrap();
            assert_eq!(d.end, cap);
            assert!(heap.allocate(1).is_none());
            heap.free(a);
            heap.free(c);
            assert!(heap.allocate(n+1).is_none());
            heap.free(b);
            heap.free(d);
            assert_eq!(heap.allocated, 0);
            let all = heap.allocate(cap).unwrap();
            assert_eq!(all, 0..cap);
            heap.free(all);
        }
        println!("ok {cap}");
    }
}
""", encoding="utf8")
    subprocess.run(["rustc", "-O", "-C", "linker=rust-lld", path], cwd=tmp, check=True)
    subprocess.run([path.with_suffix(".exe")], check=True)
