//! Embeds the app (`OPENPLAN_RUNE_SETUP_PAYLOAD`: the release `.tar.zst` or legacy `.zip` of
//! the install folder, the same archive the updater downloads) and, on Windows, the setup's icon,
//! version and manifest.
//! Without a payload the setup builds, and says it has nothing to install.

mod payload_catalog;

fn main() {
    for name in ["OPENPLAN_RUNE_SETUP_PAYLOAD", "OPENPLAN_RUNE_WINDOW_TITLE", "OPENPLAN_RUNE_VERSION", "OPENPLAN_RUNE_BUNDLE_ID", "OPENPLAN_RUNE_BUILD_CHANNEL", "OPENPLAN_RUNE_URL_SCHEME"] {
        println!("cargo:rerun-if-env-changed={name}");
    }
    #[allow(clippy::disallowed_methods)]
    let env = |name: &str| std::env::var(name).ok().filter(|v| !v.is_empty());
    let out = std::path::PathBuf::from(env("OUT_DIR").unwrap_or_default()).join("payload.bin");
    let payload = env("OPENPLAN_RUNE_SETUP_PAYLOAD");
    if let Some(payload) = &payload {
        println!("cargo:rerun-if-changed={payload}");
    }
    let bytes = match &payload {
        Some(path) => std::fs::read(path).unwrap_or_else(|e| panic!("OPENPLAN_RUNE_SETUP_PAYLOAD {path}: {e}")),
        None => Vec::new(),
    };
    if std::fs::read(&out).ok().as_deref() != Some(bytes.as_slice()) {
        std::fs::write(&out, &bytes).unwrap_or_else(|e| panic!("{}: {e}", out.display()));
    }
    if env("CARGO_CFG_TARGET_OS").as_deref() != Some("windows") {
        return;
    }
    // Both setup invocations know the exact archive without paging it in on the restart path.
    let tag = bytes.iter().fold(0xcbf2_9ce4_8422_2325u64, |hash, &b| (hash ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3));
    println!("cargo:rustc-env=SETUP_PAYLOAD_TAG={:016x}", tag ^ bytes.len() as u64);
    payload_catalog::embed(&out, !bytes.is_empty());
    let channel = env("OPENPLAN_RUNE_BUILD_CHANNEL");
    let title = env("OPENPLAN_RUNE_WINDOW_TITLE").unwrap_or_else(|| win_install::default_name(channel.as_deref()).into());
    let version = env("OPENPLAN_RUNE_VERSION").or_else(|| env("CARGO_PKG_VERSION")).unwrap_or_default();
    let dir = std::path::PathBuf::from(env("CARGO_MANIFEST_DIR").unwrap_or_default());
    let (icon, file_name) = if channel.as_deref() == Some("stable") {
        ("../desktop/assets/icon-prod/icon.ico", "openplan-setup.exe")
    } else {
        ("../desktop/assets/icon-dev/icon.ico", "openplan-dev-setup.exe")
    };
    let icon = dir.join(icon);
    let manifest = dir.join("setup.manifest");
    let description = format!("{title} Setup");
    let resources = win_install::resources::Resources::new(&icon, &manifest, file_name, &version).names(&description, &title, win_install::PUBLISHER);
    if let Err(e) = win_install::resources::embed(&resources) {
        panic!("{e}");
    }
}
