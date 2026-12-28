//! The system's memory, with a look into what a thread gives back: a secret must not stay there.

use std::{
    alloc::{GlobalAlloc, Layout, System},
    cell::Cell,
};

thread_local! {
    static SOUGHT: Cell<&'static [u8]> = const { Cell::new(&[]) };
    static FOUND: Cell<usize> = const { Cell::new(0) };
}

struct Watched;

// SAFETY: every call goes on to the system's allocator. New blocks are zeroed, so all bytes of a
// block can be read when it comes back.
unsafe impl GlobalAlloc for Watched {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        unsafe { System.alloc_zeroed(layout) }
    }
    unsafe fn dealloc(&self, block: *mut u8, layout: Layout) {
        let sought = SOUGHT.get();
        if !sought.is_empty() {
            let bytes = unsafe { std::slice::from_raw_parts(block, layout.size()) };
            if bytes.windows(sought.len()).any(|part| part == sought) {
                FOUND.set(FOUND.get() + 1);
            }
        }
        unsafe { System.dealloc(block, layout) }
    }
}

#[global_allocator]
static MEMORY: Watched = Watched;

/// How many blocks with `sought` in them this thread gives back while `work` runs.
pub async fn left_behind(sought: &'static [u8], work: impl Future<Output = ()>) -> usize {
    FOUND.set(0);
    SOUGHT.set(sought);
    work.await;
    SOUGHT.set(&[]);
    FOUND.get()
}
