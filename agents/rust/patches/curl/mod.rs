//! Added to curl by netbridge: what its patched files call.
#![allow(dead_code, missing_docs, missing_debug_implementations)]

mod agent;

use std::ffi::CStr;
use std::mem::MaybeUninit;

/// Whether netbridge is in front of libcurl itself, see src/curl.ts. It is if it
/// started this program, and the system has the libcurl. Then the calls are seen.
fn is_seen() -> bool {
    let mut from = MaybeUninit::<libc::Dl_info>::zeroed();
    unsafe {
        if libc::dladdr(curl_sys::curl_easy_perform as *const libc::c_void, from.as_mut_ptr()) == 0 {
            return false;
        }
        let file = (*from.as_ptr()).dli_fname;
        !file.is_null() && CStr::from_ptr(file).to_bytes().windows(16).any(|part| part == b"/netbridge/curl-")
    }
}

pub(crate) fn unseen() {
    if agent::is_active() && !is_seen() {
        agent::unseen("the curl crate");
    }
}
