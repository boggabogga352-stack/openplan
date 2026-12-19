"""One-shot repository rebrand: OpenCode -> OpenPlan.

Runs inside GitHub Actions with a write token, then deletes itself and its
workflow so no automation or old-brand strings remain in the tree.
"""
import pathlib
import re

ROOT = pathlib.Path(".")
SKIP_DIRS = {".git", "node_modules", ".turbo", "target", "coverage"}
SKIP_FILES = {"bun.lock", "LICENSE", ".gitleaksignore", "rebrand.py"}
SKIP_SUFFIX = {
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".woff", ".woff2", ".ttf", ".otf",
    ".pdf", ".zip", ".gz", ".tar", ".wasm", ".node", ".so", ".dylib", ".dll", ".exe",
    ".profdata", ".profraw", ".bin", ".sqlite", ".sqlite3", ".db", ".mp4", ".webm", ".mp3",
}
PROTECT = [b"@opencode/pty"]
SENTINEL = b"\x00NEXUSPTY\x00"
REPOS = [
    (b"github.com/anomalyco/opencode", b"github.com/boggabogga352-stack/openplan"),
    (b"github.com/sst/opencode", b"github.com/boggabogga352-stack/openplan"),
]
CASES = [
    (b"openCode", b"openPlan"),
    (b"OpenCode", b"OpenPlan"),
    (b"OPEN_CODE", b"OPENPLAN"),
    (b"OPENCODE", b"OPENPLAN"),
    (b"opencode", b"openplan"),
]


def transform(data: bytes) -> bytes:
    for old, new in REPOS:
        data = data.replace(old, new)
    for token in PROTECT:
        data = data.replace(token, SENTINEL)
        data = data.replace(token.upper(), SENTINEL)
    for old, new in CASES:
        data = data.replace(old, new)
    return data.replace(SENTINEL, PROTECT[0])


changed = []
for path in ROOT.rglob("*"):
    if not path.is_file():
        continue
    if any(part in SKIP_DIRS for part in path.parts):
        continue
    if path.name in SKIP_FILES or path.suffix.lower() in SKIP_SUFFIX:
        continue
    try:
        data = path.read_bytes()
    except OSError:
        continue
    if b"\x00" in data[:8192]:
        continue
    if not re.search(rb"opencode", data, re.IGNORECASE):
        continue
    updated = transform(data)
    if updated != data:
        path.write_bytes(updated)
        changed.append(str(path))

stale = ROOT / "IMPORT-NOTES.md"
if stale.exists():
    stale.unlink()
    changed.append("IMPORT-NOTES.md (deleted)")

for artifact in (ROOT / ".github" / "rebrand.py", ROOT / ".github" / "workflows" / "rebrand.yml"):
    if artifact.exists():
        artifact.unlink()
        changed.append(f"{artifact} (deleted)")

print(f"rebranded {len(changed)} files")
for item in changed[:40]:
    print(" ", item)
