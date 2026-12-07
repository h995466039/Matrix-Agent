#![recursion_limit = "512"]

//! Public embedding surface for tests and tooling.
//!
//! The shipped binary is a thin wrapper around `runtime::start` and
//! `build_router`; tests drive the exact same pieces over a scratch database,
//! a scratch Git repository and the fake harness CLIs.

pub mod app;
pub mod coordinator;
pub mod db;
pub mod engine_config;
pub mod legacy;
pub mod model;
pub mod runner;
pub mod runtime;
pub mod util;

pub use app::build_router;
pub use runtime::{AppState, RuntimeConfig};
