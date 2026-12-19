//! Thin adapter binding `openplan_runtime::machines::fork` to [`crate::rewind::SavedDraft`].

use crate::rewind::SavedDraft;

pub use openplan_runtime::machines::fork::{Surface, TIMEOUT_SECS, Target};

pub type Boundary = openplan_runtime::machines::fork::Boundary<SavedDraft>;
pub type State = openplan_runtime::machines::fork::State<SavedDraft>;
pub type Fork = openplan_runtime::machines::fork::Fork<SavedDraft>;
pub type Event = openplan_runtime::machines::fork::Event<SavedDraft>;
pub type Effect = openplan_runtime::machines::fork::Effect<SavedDraft>;
