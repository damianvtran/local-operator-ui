//! Exclusive input/stream lease management and human-first yield.
//!
//! WHY THIS IS SINGLE-HOLDER AND NON-AUTO-RESUMING:
//! Only one session may hold desktop input or Tier-2 streaming at a time.
//! The moment physical mouse/keyboard input is detected while a lease is
//! active, the lease is immediately revoked with `user_interrupted` and
//! capture drops to Tier 0 (AX-only). It NEVER auto-resumes.

use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

use crate::protocol::{LeaseInfo, RequestEnvelope, Target};

pub const DEFAULT_INPUT_TTL_S: u64 = 30;
pub const DEFAULT_STREAM_TTL_S: u64 = 60;
pub const MAX_LEASE_TTL_S: u64 = 300;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LeaseError {
    InvalidMode(String),
    InvalidTtl(u64),
    MissingTarget,
    MissingWindow,
    Conflict { holder_session_id: String, lease_id: String },
    NotFound,
    NotOwner,
    Expired,
    UserInterrupted,
}

impl LeaseError {
    pub fn code(&self) -> &'static str {
        match self {
            LeaseError::InvalidMode(_)
            | LeaseError::InvalidTtl(_)
            | LeaseError::MissingTarget
            | LeaseError::MissingWindow => "invalid_request",
            LeaseError::Conflict { .. } => "desktop_busy",
            LeaseError::NotFound | LeaseError::NotOwner => "lease_required",
            LeaseError::Expired => "lease_expired",
            LeaseError::UserInterrupted => "user_interrupted",
        }
    }

    pub fn message(&self) -> String {
        match self {
            LeaseError::InvalidMode(m) => {
                format!("lease mode must be \"input\", \"stream\" or \"background\", got {m:?}")
            }
            LeaseError::InvalidTtl(ttl) => {
                format!("lease ttl_s must be within 1..={MAX_LEASE_TTL_S}, got {ttl}")
            }
            LeaseError::MissingTarget => "lease acquire requires target".to_string(),
            LeaseError::MissingWindow => "background requires an explicit window_id from /apps".to_string(),
            LeaseError::Conflict {
                holder_session_id,
                lease_id,
            } => format!(
                "another session ({holder_session_id}) already holds active lease {lease_id}"
            ),
            LeaseError::NotFound => "no active lease".to_string(),
            LeaseError::NotOwner => "lease_id does not match the active lease for this session".to_string(),
            LeaseError::Expired => "lease has expired".to_string(),
            LeaseError::UserInterrupted => {
                "physical user input interrupted the active lease; control yielded to the user and will not auto-resume".to_string()
            }
        }
    }
}

pub fn now_unix_s() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

#[derive(Debug, Default)]
pub struct LeaseManager {
    active: Option<LeaseInfo>,
    // /status can prune a lease before a sleeping action wakes. Retain
    // its identity, not authority, so only that owner sees the expiry.
    expired: Option<(String, String)>,
    /// Tracks lease IDs revoked by physical user input so the next call
    /// presenting that lease_id receives the exact `user_interrupted` code
    /// rather than a generic `lease_required`.
    interrupted_leases: Vec<String>,
}

impl LeaseManager {
    pub fn new() -> Self {
        Self::default()
    }

    fn prune_expired_at(&mut self, now: f64) {
        if self.active.as_ref().is_some_and(|lease| now >= lease.expires_at) {
            let lease = self.active.take().unwrap();
            self.expired = Some((lease.session_id, lease.lease_id));
        }
    }

    pub fn active_lease(&mut self) -> Option<LeaseInfo> {
        self.active_lease_at(now_unix_s())
    }

    pub fn active_lease_at(&mut self, now: f64) -> Option<LeaseInfo> {
        self.prune_expired_at(now);
        self.active.clone()
    }

    /// Capture tier derived from active lease state:
    /// - Tier 2 while an explicit `stream` lease is active
    /// - Tier 0 otherwise (Tier 1 is transient per single-frame screenshot request)
    pub fn steady_capture_tier(&mut self) -> u8 {
        match self.active_lease() {
            Some(lease) if lease.mode == "stream" => 2,
            _ => 0,
        }
    }

    pub fn acquire(
        &mut self,
        session_id: &str,
        mode: &str,
        target: Option<Target>,
        ttl_s: Option<u64>,
    ) -> Result<LeaseInfo, LeaseError> {
        self.acquire_at(session_id, mode, target, ttl_s, now_unix_s())
    }

