# Contributing to RS Manager

Thank you for your interest in contributing to **RS Manager** (`https://github.com/Faird1/RS-Manager`). This guide outlines the local development workflow, code quality requirements, and verification steps expected for pull requests.

---

## Development Setup

### Prerequisites

- **Rust** (`stable` toolchain via [rustup](https://rustup.rs/), with `rustfmt` and `clippy`)
- **Node.js 22+** and `npm`
- **Python 3** with `playwright` and Chromium (`pip install playwright && playwright install chromium`) for visual layout verification

### Clone & Initial Build

```bash
git clone https://github.com/Faird1/RS-Manager.git
cd RS-Manager

# Build the frontend bundle
cd ui && npm ci && npm run build && cd ..

# Run the full Rust test suite
cargo test --workspace
```

---

## Coding Standards & Invariants

### Rust (`crates/rs-core`, `crates/rs-preview`, `crates/rs-tauri`)

1. **Zero Native C `*-sys` Dependencies**: Do not add dependencies to `crates/rs-core` or `crates/rs-preview` that pull `openssl-sys`, `aws-lc-sys`, `libsqlite3-sys`, `bzip2-sys`, `zstd-sys`, `lzma-sys`, or `libssh2-sys` into `Cargo.lock`. Verify with:
   ```bash
   ! grep -E 'name = "(openssl-sys|aws-lc-sys|libsqlite3-sys|bzip2-sys|zstd-sys|lzma-sys|libssh2-sys)"' Cargo.lock
   ```
2. **Command Parity**: Every backend command added to `rs-core` must be exposed with identical `snake_case` names and JSON schemas in both:
   - `crates/rs-tauri/src/lib.rs` (`#[tauri::command(rename_all = "snake_case")]`)
   - `crates/rs-preview/src/main.rs` (`POST /api/<command>`)
3. **Formatting & Linting**:
   ```bash
   cargo fmt --all -- --check
   rustfmt --edition 2021 --check crates/rs-tauri/src/lib.rs
   cargo clippy --workspace --all-targets -- -D warnings
   cargo metadata --no-deps --manifest-path crates/rs-tauri/Cargo.toml >/dev/null
   ```
4. **Tests**: New VFS, archive, APK, or utility features in `rs-core` should include unit tests using `tempfile` so `cargo test --workspace` exercises both happy paths and error paths.

### Frontend (`ui/`)

1. **Material Design 3 Tokens**: Use CSS custom properties (`var(--md-sys-color-*)`, `var(--md-ext-color-*)`, `var(--font-sans)`, `var(--font-mono)`) instead of hardcoded hex colors so both Light and Dark Material You themes stay consistent.
2. **Icons & Assets**: Use `lucide-react` icons rather than raw Unicode emoji glyphs. Keep all fonts bundled offline under `ui/src/assets/fonts/` or `@fontsource*` packages.
3. **TypeScript Strictness**:
   ```bash
   cd ui
   npx tsc --noEmit
   npm run build
   ```
4. **Mobile Responsiveness**: All modals, sheets, and toolbars must render cleanly with zero horizontal overflow at `390px` viewport width.

---

## Visual & Layout Verification (Playwright)

After modifying UI components or stylesheets, run the automated layout auditor against `rs-preview`:

```bash
# Terminal 1: serve the freshly built ui/dist/
cd ui && npm run build && cd ..
cargo run -p rs-preview

# Terminal 2: run the strict Playwright audit
python3 scripts/visual_audit.py \
  --url http://localhost:3000 \
  --out-dir /tmp/rs-visual-audit \
  --strict
```

`scripts/visual_audit.py --strict` verifies:
- Zero console errors and zero uncaught page errors.
- Zero horizontal overflow across phone (`390x844`, `412x915` Dark & Light), landscape (`844x390`), and desktop (`1280x800`) viewports.
- Side-by-side 50/50 dual-pane layout geometry and minimum file-list viewport ratio (`>= 68%`).
- Zero overlapping elements in the 5-column bottom toolbar (browse and selection modes).

Inspect the generated screenshots in `/tmp/rs-visual-audit/` alongside `report.json` before submitting UI changes.

---

## Android Script Verification

If you modify `scripts/init-android.sh`:
- Validate shell syntax with `bash -n scripts/init-android.sh`.
- Verify that every patch (`build.gradle.kts`, `AndroidManifest.xml`, `file_paths.xml`, `MainActivity.kt`) is **idempotent** when run twice in a row and produces valid XML.
- See [docs/ANDROID_BUILD.md](docs/ANDROID_BUILD.md) for local APK compilation instructions.

---

## Pull Request Checklist

- [ ] `cargo test --workspace` passes with all tests green.
- [ ] `cargo clippy --workspace --all-targets -- -D warnings` passes with zero warnings.
- [ ] `cd ui && npx tsc --noEmit && npm run build` succeeds cleanly.
- [ ] `scripts/visual_audit.py --strict` passes if any UI files changed.
- [ ] Documentation (`README*.md` / `docs/*.md`) updated when user-facing capabilities, permissions, or build steps change.
