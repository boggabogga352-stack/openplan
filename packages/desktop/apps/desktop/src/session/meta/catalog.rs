//! Row lookup and family costs for a large session catalog.

pub use openplan_runtime::catalog::*;

pub(crate) static CATALOG: openplan_kernel::Slot<Catalog> = openplan_kernel::Slot::new();
