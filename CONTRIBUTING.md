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

1. **Zero Native C `*-sys` Dependencies & `#![forbid(unsafe_code)]`**: `crates/rs-core` enforces `#![forbid(unsafe_code)]`. Do not add dependencies that pull `openssl-sys`, `aws-lc-sys`, `libsqlite3-sys`, `bzip2-sys`, `zstd-sys`, `lzma-sys`, or `libssh2-sys` into `Cargo.lock` or `crates/rs-tauri/Cargo.lock`. Verify with:
   ```bash
   ! grep -E 'name = "(openssl-sys|aws-lc-sys|libsqlite3-sys|bzip2-sys|zstd-sys|lzma-sys|libssh2-sys)"' Cargo.lock crates/rs-tauri/Cargo.lock
   ```
2. **Command Parity**: Every backend command added to `rs-core` must be exposed with identical `snake_case` names and JSON schemas in both:
   - `crates/rs-tauri/src/lib.rs` (`#[tauri::command(rename_all = "snake_case")]`)
   - `crates/rs-preview/src/main.rs` (`POST /api/<command>`)
3. **Formatting & Linting**:
   ```bash
   cargo fmt --all -- --check
   rustfmt --edition 2021 --check crates/rs-tauri/src/lib.rs
   cargo clippy --workspace --all-targets --locked -- -D warnings
   cargo metadata --no-deps --manifest-path crates/rs-tauri/Cargo.toml >/dev/null
   ```
4. **Tests**: New VFS, archive, APK, security, or utility features in `rs-core` should include unit/integration tests using `tempfile` so `cargo test --workspace --locked` exercises both happy paths and error/security paths.

### Frontend (`ui/`)

1. **Material Design 3 Tokens & Static CSS (CSP Compliance)**: Use CSS custom properties (`var(--md-sys-color-*)`, `var(--md-ext-color-*)`, `var(--font-sans)`, `var(--font-mono)`) in co-located static `.css` files imported into components. Do **not** inject runtime `<style>` tags (`<style>` JSX or `document.createElement("style")`) or bundle interactive DevTools (`eruda`) into production builds, so strict `style-src-elem 'self'` and `script-src 'self'` CSPs remain enforced.
2. **Icons & Assets**: Use `lucide-react` icons rather than raw Unicode emoji glyphs. Keep all fonts bundled offline under `ui/src/assets/fonts/` or `@fontsource*` packages.
3. **TypeScript Strictness**:
   ```bash
   cd ui
   npx tsc --noEmit
   npm run build
   ```
4. **Mobile Responsiveness**: All modals, sheets, and toolbars must render cleanly with zero horizontal overflow at `390px` viewport width.

---

## Security E2E Verification

RS Manager includes a standalone, pure-stdlib Python security regression suite under `tests/security_e2e/` (zero third-party `pip` dependencies):

```bash
# Build rs-preview and ui/dist first
cd ui && npm run build && cd ..
cargo build -p rs-preview --locked

# Run all 4 tiers of security E2E tests against isolated loopback instances
python3 tests/security_e2e/run_e2e.py --all
```

See [SECURITY.md](SECURITY.md) for the security architecture and vulnerability reporting policy.

---

## Visual & Layout Verification (Playwright)

After modifying UI components or stylesheets, run the automated layout auditor against `rs-preview` (which binds `127.0.0.1:3000` by default):

```bash
# Terminal 1: serve the freshly built ui/dist/
cd ui && npm run build && cd ..
cargo run -p rs-preview

# Terminal 2: run the strict Playwright audit (auto-creates a private 0700 temp dir)
python3 scripts/visual_audit.py \
  --url http://127.0.0.1:3000 \
  --strict
```

`scripts/visual_audit.py --strict` verifies:
- Zero console errors, zero CSP violations, and zero uncaught page errors.
- Zero horizontal overflow across phone (`390x844`, `412x915` Dark & Light), landscape (`844x390`), and desktop (`1280x800`) viewports.
- Side-by-side 50/50 dual-pane layout geometry and minimum file-list viewport ratio (`>= 68%`).
- Zero overlapping elements in the 5-column bottom toolbar (browse and selection modes).

Inspect the generated screenshots and `report.json` in the output directory printed on stderr before submitting UI changes.

---

## Android Script Verification

If you modify `scripts/init-android.sh`:
- Validate shell syntax with `bash -n scripts/init-android.sh`.
- Verify that every patch (`build.gradle.kts`, `AndroidManifest.xml`, `file_paths.xml`, `network_security_config.xml`, `backup_rules.xml`, `data_extraction_rules.xml`, `proguard-rules.pro`, `MainActivity.kt`) is **idempotent** when run twice in a row and produces valid XML.
- Preserve `rikka.shizuku.ShizukuProvider` (`android:exported="true"`, `android:permission="android.permission.INTERACT_ACROSS_USERS_FULL"`).
- See [docs/ANDROID_BUILD.md](docs/ANDROID_BUILD.md) for local APK compilation instructions.

---

## Repository & Git Hygiene

- Never commit `.agents/`, keystores or private keys (`*.jks`, `*.keystore`, `*.p12`, `*.pfx`, `*.pem`, `*.key`, `*.pk8`), `.env*` files (except `.env.example`), or `connections.json`. All of these patterns are ignored by `.gitignore`.
- Do not hardcode developer-specific absolute paths or fallback signing passwords anywhere in source, scripts, workflows, or tests.

---

## Pull Request Checklist

- [ ] `cargo test --workspace --locked` passes with all tests green.
- [ ] `cargo clippy --workspace --all-targets --locked -- -D warnings` passes with zero warnings.
- [ ] `cd ui && npx tsc --noEmit && npm run build` succeeds cleanly with `npm audit --omit=dev` clean.
- [ ] `python3 tests/security_e2e/run_e2e.py --all` passes with zero failures.
- [ ] `scripts/visual_audit.py --strict` passes if any UI files changed.
- [ ] `git status` confirms zero untracked secrets or `.agents/` artifacts are staged.
- [ ] Documentation (`SECURITY.md` / `README*.md` / `docs/*.md`) updated when user-facing capabilities, permissions, security controls, or build steps change.