    /// Bind identity and presentation under the same lock as acquisition. A
    /// worker and its parent session are not interchangeable lease owners.
    pub fn acquire_for(
        &mut self,
        request: &RequestEnvelope,
        mode: &str,
        target: Option<Target>,
        ttl_s: Option<u64>,
        background_pid: Option<u32>,
        desktop_cursor: bool,
    ) -> Result<LeaseInfo, LeaseError> {
        if self.active_lease().is_some_and(|l| l.worker_id != request.worker_id) {
            return Err(LeaseError::NotOwner);
        }
        self.acquire(&request.session_id, mode, target, ttl_s)?;
        let lease = self.active.as_mut().unwrap();
        lease.worker_id = request.worker_id.clone();
        lease.turn_id = request.turn_id.clone();
        lease.background_pid = background_pid;
        lease.desktop_cursor = mode == "input" && desktop_cursor;
        Ok(lease.clone())
    }

    pub fn require_owner(&mut self, request: &RequestEnvelope) -> Result<LeaseInfo, LeaseError> {
        let lease = self.require_active(&request.session_id, request.lease_id.as_deref())?;
        if lease.worker_id != request.worker_id {
            return Err(LeaseError::NotOwner);
        }
        Ok(lease)
    }

    pub fn acquire_at(
        &mut self,
        session_id: &str,
        mode: &str,
        target: Option<Target>,
        ttl_s: Option<u64>,
        now: f64,
    ) -> Result<LeaseInfo, LeaseError> {
        if !matches!(mode, "input" | "stream" | "background") {
            return Err(LeaseError::InvalidMode(mode.to_string()));
        }
        let target = target.ok_or(LeaseError::MissingTarget)?;
        if mode == "background" && target.window_id.as_deref().unwrap_or("").trim().is_empty() {
            return Err(LeaseError::MissingWindow);
        }
        let default_ttl = if mode == "stream" {
            DEFAULT_STREAM_TTL_S
        } else {
            DEFAULT_INPUT_TTL_S
        };
        let ttl = ttl_s.unwrap_or(default_ttl);
        if ttl == 0 || ttl > MAX_LEASE_TTL_S {
            return Err(LeaseError::InvalidTtl(ttl));
        }

        self.prune_expired_at(now);
        if let Some(ref existing) = self.active {
            // A semantic-only lease cannot become a foreground lease (or
            // change its window) via same-session replacement. Release first.
            if existing.session_id != session_id || existing.mode == "background" || mode == "background" {
                return Err(LeaseError::Conflict {
                    holder_session_id: existing.session_id.clone(),
                    lease_id: existing.lease_id.clone(),
                });
            }
            // Same session re-acquiring updates its lease in place without leaking a second holder.
        }

        let lease = LeaseInfo {
            lease_id: Uuid::new_v4().to_string(),
            mode: mode.to_string(),
            background_pid: None,
            desktop_cursor: false,
            session_id: session_id.to_string(),
            turn_id: None,
            worker_id: None,
            target: Some(target),
            acquired_at: now,
            expires_at: now + (ttl as f64),
            interrupted: false,
        };
        self.active = Some(lease.clone());
        Ok(lease)
    }

    pub fn renew(
        &mut self,
        session_id: &str,
        lease_id: Option<&str>,
        ttl_s: Option<u64>,
    ) -> Result<LeaseInfo, LeaseError> {
        self.renew_at(session_id, lease_id, ttl_s, now_unix_s())
    }

    pub fn renew_at(
        &mut self,
        session_id: &str,
        lease_id: Option<&str>,
        ttl_s: Option<u64>,
        now: f64,
    ) -> Result<LeaseInfo, LeaseError> {
        if let Some(id) = lease_id {
            if self.interrupted_leases.iter().any(|x| x == id) {
                return Err(LeaseError::UserInterrupted);
            }
        }
        self.prune_expired_at(now);
        let Some(ref mut current) = self.active else {
            return Err(LeaseError::NotFound);
        };
        if current.session_id != session_id {
            return Err(LeaseError::NotOwner);
        }
        if let Some(id) = lease_id {
            if current.lease_id != id {
                return Err(LeaseError::NotOwner);
            }
        }
        let default_ttl = if current.mode == "stream" {
            DEFAULT_STREAM_TTL_S
        } else {
            DEFAULT_INPUT_TTL_S
        };
        let ttl = ttl_s.unwrap_or(default_ttl);
        if ttl == 0 || ttl > MAX_LEASE_TTL_S {
            return Err(LeaseError::InvalidTtl(ttl));
        }
        current.expires_at = now + (ttl as f64);
        Ok(current.clone())
    }

