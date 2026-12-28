//! COM for the length of one call, which the shell's dialogs and openers want on their thread.

use std::marker::PhantomData;
use std::ptr;

use windows_sys::Win32::System::Com::{
    COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE, CoInitializeEx, CoUninitialize,
};

pub(crate) struct Apartment {
    entered: bool,
    _on_this_thread: PhantomData<*const ()>,
}

impl Apartment {
    /// A thread that already has another kind of apartment keeps it.
    #[allow(unsafe_code)]
    pub(crate) fn enter() -> Self {
        let mode = (COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) as u32;
        // SAFETY: the reserved pointer is null, and each success is paired with one call in `drop`
        // on this thread, which the value can't leave.
        let entered = unsafe { CoInitializeEx(ptr::null(), mode) } >= 0;
        Self {
            entered,
            _on_this_thread: PhantomData,
        }
    }
}

impl Drop for Apartment {
    #[allow(unsafe_code)]
    fn drop(&mut self) {
        if self.entered {
            // SAFETY: this ends what `enter` began on the same thread.
            unsafe { CoUninitialize() };
        }
    }
}
