# Markdown Viewer

Read local documentation, browse a project folder, and make quick edits without
uploading files or opening a full IDE. A Tauri desktop app with a Rust backend,
TypeScript frontend, and the OS WebView.

Design: [architecture](docs/architecture.md). Planned work:
[backlog](docs/backlog.md). Contributor rules: [AGENTS.md](AGENTS.md).

## Prerequisites

Target desktops are **macOS and Windows**. Do not infer a supported minimum OS or
resource benchmark from framework defaults; validate the release on its target
OS/WebView. Installed users do not need Node.js, Python, or a Rust toolchain.

For contributors:

| Tool | Project version / source of truth | Install |
|---|---|---|
| Rust and Cargo | Rust 1.100.1, pinned by `app/rust-toolchain.toml`; Cargo must also run | [rustup](https://rustup.rs) (fetches the pinned toolchain) |
| Node.js | 26.15.0 or newer; `.node-version` selects the project version | [nodejs.org](https://nodejs.org) or a version manager such as NVS |
| pnpm | Exactly 12.29.0 from `package.json` `packageManager` | `npm install -g pnpm@12.29.0`, or Corepack where installed (Node 25+ no longer bundles it) |
| Python | 3.8+ for setup and setup tests; no third-party Python packages | [python.org](https://python.org) |

macOS needs Xcode Command Line Tools (`xcode-select --install`). Windows needs
MSVC C++ Build Tools, a Windows SDK and WebView2; setup reports these requirements
but does not certify their installation. See the
[Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

## Setup

Run commands from the repository root. Select the installed Node runtime first;
for NVS:

```bash
nvs use 26.15.0
python3 setup.py --check
python3 setup.py
```

On Windows, use `python` instead of `python3` if appropriate.

Setup reads runtime/package-manager pins, validates tools/platform requirements,
runs `pnpm install --frozen-lockfile`, fetches locked Rust dependencies from
`app/`, and builds fresh assets into `dist/`. It does **not** silently skip the
build because old output exists. Dependency downloads can require network access.
It then enables the [pre-commit hook](#verify) for this checkout, unless other
git hooks are already set up.

Missing user-level tools are not installed unless explicitly requested:

```bash
python3 setup.py --install-tools
```

That option can install Rust via rustup or pinned pnpm through Corepack/npm and
therefore can change user-level tooling. Node and native platform prerequisites
must be installed/selected separately. `--check` does not install dependencies.
Rustup may download a missing pinned toolchain when a Rust check invokes it.

### Manual preparation

```bash
pnpm install --frozen-lockfile
cargo fetch --locked --manifest-path app/Cargo.toml
pnpm build
```

Frontend assets must exist before standalone Cargo commands embed the application
context. Do not run `pnpm build` concurrently with a native build: Vite replaces
`dist/` while Tauri reads it.

## Develop

```bash
pnpm dev
```

Tauri starts Vite on port 1420 and opens the native application. Frontend edits
hot-reload; Rust changes rebuild the app.

To debug, use the tool for each side:

- **TypeScript and UI:** View → Developer Tools (Cmd+Option+I on macOS,
  Ctrl+Shift+I on Windows/Linux) or right-click → Inspect Element opens the
  Web Inspector: DOM, CSS, console, network, and TypeScript sources with
  breakpoints. It cannot see Rust code. Both exist only in debug builds such as
  `pnpm dev`; release builds have no inspector.
- **Rust:** `eprintln!` output appears in the terminal running `pnpm dev`. To
  step through Rust, attach a native debugger (lldb, or CodeLLDB in VS Code) to
  the running `markdownviewer` process.

To also expose the Vite frontend to other devices on a trusted local network:

```bash
pnpm dev:host
```

This uses `app/tauri.host.conf.json` to pass `--host 0.0.0.0` to Vite, not
Tauri. Open `http://<your-computer-IP>:1420` from another device; firewall
settings may need to allow access. The desktop app still connects to localhost.
Use ordinary `pnpm dev` to keep the server local-only. Network browser access
does not provide native filesystem/dialog features. Anyone who can reach the
port can read the project's source files through the dev server (Vite still
refuses files outside the repository, `.git` and `.env*`), so do not use it on
shared or public Wi-Fi.

`pnpm dev:frontend` starts only the browser frontend. Filesystem/native workflows
need Tauri and will not work in an ordinary browser without the test stubs.

## Verify

```bash
sh .githooks/pre-commit
```

The script runs the full gate: Python setup tests, `tsc`, Vitest, `pnpm build`,
then `cargo fmt --check`, `cargo test`, `cargo clippy -D warnings` and
`cargo build` (which embed `dist/`, so the build runs first), and
`git diff --check`. It stops at the first failure. Setup enables it as the git
pre-commit hook, so every commit runs it on the working tree, including
unstaged changes; `git commit --no-verify` skips it. On Windows, run it from
Git Bash. Tests use temporary filesystem fixtures and stubbed Tauri APIs;
setup tests mock installers and never install tools.
Rust uses default `rustfmt` style (`cargo fmt` fixes what the check reports) on
edition 2024; TypeScript style is enforced by the strict compiler settings in
`tsconfig.json`. No Markdown lint/autofix feature or lint-rule toolchain is
installed. [AGENTS.md](AGENTS.md#coding-conventions) lists the coding conventions.

For frontend iteration, `pnpm test:watch` runs the existing watch-mode suite.
Vitest uses stubbed Tauri APIs, happy-dom by default, Node for the DOM-free
pipeline, and jsdom where DOMPurify/SVG/diagram tests need browser-style parsing.
Rust fixtures live alongside source; Python setup tests use standard
`unittest`. No actual installer runs inside setup tests.

The [architecture testing strategy](docs/architecture.md#testing-strategy) maps
scenarios to suites; native-only gaps are in the
[backlog](docs/backlog.md#security-regression-tests). Unit tests are not proof
of dialog, scrolling, screen-reader, installer, or cross-platform watcher
correctness. The gate runs locally on each OS; there is no CI server.

## Build a native package

```bash
pnpm bundle
```

Tauri builds frontend/native assets and host-platform bundle targets into
`app/target/release/bundle/`. macOS packaging uses `.app`/`.dmg`; Windows targets
include NSIS `.exe` and `.msi`. Packaging/signing prerequisites are platform-specific;
a debug build is not an installer/signing validation. Linux packaging is not
validated by this repository's setup.

`app/icons/icon.svg` is the icon source. `app/build.rs` regenerates PNG/ICO/ICNS
outputs when missing or older than the SVG or generator. The committed artwork
uses paths for identical rendering across machines. Font loading is not enabled;
convert any new SVG text to paths before committing.
Cargo watches the icon directory, so deleting generated icons also triggers
regeneration on the next build, including with an existing build cache.
No manual icon-generation step or global icon package is required.

## Release

Run on **both macOS and Windows** before publishing; macOS does not certify
Windows. Record each result (pass, fail or not run) with the OS and WebView
versions, artifact name and commit. Never mark a step you did not run as passed.

1. Bump the version in `app/Cargo.toml`, `app/tauri.conf.json` and
   `package.json` together, then run `cargo build` without `--locked` to update
   `Cargo.lock`. A test fails while they differ.
2. From a clean checkout of the release commit, run the [Verify](#verify) commands.
3. Run `pnpm bundle`. On macOS, About shows `Version <version> (<commit>)`
   matching `git rev-parse --short=7 HEAD`.
4. Run `pnpm audit --prod` and classify advisories per
   [dependency advisories](docs/architecture.md#dependency-advisories).
5. Sign and notarize per platform; a debug build validates neither.
6. On a clean machine: install, launch, `.md`/`.markdown` association,
   `markdownviewer` URL scheme, uninstall.
7. Smoke-test the packaged build: open, edit and save, drag and drop, menus,
   and a Mermaid document with no CSP errors in the console, including an
   upgrade over the previous release.
8. In the release notes, record the commit, artifact names and checksums, the
   OS and WebView versions tested, each result, and known gaps that ship with
   links to their [backlog](docs/backlog.md) entries.

**Unreleased notes:** Folder browsing no longer fills standalone file recents.
Recent folders now contain their own recent-file submenus; selecting a file
does not switch the Explorer folder. Confirmed-missing files are removed from
recents on use; inaccessible locations are retained. Clear Recent Items clears
all folder histories too. Packaged-menu acceptance remains tracked in the
[backlog](docs/backlog.md#release-validation-and-reliability).

## Security

Local-first is a product property, not an absolute security guarantee. Rust
validates document paths/content; the frontend sanitizes HTML and SVG, uses
literal text for plain documents, and exposes no broad fs/shell plugin API.
Production CSP restricts network/resource loading and executable content.
Explorer symlinks must remain inside the selected root and cannot form ancestor
cycles. Review [the security model](docs/architecture.md#security-model) before
changing these boundaries.

- **Access grants.** Rust reads, writes, watches or lists a path only if a native
  flow approved it: a picker, a drop, an OS open, a forwarded CLI path, or an
  "Open File?/Open Folder?" confirmation. Approved paths persist in
  `access-grants.json` in the app data directory. Recent entries and restored
  sessions from before this release ask once. **Maintenance → Forget Granted
  Locations…** clears them, except the open document and folder.
- **Images.** The image protocol serves only image files inside the folder of
  the document currently on screen and refuses document/frame loads.
- **Deep links.** `markdownviewer:///…` paths are percent-decoded once and
  confirmed before opening.
- **Navigation guard.** The main window can only show the bundled app; other
  navigations are cancelled natively.

Recent paths, reading positions, preferences and access grants persist locally
without encryption; clearing recents does not revoke grants. Unsaved edits are
kept in a plain-text recovery journal until they are saved or discarded.
External links deliberately open the system browser. The app runs with your
user's permissions; sanitization reduces risk but is not proof against all
hostile input, and very large documents can use substantial CPU and memory.
Adversarial rendering complexity and concurrent filesystem mutation need separate
hardening from byte limits and canonicalization.

## LocalStorage keys

`ui/settings.ts` is the typed registry over best-effort storage. It validates
settings before use and lets a future storage migration stay behind one façade.
The pre-paint theme script intentionally reads its stable key directly.

| Key | Purpose |
|---|---|
| `theme` | `system` / `light` / `dark` preference |
| `toc` | Saved TOC `open` / `closed` preference |
| `recent` | Up to ten standalone recent-file paths, newest first; browsing, reload and restoration do not promote entries |
| `lastFilePath` | Last document to attempt restoring |
| `lastOpenFilePath` | Last successful document location used to initialize pickers |
| `recentFolders` | Up to five deduplicated recent roots, newest explicitly opened first |
| `explorerSession` | Per-folder explorer state (expanded paths, selected file, focused tab stop, scroll) and recent-file history for retained recent folders |
| `documentPositions` | Reading position of the last 100 documents: scroll ratio, plus the heading at the top of the preview or the editor's first visible line and cursor |

Navigation history is not persisted. Unsaved edits go to the recovery journal
in the app data directory, not localStorage.

**Maintenance** works on these keys and the access grants:

| Item | Clears | Keeps |
|---|---|---|
| Clear Recent Items | `recent`, `recentFolders`, `documentPositions`, `explorerSession` | Everything else; no confirmation |
| Reset Preferences… | `theme`, `toc` (defaults apply immediately) | Documents, recents, grants |
| Forget Granted Locations… | `access-grants.json` entries | The open document and folder; locations declined this session |
| Reset All App Data… | Closes the document and folder, then every key above, all grants and the recovery journal | Window size/position, files on disk |

### App data and preferences on macOS

- `~/Library/Application Support/com.markdownviewer/`: window bounds
  (`.window-state.json`), access grants (`access-grants.json`) and the recovery
  journal (`unsaved-edits`). Development and production share it.
- `~/Library/WebKit/com.markdownviewer/` (`markdownviewer/` in development):
  WebKit data, including localStorage.

Reset with **Maintenance**, not by deleting folders: their parents hold other
apps' data, and removing the app leaves this data behind.
