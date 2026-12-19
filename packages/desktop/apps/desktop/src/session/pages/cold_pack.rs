//! Desktop host facade for `openplan-feature-cold-pack` (`features/cold-pack`).
//!
//! All cooldown packing state machines, eligibility inspection, near-top pagination state, and
//! unpack hooks live in `openplan-feature-cold-pack` behind
//! [`openplan_feature_cold_pack::host::ColdPackHost`]; this facade and [`adapter`] keep
//! `NATIVE_PACK_GATE` slot ownership, `ParkedReadiness` mapping, `App` entrypoints, and every
//! `crate::session::pages::cold_pack::*` path in `apps/desktop`.

#![forbid(unsafe_code)]

mod adapter;

#[cfg(not(target_arch = "wasm32"))]
pub(crate) use adapter::NATIVE_PACK_GATE;
pub(super) use adapter::parked_readiness;
pub(super) use openplan_feature_cold_pack::driver::Driver;
pub(crate) use openplan_feature_cold_pack::host::ParkedFingerprint;
#[cfg(feature = "perf-monitor")]
pub(crate) use openplan_feature_cold_pack::inspect::{
    ColdPackInspector, ColdPackTiming, IneligibleReason, TranscriptPackClass,
};
pub(super) use openplan_feature_cold_pack::near_top::NearTopState;
