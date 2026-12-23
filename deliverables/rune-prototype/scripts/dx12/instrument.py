"""Apply only to a disposable archive of the pinned Rune revision."""
import sys
from pathlib import Path

root = Path(sys.argv[1]) / "crates/rune-gpu/src/dx12"


def edit(file, old, new):
    path = root / file
    text = path.read_text(encoding="utf8")
    assert text.count(old) == 1, old
    path.write_text(text.replace(old, new), encoding="utf8")


heap = "descriptor_heap.rs"
edit(heap, "general: GeneralHeap::new(device, GENERAL_HEAP_CAPACITY)?",
     """general: GeneralHeap::new(device, std::env::var("TEST_CAP").unwrap().parse().unwrap())?""")
edit(heap, "self.allocated += count;", """self.allocated += count;
                eprintln!("ALLOC {} {} {}", count, self.allocated, out.end);""")
edit(heap, "self.allocated = self.allocated.saturating_sub(len);",
     """self.allocated = self.allocated.saturating_sub(len);
        eprintln!("FREE {} {}", len, self.allocated);""")
edit("device/mod.rs", "let heaps = Arc::new(DescriptorHeaps::new(&raw)?);",
     """let heaps = Arc::new(DescriptorHeaps::new(&raw)?);
        eprintln!("GPU {} {}", heaps.general.capacity, self.info.name);
        if std::env::var_os("TEST_FULL").is_some() {
            let h = heaps.general.allocate(heaps.general.capacity)?;
            assert!(matches!(heaps.general.allocate(1), Err(Dx12Error::OutOfMemory(_))));
            // No submitted commands reference this synthetic range.
            unsafe { heaps.general.free(h) };
            eprintln!("FULL_OK");
        }
        *super::descriptor_heap::TRACE.lock().unwrap() = Some(Arc::downgrade(&heaps));""")
with (root / heap).open("a", encoding="utf8") as f:
    f.write("""
pub(super) static TRACE: Mutex<Option<std::sync::Weak<DescriptorHeaps>>> = Mutex::new(None);
""")
edit("swapchain.rs", '        sc.permit.on_present_called();',
     """        sc.permit.on_present_called();
        let dims = (sc.width, sc.height);""")
edit("swapchain.rs", 'return Err(SurfaceError::Other(format!("Present1 failed: {hr:?}")));\n        }',
     """return Err(SurfaceError::Other(format!("Present1 failed: {hr:?}")));
        }
        if let Some(h) = super::descriptor_heap::TRACE.lock().unwrap().as_ref().and_then(|w| w.upgrade()) {
            let s = h.stats();
            eprintln!("PRESENT {} {} {} {} {} {} {} {}", dims.0, dims.1, s.general_allocated, s.sampler_unique, s.rtv_heaps, s.dsv_heaps, s.cbv_cpu_heaps, s.sampler_index_buffers);
        }""")
