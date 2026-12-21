# Backlog — Gaps and Open Work

This is a backlog, not a list of shipped features or committed release dates.
[Architecture](architecture.md) describes the current design.

The original feature ideas, acceptance details and open-question IDs are retained
here so evolving product direction is not lost during implementation updates.
Specific packages, shortcuts, numeric targets and UI treatments below are
**proposals**, not shipping promises or a release commitment.

## Contents

- [Release validation and reliability](#release-validation-and-reliability)
- [Explorer and document refinements](#explorer-and-document-refinements), including the [status bar](#status-bar)
- [Security regression tests](#security-regression-tests)
- [Backlog overview](#backlog-overview)
- [Planned keyboard shortcuts](#planned-keyboard-shortcuts)
- [Open points](#open-points)
- [Deferred scope](#deferred-scope)
- [macOS proxy icon](#macos-proxy-icon)

Release steps are in the [README](../README.md#release).

## Direction

Keep local documentation readable, navigable, private by default, and easy to
correct. Improve reliability and accessibility before turning the app into an
IDE. Preserve offline rendering and the independent document/explorer model.

## Release validation and reliability

| Work | Acceptance / decision needed |
|---|---|
| Folder-recents native acceptance | Packaged macOS and Windows checks: nested folder-file menus, relative labels, active-folder Open Folder disabled, cross-folder file opens without switching Explorer, access prompts, and clearing all histories. Automated tests do not drive native menus |
| Handle-based filesystem hardening | Evaluate race-resistant root-bound reads/writes against concurrently replaced path components; canonicalization is not an atomic authorization mechanism |
| Renderer isolation | Consider worker/time/resource limits for adversarial documents; the 50 MiB read cap does not bound render cost |
| Access-grant management | Maintenance → Forget Granted Locations… clears all grants except the open document and folder, but there is no UI to review or revoke individual paths. Clear Recent Items does not revoke grants; Open Recent clicks on ungranted entries prompt rather than open silently |
| Measured performance budget | Benchmark representative documents and folder trees before publishing startup/memory/latency figures; candidate targets below, decision is [OP-15](#open-points) |
| Very large folders | Avoid re-enumerating/sorting an entire directory on every page; consider cancellable backend snapshots or indexed search based on measurements |
| Watch-resource lifecycle | Limit stale/collapsed-directory watch accumulation and test recovery after watcher failure |
| Accessibility | VoiceOver/NVDA, virtualized tree announcements, focus return, contrast, reduced motion and diagram descriptions need native acceptance; criteria are [OP-08](#open-points) |
| Unified feedback UX | Specify status, inline error, retry, loading, and notification behavior consistently; patterns are [OP-17](#open-points) |

These are engineering concerns, not a statement that every listed risk has a
known exploit. Verified bugs should have regression tests and be fixed rather
than left here as vague warnings.

The original benchmark candidates were cold start under 2 s, 50 KB rendering
under 500 ms, 1 MB under 3 s, an individual diagram under 1 s, and save-triggered
re-render under 300 ms. These are **unvalidated target proposals**, not
measurements. The reload target must account for the existing 300 ms debounce.
Evaluate Playwright/`tauri-driver` availability per target rather than assuming
one harness drives both OS WebViews. Include corpus, hardware, cold/warm state,
WebView version and variance when adopting a budget.

## Explorer and document refinements

| Idea | Scope / prerequisite |
|---|---|
| Resizable panels | Explorer and TOC are fixed-width; resizing was explicitly deferred |
| More text encodings | UTF-16 and legacy encodings were explicitly deferred; require explicit detection/selection and save round-trip policy |
| More text extensions | Decide an allowlist and binary-validation behavior; do not open every unknown extension heuristically |
| Hidden/ignore preferences | Hidden files are shown; no `.gitignore` filtering or visibility toggle exists |
| Content search | Current explorer search matches names only; content indexing requires a separate privacy/performance design |
| Multiple roots | Current explorer has one root; specify navigation and restoration before adding workspace semantics |
| Better external-change indication | Save already asks before overwriting another program's changes; decide whether a dirty editor should show that its file changed before Save, and how reloads are indicated ([OP-11](#open-points)) |
| File metadata/status bar | See [Status bar](#status-bar) for retained acceptance criteria; avoid duplicating document I/O |

### Status bar

**Intent.** A compact, document-only footer explains the current file's size and
modification time; encoding may be added when multiple encodings are supported.

**Retained acceptance criteria:**

- Human-readable size, such as "12 KB" or "1.4 MB", with units defined consistently.
- Relative modification time, such as "Modified 2 minutes ago".
- Refresh metadata after successful load/reload/save, and hide it with no file.
- Refresh relative wording periodically without re-reading document content.
- Stop timers on close/unmount; do not accumulate intervals across navigation.
- Surface unavailable metadata clearly rather than inventing zero size or epoch
  timestamps after permission/clock errors.

**Implementation direction.** Extend the existing typed document/metadata
contract, or add a narrow stats command that reuses its validation. Return only
needed data; format relative time in the UI. A proposed minute timer is not an
excuse for repeated filesystem reads. Test unknown/future timestamps and changes
that race with document navigation.

## Security regression tests

Pure policy, rendering boundaries, protocol responses, access decisions, the
navigation allowlist and deep-link decoding already have automated tests; their
ownership is in the
[architecture testing strategy](architecture.md#testing-strategy). The rows
below are the remaining **gaps**: properties that need a native WebView, a real
Tauri runtime, or a new fixture to prove.

| Boundary | Remaining gap |
|---|---|
| Production CSP | No automated check that the theme-bootstrap hash matches `index.html`, or that Shiki WASM, Mermaid/ELK and the render worker run under the production CSP; both are checked only by hand on a packaged build |
| Image protocol | No end-to-end WKWebView/WebView2 test of `Sec-Fetch-Dest`, the response `sandbox` CSP, or Windows drive-letter/UNC URLs |
| Access grants | Command-level decisions are unit-tested, but the native confirmation flow and drag-event ordering need a Tauri-driver or manual test |
| HTML and SVG | Production WebView behavior for resource-bearing SVG/CSS that the sanitizers allow |
| Filesystem | Path-component mutation races, targets that change while browsing, and Windows reparse points (symlink tests run on Unix only) |
| Document lifecycle | A write by another program between the version check and the rename; the check is not atomic with the save. Recovery after a real crash or forced quit is checked only natively |

Use lightweight unit tests for pure policy and temporary-directory Rust fixtures
first. Add native tests where mocked DOM/IPC cannot prove the property. Do not
describe unexecuted penetration/native tests as passed or a scanner's lack of
findings as proof of safety.

## Backlog overview

The original ordering groups product themes rather than committing to delivery
dates. Reliability/accessibility validation can take priority over new syntax
or power features.

### Power viewer features

| Feature | Retained intent / proposed acceptance | Dependency or decision |
|---|---|---|
| Diagram zoom and pan | Pointer/pinch/wheel zoom, drag pan and reset; original proposed range 50%–400% | Define keyboard controls, scroll interception, accessibility and reduced motion |
| Copy diagram as SVG / PNG | Context action; proposed 2× PNG density; SVG includes required styles | Clipboard permissions, safe serialization and shared rasterization |
| Click-to-expand diagram | Full-screen/lightbox view, Escape/outside close, zoom/pan | Zoom primitive, focus trap/return; original 150 ms fade must respect reduced motion |
| Incremental re-render | Stable block identity/content hashes replace only changed blocks | Correct fallback on structural changes; preserve selections, Find marks, TOC and diagrams |
| Large document handling | Progressive Mermaid visibility, delayed loading indication and optional prose-only mode | Worker already ships; define measured thresholds rather than silently replacing the current 50 MiB cap |
| Emoji shortcodes | Convert recognized `:name:` outside code/Mermaid; preserve unknown codes | Review a local parser candidate such as `remark-emoji`; test accessibility and collisions |

The earlier large-file proposal mentioned a 5 MB soft threshold and loading
feedback after 500 ms. Retain these as benchmark inputs/product options, not
implemented limits or reasons to change the current read cap without a decision.
The [feedback question OP-17](#open-points) applies to all of these features.

### Platform integration and power-user tools

| Feature | Retained proposal | Boundary / acceptance |
|---|---|---|
| Command palette | Cmd/Ctrl+K; fuzzy Commands, Recent Files and Headings; arrows/Enter | Renderer-side, window-scoped; accessible focus behavior |
| Preferences panel | Expose existing settings | Typed persistence exists; UI and interaction spec are OP-13 |
| Custom CSS override | User-selected CSS after base Markdown styles, scoped to document | Explicitly trusted setting and dedicated resource design; never an author-controlled protocol escape |
| Font size controls | Increase/decrease/reset with menu + shortcuts; proposed 12–24 px, 2 px steps, 16 px default | Decide range/zoom/accessibility and persist through settings |
| macOS Quick Look | Finder preview without opening the main app; separate preview extension | Signing/extension target and renderer sharing; explicitly platform-specific |
| Copy rendered HTML selection | Context action with both HTML and text clipboard representations | Define image omission/inlining and disabled state without selection |
| Native recents / previews | Dock recents, Windows Jump Lists or Preview Pane | Additive integration; never replace shared app-menu recents |
| Proxy icon | macOS title breadcrumb / Reveal in Finder | [macOS proxy icon](#macos-proxy-icon) |

Quick Look's original `QLPreviewingController`/WKWebView sketch describes the
desired integration, not a guaranteed current implementation API. Validate the
appropriate supported extension API/toolchain when the feature is scheduled.

### Future scope

| Feature | Retained proposal | Prerequisite / decision |
|---|---|---|
| Self-contained HTML export | Inline required CSS, local images and sanitized diagram SVG | No external assets; define active-content and file-size policy |
| Export individual diagrams | Save SVG/PNG, proposed 2× raster density | Share safe serialization/rasterization with copy |
| Paste image | Explicit paste writes a bounded asset and inserts a relative link | Editor prerequisite is satisfied; destination naming, overwrite, undo and orphan cleanup remain |
| Diagram inspector | Node action reveals corresponding source definition | Reliable source mapping; generated SVG IDs alone are not a stable contract |
| Mermaid live-edit popover | Edit one diagram source region with preview and explicit save | Safe range-write/conflict/undo policy and dirty full-editor coordination |
| Presentation mode | Document dividers become slides; fullscreen, arrow/Space, Escape, counter | Resolve divider/frontmatter meaning and shortcut conflict OP-22 |
| Diff view | Compare two documents; prose/source changes and old/new diagrams, swap | Define diff granularity, file validation, read-only navigation and rendering cost |

## Planned keyboard shortcuts

Unimplemented bindings; shipped ones are declared in `app/src/menu_bar.rs`.
Use Cmd on macOS and Ctrl on Windows unless an explicitly native feature differs.

| Proposed shortcut | Action / open decision |
|---|---|
| Cmd/Ctrl+, | Preferences |
| Cmd/Ctrl+K | Command palette |
| Cmd/Ctrl++ / Cmd/Ctrl+- | Increase/decrease font size; verify keyboard layouts |
| Cmd/Ctrl+0 | Reset font size |
| Cmd/Ctrl+Shift+P | Original Presentation Mode candidate; reassignment remains OP-22 because of user expectations/conflicts |

## Open points

Retained IDs preserve references from earlier planning. They are decisions still
needed, not claims that related behavior is entirely absent.

| ID | Question | Needed before |
|---|---|---|
| OP-07 | What is the accepted wide-table overflow behavior, including narrow windows and zoom? | Layout acceptance |
| OP-08 | Define VoiceOver/NVDA, keyboard, reduced-motion and high-contrast acceptance. | Release |
| OP-09 | Keep `mailto:`/`tel:` inert or support a narrow reviewed scheme policy? Unsupported clicks are already default-prevented. | Link-policy change |
| OP-11 | Should external reload be silent, subtly indicated, or explicitly notified? | Reload UX refinement |
| OP-13 | Preferences panel UI/interaction design; typed settings/persistence already exist. | Exposing more settings |
| OP-15 | Choose measured performance budgets, corpora and automation per platform. | Published performance claims |
| OP-16 | Define meaningful diagram titles/descriptions, keyboard access and SVG semantics beyond the current generic image label. | Diagram interaction |
| OP-17 | Define loading/error/status patterns: toast, inline error, placeholder, spinner/skeleton and progress indicator. | New feedback components |
| OP-21 | Keep Quick Look macOS-only or invest separately in Windows preview? Linux is not currently validated. | Shell preview integration |
| OP-22 | Reassign/validate Presentation Mode shortcut, considering VS Code and OS/app expectations. | Presentation mode |
| OP-23 | Keep allowing a document's own `style` on `<span>`/`<pre>`, or strip it? Shiki colors don't depend on it (it runs after sanitizing); stripping blocks styled overlays but changes how existing documents look. | Sanitizer change |

## Deferred scope

These are not part of the current committed baseline. Retain the original
direction rather than mistaking a future idea for an approved implementation.

- **Alternative diagram engines:** PlantUML, Graphviz and D2 require a separate
  runtime/integration commitment; Mermaid remains the engine.
- **Multi-tab/window workspace model:** one active document and one independent
  explorer remain the product boundary, not a full IDE.
- **Cloud sync/collaboration:** offline-first is a deliberate constraint.
- **Cold-start file arguments:** a file path passed on the command line to a
  second instance is forwarded to the running one, but a first launch ignores
  it. Reading it needs a validated queued-open handoff and tests for which open
  wins at startup.
- **Remote Markdown preview:** an explicit HTTPS fetch into a read-only view with
  Save Local Copy and no local watcher. Not accepted core scope; it requires an
  origin, authentication, redirect, resource and privacy policy first.

## macOS proxy icon

> **Platform enhancement (macOS), not implemented.**

**Intent.** Expose the represented document in the title bar so native breadcrumb
navigation/Reveal in Finder is available in addition to the shared filename title.

**Implementation direction.** Extend the existing title integration with a
validated full path, call the platform's supported represented-file API under
`#[cfg(target_os = "macos")]`, and clear that association when the document closes.
Verify the API against the current Tauri/native stack rather than treating an old
pseudocode method name as an existing callable.

**Acceptance.** Correct file on open/Save As, no stale path on close, unchanged
dirty marker, Unicode/spaces, missing/deleted path handling, and no regression to
Windows title updates. Errors must not panic via `unwrap()` or silently pretend
the native association succeeded.
