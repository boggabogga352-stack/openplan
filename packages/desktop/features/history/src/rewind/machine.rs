//! Thin adapter binding `openplan_runtime::machines::rewind` to [`SavedDraft`].

use super::SavedDraft;

pub use openplan_runtime::machines::rewind::{DOUBT_SECS, TIMEOUT_SECS};

pub type Rollback = openplan_runtime::machines::rewind::Rollback<SavedDraft>;
pub type Operation = openplan_runtime::machines::rewind::Operation<SavedDraft>;
pub type Doubt = openplan_runtime::machines::rewind::Doubt<SavedDraft>;
pub type State = openplan_runtime::machines::rewind::State<SavedDraft>;
pub type SessionRevert = openplan_runtime::machines::rewind::SessionRevert<SavedDraft>;
pub type Event = openplan_runtime::machines::rewind::Event<SavedDraft>;
pub type Effect = openplan_runtime::machines::rewind::Effect<SavedDraft>;
