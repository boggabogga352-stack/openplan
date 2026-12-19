//! MCP's host adapter; shared controls and dialog chrome live in openplan-ui.

use rune::{Cx, El};
use openplan_ui::palette::Pal;
use openplan_ui::widgets::{DialogSize, Fit};
use crate::McpHost;
pub(crate) use openplan_ui::widgets::{BODY, LABEL, DIALOG_CLOSE, button, status_row, modal};
pub use openplan_ui::widgets::{status_ink, status_dot};
pub(crate) use openplan_ui::dialog::TITLE;

pub(crate) fn dialog_window<H: McpHost + 'static>(s: &H, cx: &Cx<H>) -> [f32; 2] {
    openplan_ui::widgets::dialog_window(cx, s.zoom())
}

pub(crate) fn fixed_modal(key: &str, p: &Pal, size: DialogSize, win: [f32; 2], card: El) -> Vec<El> {
    openplan_ui::widgets::sized_modal(key, p, size, Fit::Fixed, win, card)
}