    pub fn release(
        &mut self,
        session_id: &str,
        lease_id: Option<&str>,
    ) -> Result<Option<LeaseInfo>, LeaseError> {
        self.release_at(session_id, lease_id, now_unix_s())
    }

    pub fn release_at(
        &mut self,
        session_id: &str,
        lease_id: Option<&str>,
        now: f64,
    ) -> Result<Option<LeaseInfo>, LeaseError> {
        self.prune_expired_at(now);
        let Some(ref current) = self.active else {
            return Ok(None);
        };
        if current.session_id != session_id {
            return Err(LeaseError::NotOwner);
        }
        if let Some(id) = lease_id {
            if current.lease_id != id {
                return Err(LeaseError::NotOwner);
            }
        }
        Ok(self.active.take())
    }

    /// Verify that `session_id` and `lease_id` currently hold an active lease.
    pub fn require_active(
        &mut self,
        session_id: &str,
        lease_id: Option<&str>,
    ) -> Result<LeaseInfo, LeaseError> {
        self.require_active_at(session_id, lease_id, now_unix_s())
    }

    pub fn require_active_at(
        &mut self,
        session_id: &str,
        lease_id: Option<&str>,
        now: f64,
    ) -> Result<LeaseInfo, LeaseError> {
        if let Some(id) = lease_id {
            if self.interrupted_leases.iter().any(|x| x == id) {
                return Err(LeaseError::UserInterrupted);
            }
        }
        self.prune_expired_at(now);
        if self.expired.as_ref().is_some_and(|(session, id)| {
            session == session_id && lease_id == Some(id.as_str())
        }) {
            return Err(LeaseError::Expired);
        }
        let Some(ref current) = self.active else {
            return Err(LeaseError::NotFound);
        };
        let Some(id) = lease_id else {
            return Err(LeaseError::NotOwner);
        };
        if current.session_id != session_id || current.lease_id != id {
            return Err(LeaseError::NotOwner);
        }
        Ok(current.clone())
    }

    /// Called when physical user input or emergency stop is detected.
    /// Immediately revokes any active lease and records its ID as interrupted.
    pub fn interrupt_by_user(&mut self) -> Option<LeaseInfo> {
        if let Some(revoked) = self.active.take() {
            self.interrupted_leases.push(revoked.lease_id.clone());
            if self.interrupted_leases.len() > 32 {
                self.interrupted_leases.remove(0);
            }
            Some(revoked)
        } else {
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target() -> Target {
        Target {
            app_id: "com.example.editor".to_string(),
            window_id: Some("w1".to_string()),
        }
    }

    #[test]
    fn enforces_exclusivity_ttl_and_human_first_yield() {
        let mut mgr = LeaseManager::new();
        let l1 = mgr
            .acquire_at("s1", "input", Some(target()), None, 1000.0)
            .unwrap();
        assert_eq!(l1.expires_at, 1030.0);

        // Second session is refused with conflict while s1 holds the lease.
        let err = mgr
            .acquire_at("s2", "input", Some(target()), None, 1010.0)
            .unwrap_err();
        assert_eq!(err.code(), "desktop_busy");

        // Physical input immediately yields and revokes lease; never auto-resumes.
        let revoked = mgr.interrupt_by_user().unwrap();
        assert_eq!(revoked.lease_id, l1.lease_id);
        assert!(mgr.active_lease_at(1011.0).is_none());

        let err2 = mgr
            .require_active_at("s1", Some(&l1.lease_id), 1012.0)
            .unwrap_err();
        assert_eq!(err2, LeaseError::UserInterrupted);
        assert_eq!(err2.code(), "user_interrupted");
    }

    #[test]
    fn expires_stream_lease_and_drops_capture_tier_to_zero() {
        let mut mgr = LeaseManager::new();
        let l = mgr
            .acquire_at("s1", "stream", Some(target()), Some(60), 2000.0)
            .unwrap();
        assert_eq!(l.mode, "stream");
        assert!(mgr.active_lease_at(2059.0).is_some());
        assert!(mgr.active_lease_at(2060.0).is_none());
        let next = mgr.acquire_at("s1", "input", Some(target()), None, 2060.0).unwrap();
        assert_eq!(mgr.require_active_at("s1", Some(&l.lease_id), 2061.0).unwrap_err(), LeaseError::Expired);
        assert_eq!(mgr.require_active_at("s2", Some(&l.lease_id), 2061.0).unwrap_err(), LeaseError::NotOwner);
        assert!(mgr.require_active_at("s1", Some(&next.lease_id), 2061.0).is_ok());
    }
}
