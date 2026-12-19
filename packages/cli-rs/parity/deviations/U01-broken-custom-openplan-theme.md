# U01: a broken custom `openplan` theme falls back to the built-in one

**TypeScript.** A custom theme file named `openplan` replaces the built-in `openplan` theme
(`packages/tui/src/theme/index.ts:42-52`), and `openplan` is the theme every failed theme falls back to. When the
custom `openplan` is malformed, that fallback fails too: the `selected` memo rethrows for `openplan`
(`packages/tui/src/context/theme.tsx:298-308`), so the TUI stops. For example, `setCustomThemes({ openplan: { base:
{} } })` makes `parseTheme(allThemes().openplan)` throw `Invalid theme: openplan value is an invalid value`.

**Rust.** `ThemeState` (`crates/ui/src/theme/state.rs`) shows the failed theme's error toast as for any broken
theme, then loads the built-in `openplan` theme and logs `custom theme openplan: <message>; using the built-in
openplan theme`. This holds whether the broken custom `openplan` was selected or was the fallback of another theme
(a broken custom theme, or `system` without a terminal palette).

**Reason.** Defects the TypeScript client shares are fixed in Rust and recorded as deviations. A broken theme file should not stop the client.
