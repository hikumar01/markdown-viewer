# Markdown Viewer — Architecture

A high-level guide for engineers joining the project: the main components, how
they work together, and why. Planned work is in the [backlog](backlog.md); the
details live in the code and its tests.

## Contents

- [System overview](#system-overview)
- [Key decisions](#key-decisions)
- [Document lifecycle](#document-lifecycle)
- [Folder browsing](#folder-browsing)
- [Rendering pipeline](#rendering-pipeline)
- [Security model](#security-model)
- [Native integration](#native-integration)
- [State and persistence](#state-and-persistence)
- [Testing strategy](#testing-strategy)

## System overview

```mermaid
flowchart TB
    subgraph WebView["OS WebView: TypeScript UI"]
        Doc["Document controller"]
        Explorer["Folder explorer"]
        Editor["Editor"]
        Preview["Preview"]
        Worker["Renderer worker"]
        Features["Navigation, search, theme, TOC"]
        Settings["Settings"]
        Doc --> Editor
        Doc --> Preview
        Doc --> Features
        Doc --> Settings
        Explorer --> Settings
        Preview --> Worker
    end
    subgraph Backend["Rust backend (Tauri)"]
        Shell["App shell: menus, launch routing, navigation guard"]
        Access["Access grants"]
        DocIO["Document I/O: reads, atomic saves, recovery journal"]
        Folders["Folder sessions: listing and name search"]
        Watch["File and folder watchers"]
        Images["Image protocol"]
    end
    Doc <-->|"typed commands and events"| DocIO
    Doc <-->|"menu state and actions"| Shell
    Explorer <-->|"session-scoped commands"| Folders
    Watch -->|"change events"| Doc
    Preview -->|"local images"| Images
    DocIO --> Access
    Folders --> Access
    Watch --> Access
    Images --> Access
    Backend --> OS["Local filesystem and native OS APIs"]
```

The UI runs in the OS WebView (WKWebView on macOS, WebView2 on Windows) and owns
UI state and rendering. Rust owns every filesystem and OS operation, exposed as
one narrow, typed command per operation; it sends events back for menu actions
and file changes. There is no Node.js at runtime: the UI is built ahead of time
and embedded in the app.

## Key decisions

| Decision | Why |
|---|---|
| Tauri v2: Rust backend and the OS WebView | Browser-grade rendering for Markdown and diagrams without bundling Chromium or Node; Rust is the single, reviewable boundary to the OS. Cost: two WebViews to test |
| remark/unified for Markdown | Structural transforms on a syntax tree rather than rewriting HTML strings; extensions plug in before sanitization |
| Shiki for code | VS Code-quality highlighting offline; both palettes are emitted, so a theme switch needs no re-highlight |
| Mermaid for diagrams | Many diagram types rendered locally to SVG, with no Java, server or executable |
| Viewer first | A focused reader beside an editor, not an IDE: one document, an independent folder explorer, optional editing, fully offline |
| Shared baseline across platforms | Platform extras are additive; neither OS silently loses core behavior |
| Access grants in Rust | Content in the WebView cannot name an arbitrary path; only native user actions grant access |
| One typed command per write | Each validates its own path, size and conflicts; the UI gets no generic file access |
| One preview for viewing and editing | Edits render exactly as a fresh load does |
| Menus owned by Rust | Every item's enable and check rule lives in one place; the UI only reports facts. Items grey out rather than hide, so shortcuts stay discoverable |
| Async native work | Dialogs and menu rebuilds never block the main thread, which would deadlock |
| Explicit saves | Save, Don't Save or Cancel when leaving; the app writes only when asked, and a crash journal protects unsaved edits |
| Heading-anchored reading positions | Images and diagrams change height after load; a heading moves with its content |
| Release builds optimized for size | A smaller download; the Rust side mostly does file I/O, so speed matters less there. Only the two code themes in use are shipped |
| Full gate on every commit | A pre-commit hook runs every suite, so a failing change is caught before it reaches history |
| PDF through the OS print dialog | The WebView already lays out the document; its print dialog saves vector PDF on both platforms, with no PDF library to ship or secure. Paper is light, whatever the screen theme |

## Document lifecycle

```mermaid
sequenceDiagram
    actor User
    participant UI as Document controller
    participant Rust as Document I/O
    participant View as Preview
    User->>UI: Open a file
    UI->>User: If unsaved, ask Save, Don't Save or Cancel
    UI->>Rust: Read the path
    Rust->>Rust: Check the access grant or folder session
    opt Unfamiliar path
        Rust->>User: Native "Open File?" confirmation
    end
    Rust->>Rust: Check size and encoding
    Rust-->>UI: Canonical path, kind and text
    UI->>UI: Drop results of superseded requests
    UI->>View: Render Markdown or show plain text
    UI->>Rust: Watch the file, update menus and title
    UI->>UI: Record recents, history and reading position
```

- **Documents** are Markdown or plain text, chosen by extension: UTF-8 only, up
  to 50 MiB, binary content rejected. Plain text is shown literally, never as
  HTML.
- **Saving** replaces the file atomically, so a crash leaves the previous
  version, and keeps permissions and attributes. Where a replacement would
  change the file's identity (hard links, another owner), the folder is not
  writable or the rename is refused (a file held open on Windows), it writes in
  place instead, and a crash mid-save can leave that file incomplete. Each save
  checks that the file still holds the version last read and asks before
  overwriting another program's change. Save As writes only to the path the
  native dialog returned.
- **Unsaved edits.** Closing, opening another document, Back/Forward and
  quitting ask Save, Don't Save or Cancel. A journal in the app data folder
  holds unsaved edits, so the next launch can restore them after a crash.
- **Races.** Every async result is matched to the request that started it; a
  stale result never replaces a newer document.
- **Startup** reopens the file the OS launched with, or else the last document,
  but never a folder.

## Folder browsing

The explorer is independent of the open document, so browsing never closes it.
Opening a folder closes a document outside it, and closing a folder closes a
document inside it, after the unsaved-changes prompt.

```mermaid
flowchart TD
    Path["Path from the explorer"] --> Session{"Current folder session?"}
    Session -->|No| Reject["Error"]
    Session -->|Yes| Inside{"Inside the folder after resolving links?"}
    Inside -->|No| Disabled["Disabled entry or access error"]
    Inside -->|Yes| Read["List the directory or open the document"]
```

- Rust lists directories in pages, folders first and hidden entries included,
  without reading contents; the UI mounts only the visible rows.
- Symlinks inside the folder work; broken, outside and cyclic links show as
  disabled.
- Name search runs in the background, is cancellable and stops at 500 results.
  It is not a content index.
- A folder watcher refreshes loaded directories, and expansion state is
  remembered for each recent folder.
- Standalone opens have global file recents; browsing has bounded per-folder
  history, shown beneath each recent folder in the native menu. Choosing one
  opens only the document, without switching the explorer. Reloads, navigation
  history and restoration do not promote recents.

## Rendering pipeline

```mermaid
flowchart LR
    Source["Markdown"] --> Parse["Parse with GitHub extensions"]
    Parse --> Ext["Enabled syntax extensions"]
    Ext --> Tree["HTML tree, including inline HTML"]
    Tree --> Prepare["Extract diagrams, resolve images, heading ids"]
    Prepare --> Sanitize["Sanitize the tree"]
    Sanitize --> Highlight["Highlight code"]
    Highlight --> Final["Sanitize the final HTML"]
    Final --> DOM["Preview"]
    DOM --> Diagrams["Mermaid SVG with its own sanitizer"]
    Diagrams --> Enhance["TOC, Find and copy buttons"]
```

- Parsing and highlighting run in a worker, so large documents don't freeze the
  UI.
- Inline HTML joins the syntax tree before sanitization and gets the same
  treatment as Markdown. A second sanitizer checks the final HTML before it
  reaches the page.
- Diagrams render after layout. Their SVG has a separate sanitizer that allows
  only in-page links and drops animations that could change a link; a broken
  diagram shows its error and source instead.
- A new syntax plugin must run in the worker and before sanitization, with
  tests.

## Security model

The WebView renders untrusted content in the same page as the app's code, so
Rust treats every path or URL from the UI as untrusted. The app makes no
network requests of its own, but it is not an OS sandbox: it runs as the user.

```mermaid
flowchart LR
    subgraph Untrusted["Untrusted input"]
        Content["Markdown, HTML and SVG"]
        Links["Deep links"]
        UIPaths["Paths from the UI"]
    end
    subgraph Trusted["Trusted native sources"]
        Pickers["Native dialogs"]
        OSOpen["Finder, Explorer, CLI"]
        Drops["Drag and drop"]
    end
    Content --> Sanitizers["Sanitizers and CSP"]
    Content --> NavGuard["Navigation guard"]
    Links --> Confirm["Native confirmation"]
    UIPaths --> Grants{"Access grant?"}
    Pickers --> Store["Grant store"]
    OSOpen --> Store
    Drops --> Store
    Confirm --> Store
    Store --> Grants
    Grants -->|Yes| FS["Filesystem operation"]
    Grants -->|No| Confirm
```

### Access grants

- Only native flows grant access: open and save dialogs, OS opens, drag and
  drop, and a confirmed prompt.
- Reading, saving, watching and listing need a grant or an open folder session.
  Anything else asks natively, and a decline is remembered for the session.
- A Markdown link to a file in the current document's folder opens without
  asking only if the file also resolves there, so a symlink to an outside file
  still asks.
- Grants persist as a capped list in the app data folder so recents keep
  working; Maintenance can forget them. They are checked by path, so
  concurrent rename races remain a [known gap](backlog.md#security-regression-tests).
- Recent-menu payloads are bounded and folder entries must be syntactically
  beneath their root. This is presentation validation, not authorization:
  selecting a recent file still uses the normal document access checks.

### Content and navigation

- HTML passes two sanitizers and diagrams a third. The CSP is a second layer,
  not a replacement.
- The production CSP allows only the app's own scripts, no remote origins, and
  WebAssembly for highlighting without JavaScript eval. Development uses a
  looser CSP, so test CSP changes on a packaged build.
- Links never navigate the app: in-page links scroll, Markdown links open
  through the access checks, and validated web links open in the browser. A
  native navigation guard cancels anything else.
- Deep links are validated and always confirmed with the decoded path.

### Local images

```mermaid
flowchart TD
    Req["Image request"] --> Frame{"Loaded as a page or frame?"}
    Frame -->|Yes| Deny["Refused"]
    Frame -->|No| Scope{"Inside the current document's folder?"}
    Scope -->|No| Deny
    Scope -->|Yes| Kind{"An image file?"}
    Kind -->|No| Deny
    Kind -->|Yes| OK["Served with a restrictive CSP"]
```

Images never load from file URLs. A custom protocol serves only image files
under the current document's folder, up to 50 MiB, with headers that stop them
running script. A symlink may point to an image elsewhere; that is accepted
because the image is only displayed.

### Data protection

There is no telemetry, cloud sync or remote rendering. Paths, preferences,
reading positions, grants and the recovery journal stay on the machine,
unencrypted; Maintenance clears them. The 50 MiB cap limits file size, not
rendering cost.

### Dependency advisories

Classify each audit finding by package, locked version, dependency chain,
target platform and kind (vulnerability, unmaintained notice or dev-only).
Results are point-in-time, so recheck after upgrades. Prefer compatible upstream
updates to forced transitive overrides.

## Native integration

- **Menus.** Rust declares every item and its rule. The UI reports what is
  open, unsaved or focused, and Rust enables, disables and checks items. The
  unsaved state also guards quitting.
- **Open Recent** lists ten files and five folders. A click on a stale menu
  never opens the wrong entry, and every click still passes the access checks.
- **File watching.** Editors save by renaming a new file over the old one, so a
  rename or removal counts as a change while the path still holds a file.
  Reloads are debounced, keep the scroll position and never overwrite unsaved
  edits.
- **Theme.** System, Light or Dark. The theme applies before first paint; code
  and diagrams switch through CSS, so nothing re-renders: diagrams render light
  and are inverted on screen in dark mode.
- **Reading positions.** The last 100 documents remember the nearest heading,
  restored after navigation and restarts.
- **Navigation, TOC and Find.** Back and Forward are in memory. The TOC
  highlights the heading in view. Find searches rendered text, not diagrams.
- **Print.** File → Print opens the OS dialog, which also saves as PDF. It
  prints the preview alone, unsaved edits included, always in light colours.
  It waits up to 10 s for images.
- **Maintenance** offers four bounded resets: Clear Recent Items, Reset
  Preferences, Forget Granted Locations and Reset All App Data.

How a file event is handled:

```mermaid
flowchart TD
    OS["File event"] --> Kind{"Event kind"}
    Kind -->|Rename or remove| Exists{"Path still a file?"}
    Exists -->|Yes| Changed["Changed"]
    Exists -->|No| Deleted["Deleted"]
    Kind -->|Write or create| Changed
    Changed --> Clean{"No unsaved edits?"}
    Clean -->|Yes| Reload["Reload after a short debounce"]
    Clean -->|No| Keep["Keep the edits"]
    Deleted --> Recover["Keep any edits for Save As"]
```

## State and persistence

| Where | What |
|---|---|
| UI memory | Open document, unsaved text, edit mode, history, explorer tree |
| Rust memory | Folder session, watchers, menu state, Open Recent items, session declines |
| WebView storage | Theme, TOC, recents, last document, explorer state, reading positions |
| App data folder | Access grants, unsaved-edits journal, window bounds |

Settings tolerate malformed or older formats and fall back to defaults.
Folder histories share explorer persistence, disappear when their recent root
is evicted, and are cleared together across all folders. Pending opens and menu
updates cannot restore cleared history. Missing-file cleanup is on use and
requires a missing leaf in an available parent; other read failures retain history.

## Testing strategy

The [Verify](../README.md#verify) gate, which a pre-commit hook runs on every
commit, runs three suites:

| Suite | Covers |
|---|---|
| Rust unit tests | Reading and classifying documents and missing-file errors, atomic saves and conflicts, recovery journal, folder listing, search and symlinks, access grants, image protocol, URL and deep-link checks, navigation guard, menu rules and bounded recent-menu actions, file-event classification |
| UI tests (Vitest) | Document lifecycle and unsaved-changes prompts, explorer, settings, rendering and sanitizers, links, history, TOC, Find, theme, printing, standalone/folder recents and cross-folder opens, clearing and async races, reading positions, menu-state reporting |
| Python tests | Setup script: platform checks, pinned versions, locked installs, failures, enabling the pre-commit hook; the hook's step order |

The suites stub the WebView, native dialogs, menus and OS file events, and the
symlink tests run only on Unix. The production CSP, real file events, Windows
links and network paths, accessibility and packaging need a packaged build on
macOS and Windows; open gaps are in the
[backlog](backlog.md#security-regression-tests).

Each bug fix gets a regression test that fails without it. Tests are hermetic:
temporary fixtures, deterministic async work, no network and no real installs.
