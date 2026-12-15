//! Platform backend selection.

pub mod mock;

#[cfg(target_os = "windows")]
pub mod windows;

#[cfg(target_os = "linux")]
pub mod linux;

use std::sync::Arc;

use crate::backend::ComputerBackend;

pub fn create_default_backend() -> Arc<dyn ComputerBackend> {
    #[cfg(target_os = "windows")]
    {
        Arc::new(windows::WindowsBackend::new())
    }
    #[cfg(target_os = "linux")]
    {
        Arc::new(linux::LinuxBackend::new())
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        // On macOS the shipping companion is the native Swift app (`native/computer/macos`);
        // the Rust crate uses the deterministic mock backend on macOS so `cargo test`
        // verifies the full proto:1 server, auth, geometry, diff, lease, and CLI probe.
        Arc::new(mock::MockBackend::new())
    }
}
