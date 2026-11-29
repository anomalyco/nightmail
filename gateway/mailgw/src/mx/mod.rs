//! The MX mode's backends: the message on disk while it arrives, the object store it is written to, the API that
//! records it, and whether those are working.
// The listener that calls this is the next change, which removes this line.
#![allow(dead_code)]
pub mod api;
// Nothing calls it yet; the change that does removes this line.
#[allow(dead_code)]
pub mod auth;
#[cfg(test)]
pub mod fake;
pub mod ready;
pub mod spool;
pub mod store;
