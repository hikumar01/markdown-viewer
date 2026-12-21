//! The native menu bar, declared in one place.
//!
//! Each item is a `Spec` whose rules derive enabled/checked state from `Facts`;
//! `layout` places specs per platform and `apply` re-evaluates them on change.
//! A new frontend fact goes in `ShellReport`, `ui/shellReport.ts` and
//! `ui/__tests__/fixtures/shell-report.json`.
//!
//! Inapplicable items are disabled, not hidden: menus keep their shape, and on
//! macOS Cmd+X/C/V only reach text fields while those items exist.

use std::sync::{Mutex, MutexGuard};

use serde::Deserialize;
use tauri::menu::{
    AboutMetadata, CheckMenuItem, Menu, MenuItem, MenuItemKind, PredefinedMenuItem, Submenu,
};
use tauri::{AppHandle, Emitter, Manager, Wry};

use crate::APP_NAME;
use crate::commands::menu::{
    RecentAction, RecentFolder, RecentPaths, folder_relative_path, recent_label,
};

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    #[default]
    System,
    Light,
    Dark,
}

impl Theme {
    fn as_str(self) -> &'static str {
        match self {
            Self::System => "system",
            Self::Light => "light",
            Self::Dark => "dark",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum DocumentKind {
    Markdown,
    Text,
}

/// Sent by `sync_shell`. All fields are required and unknown ones rejected, so
/// Rust and the frontend cannot drift apart silently.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShellReport {
    // deserialize_with makes the Option required: `null`, not missing.
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub document: Option<DocumentKind>,
    /// Also makes quitting ask first.
    pub dirty: bool,
    pub edit_mode: bool,
    pub can_back: bool,
    pub can_forward: bool,
    pub has_folder: bool,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub folder_path: Option<String>,
    pub explorer_shown: bool,
    pub toc_visible: bool,
    pub theme: Theme,
    /// A text field has keyboard focus: the editor, Find, or explorer search.
    pub typing: bool,
}

/// Rule inputs: the frontend's report plus Rust-side window state.
#[derive(Clone, Debug, Default)]
pub struct Facts {
    pub report: ShellReport,
    /// Hidden (macOS close) or minimized windows disable document commands.
    pub window_shown: bool,
    /// False while a native dialog (or another app) has focus.
    pub window_focused: bool,
    pub has_recents: bool,
}

impl Facts {
    fn document(&self) -> Option<DocumentKind> {
        self.report.document.filter(|_| self.window_shown)
    }

    fn has_document(&self) -> bool {
        self.document().is_some()
    }

    fn has_folder(&self) -> bool {
        self.window_shown && self.report.has_folder
    }

    /// Includes a focused native dialog's text fields (Open, Save As).
    fn can_edit_text(&self) -> bool {
        self.window_shown && (self.report.typing || !self.window_focused)
    }

    /// Copy and Select All also work on the document being read.
    fn can_select_text(&self) -> bool {
        self.can_edit_text() || self.has_document()
    }
}

/// Only muda's predefined items reach webview text fields on macOS, and they
/// can't be disabled, so a disabled one is swapped for a look-alike plain item.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TextCommand {
    Undo,
    Redo,
    Cut,
    Copy,
    Paste,
    SelectAll,
}

impl TextCommand {
    fn predefined(self, app: &AppHandle) -> tauri::Result<PredefinedMenuItem<Wry>> {
        match self {
            Self::Undo => PredefinedMenuItem::undo(app, None),
            Self::Redo => PredefinedMenuItem::redo(app, None),
            Self::Cut => PredefinedMenuItem::cut(app, None),
            Self::Copy => PredefinedMenuItem::copy(app, None),
            Self::Paste => PredefinedMenuItem::paste(app, None),
            Self::SelectAll => PredefinedMenuItem::select_all(app, None),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Action {
    Emit(&'static str),
    /// Shows the window first, since the command opens UI or asks first.
    ShowAndEmit(&'static str),
    SetTheme(Theme),
    /// Handled natively by the focused text field.
    Text(TextCommand),
    #[cfg(debug_assertions)]
    DevTools,
}

pub struct Spec {
    pub id: &'static str,
    label: &'static str,
    shortcut: Option<&'static str>,
    action: Action,
    enabled: fn(&Facts) -> bool,
    /// Makes it a check item.
    checked: Option<fn(&Facts) -> bool>,
}

static OPEN_FILE: Spec = Spec {
    id: "open-file",
    label: "Open File…",
    shortcut: Some("CmdOrCtrl+O"),
    action: Action::ShowAndEmit("menu-open-file"),
    enabled: |_| true,
    checked: None,
};
static OPEN_FOLDER: Spec = Spec {
    id: "open-folder",
    label: "Open Folder…",
    shortcut: Some("CmdOrCtrl+Shift+O"),
    action: Action::ShowAndEmit("open-folder"),
    enabled: |_| true,
    checked: None,
};
static SAVE: Spec = Spec {
    id: "save-file",
    label: "Save",
    shortcut: Some("CmdOrCtrl+S"),
    action: Action::Emit("menu-save"),
    enabled: |f| f.has_document() && f.report.dirty,
    checked: None,
};
// Enabled even when clean, to write a copy elsewhere.
static SAVE_AS: Spec = Spec {
    id: "save-as-file",
    label: "Save As…",
    shortcut: Some("CmdOrCtrl+Shift+S"),
    action: Action::Emit("menu-save-as"),
    enabled: Facts::has_document,
    checked: None,
};
static CLOSE_FILE: Spec = Spec {
    id: "close-file",
    label: "Close File",
    shortcut: Some("CmdOrCtrl+W"),
    action: Action::Emit("close-file"),
    enabled: Facts::has_document,
    checked: None,
};
static CLOSE_FOLDER: Spec = Spec {
    id: "close-folder",
    label: "Close Folder",
    shortcut: Some("CmdOrCtrl+Shift+W"),
    action: Action::Emit("close-folder"),
    enabled: Facts::has_folder,
    checked: None,
};
// Off while the print sheet (or any dialog) has focus, so it can't open twice.
static PRINT: Spec = Spec {
    id: "print-file",
    label: "Print…",
    shortcut: Some("CmdOrCtrl+P"),
    action: Action::Emit("menu-print"),
    enabled: |f| f.has_document() && f.window_focused,
    checked: None,
};

// All but Clear Recent Items confirm in the frontend, hence ShowAndEmit.
static CLEAR_RECENT_ITEMS: Spec = Spec {
    id: "clear-recent-items",
    label: "Clear Recent Items",
    shortcut: None,
    action: Action::Emit("clear-recent"),
    enabled: |f| f.has_recents,
    checked: None,
};
static RESET_PREFERENCES: Spec = Spec {
    id: "reset-preferences",
    label: "Reset Preferences…",
    shortcut: None,
    action: Action::ShowAndEmit("reset-preferences"),
    enabled: |_| true,
    checked: None,
};
static FORGET_GRANTS: Spec = Spec {
    id: "forget-grants",
    label: "Forget Granted Locations…",
    shortcut: None,
    action: Action::ShowAndEmit("forget-grants"),
    enabled: |_| true,
    checked: None,
};
static RESET_APP_DATA: Spec = Spec {
    id: "reset-app-data",
    label: "Reset All App Data…",
    shortcut: None,
    action: Action::ShowAndEmit("reset-app-data"),
    enabled: |_| true,
    checked: None,
};

// Labels and shortcuts match muda's predefined items, so a swap is invisible.
static UNDO: Spec = Spec {
    id: "undo",
    label: "Undo",
    shortcut: Some("CmdOrCtrl+Z"),
    action: Action::Text(TextCommand::Undo),
    enabled: Facts::can_edit_text,
    checked: None,
};
static REDO: Spec = Spec {
    id: "redo",
    label: "Redo",
    shortcut: Some(if cfg!(target_os = "macos") {
        "CmdOrCtrl+Shift+Z"
    } else {
        "CmdOrCtrl+Y"
    }),
    action: Action::Text(TextCommand::Redo),
    enabled: Facts::can_edit_text,
    checked: None,
};
static CUT: Spec = Spec {
    id: "cut",
    label: "Cu&t",
    shortcut: Some("CmdOrCtrl+X"),
    action: Action::Text(TextCommand::Cut),
    enabled: Facts::can_edit_text,
    checked: None,
};
static COPY: Spec = Spec {
    id: "copy",
    label: "&Copy",
    shortcut: Some("CmdOrCtrl+C"),
    action: Action::Text(TextCommand::Copy),
    enabled: Facts::can_select_text,
    checked: None,
};
static PASTE: Spec = Spec {
    id: "paste",
    label: "&Paste",
    shortcut: Some("CmdOrCtrl+V"),
    action: Action::Text(TextCommand::Paste),
    enabled: Facts::can_edit_text,
    checked: None,
};
static SELECT_ALL: Spec = Spec {
    id: "select-all",
    label: "Select &All",
    shortcut: Some("CmdOrCtrl+A"),
    action: Action::Text(TextCommand::SelectAll),
    enabled: Facts::can_select_text,
    checked: None,
};
static FIND: Spec = Spec {
    id: "find-in-doc",
    label: "Find in Document…",
    shortcut: Some("CmdOrCtrl+F"),
    action: Action::Emit("find-in-doc"),
    enabled: Facts::has_document,
    checked: None,
};

static BACK: Spec = Spec {
    id: "nav-back",
    label: "Back",
    shortcut: Some("CmdOrCtrl+["),
    action: Action::Emit("nav-back"),
    enabled: |f| f.window_shown && f.report.can_back,
    checked: None,
};
static FORWARD: Spec = Spec {
    id: "nav-forward",
    label: "Forward",
    shortcut: Some("CmdOrCtrl+]"),
    action: Action::Emit("nav-forward"),
    enabled: |f| f.window_shown && f.report.can_forward,
    checked: None,
};

static EDIT_MODE: Spec = Spec {
    id: "edit-mode",
    label: "Edit Mode",
    shortcut: Some("CmdOrCtrl+E"),
    action: Action::Emit("toggle-edit"),
    enabled: Facts::has_document,
    checked: Some(|f| f.report.edit_mode),
};
// Checked follows the saved preference; only Markdown has a TOC.
static TOC: Spec = Spec {
    id: "toc-toggle",
    label: "Table of Contents",
    shortcut: Some("CmdOrCtrl+Shift+T"),
    action: Action::Emit("toc-toggle"),
    enabled: |f| f.document() == Some(DocumentKind::Markdown),
    checked: Some(|f| f.report.toc_visible),
};
static EXPLORER: Spec = Spec {
    id: "explorer-toggle",
    label: "Folder Explorer",
    shortcut: Some("CmdOrCtrl+Shift+E"),
    action: Action::Emit("explorer-toggle"),
    enabled: Facts::has_folder,
    checked: Some(|f| f.report.has_folder && f.report.explorer_shown),
};
static THEME_SYSTEM: Spec = Spec {
    id: "theme-system",
    label: "System",
    shortcut: None,
    action: Action::SetTheme(Theme::System),
    enabled: |_| true,
    checked: Some(|f| f.report.theme == Theme::System),
};
static THEME_LIGHT: Spec = Spec {
    id: "theme-light",
    label: "Light",
    shortcut: None,
    action: Action::SetTheme(Theme::Light),
    enabled: |_| true,
    checked: Some(|f| f.report.theme == Theme::Light),
};
static THEME_DARK: Spec = Spec {
    id: "theme-dark",
    label: "Dark",
    shortcut: None,
    action: Action::SetTheme(Theme::Dark),
    enabled: |_| true,
    checked: Some(|f| f.report.theme == Theme::Dark),
};
// Each platform's usual browser devtools shortcut.
#[cfg(debug_assertions)]
static DEVTOOLS: Spec = Spec {
    id: "devtools",
    label: "Developer Tools",
    shortcut: Some(if cfg!(target_os = "macos") {
        "Cmd+Alt+I"
    } else {
        "Ctrl+Shift+I"
    }),
    action: Action::DevTools,
    enabled: |_| true,
    checked: None,
};

/// macOS-only system items.
#[derive(Clone, Copy, Debug)]
enum Native {
    About,
    Services,
    Hide,
    HideOthers,
    ShowAll,
    Quit,
    Fullscreen,
    Minimize,
    BringAllToFront,
}

impl Native {
    fn create(self, app: &AppHandle) -> tauri::Result<PredefinedMenuItem<Wry>> {
        match self {
            Self::About => {
                PredefinedMenuItem::about(app, Some(&format!("About {APP_NAME}")), about_metadata())
            }
            Self::Services => PredefinedMenuItem::services(app, None),
            Self::Hide => PredefinedMenuItem::hide(app, Some(&format!("Hide {APP_NAME}"))),
            Self::HideOthers => PredefinedMenuItem::hide_others(app, None),
            Self::ShowAll => PredefinedMenuItem::show_all(app, None),
            Self::Quit => PredefinedMenuItem::quit(app, Some(&format!("Quit {APP_NAME}"))),
            Self::Fullscreen => PredefinedMenuItem::fullscreen(app, None),
            Self::Minimize => PredefinedMenuItem::minimize(app, None),
            Self::BringAllToFront => PredefinedMenuItem::bring_all_to_front(app, None),
        }
    }
}

/// Set by build.rs; `None` outside a git checkout.
const BUILD_COMMIT: Option<&str> = option_env!("MARKDOWNVIEWER_COMMIT");

/// About reads "Version 0.1.0 (a1b2c3d)"; without a commit macOS falls back to
/// `CFBundleVersion`, which Tauri sets to the version.
fn about_metadata() -> Option<AboutMetadata<'static>> {
    BUILD_COMMIT.map(|commit| AboutMetadata {
        short_version: Some(commit.to_owned()),
        ..AboutMetadata::default()
    })
}

enum Entry {
    Item(&'static Spec),
    Separator,
    Native(Native),
    Submenu(&'static str, Vec<Entry>),
    /// Contents are rebuilt by `sync_recent_menu`.
    OpenRecent,
}

/// Top-level menus for this platform.
fn layout() -> Vec<(&'static str, Vec<Entry>)> {
    use Entry::{Item, Native as N, OpenRecent, Separator, Submenu};
    let maintenance = Submenu(
        "Maintenance",
        vec![
            Item(&CLEAR_RECENT_ITEMS),
            Item(&RESET_PREFERENCES),
            Item(&FORGET_GRANTS),
            Separator,
            Item(&RESET_APP_DATA),
        ],
    );
    let mut file = vec![
        Item(&OPEN_FILE),
        Item(&OPEN_FOLDER),
        Separator,
        OpenRecent,
        Separator,
        Item(&SAVE),
        Item(&SAVE_AS),
        Separator,
        Item(&PRINT),
        Separator,
        Item(&CLOSE_FILE),
        Item(&CLOSE_FOLDER),
    ];
    let edit = vec![
        Item(&UNDO),
        Item(&REDO),
        Separator,
        Item(&CUT),
        Item(&COPY),
        Item(&PASTE),
        Item(&SELECT_ALL),
        Separator,
        Item(&FIND),
    ];
    let go = vec![Item(&BACK), Item(&FORWARD)];
    let mut view = vec![
        Item(&EDIT_MODE),
        Item(&TOC),
        Item(&EXPLORER),
        Separator,
        Submenu(
            "Theme",
            vec![Item(&THEME_SYSTEM), Item(&THEME_LIGHT), Item(&THEME_DARK)],
        ),
    ];
    #[cfg(debug_assertions)]
    view.extend([Separator, Item(&DEVTOOLS)]);

    if cfg!(target_os = "macos") {
        view.splice(0..0, [N(Native::Fullscreen), Separator]);
        let app_menu = vec![
            N(Native::About),
            Separator,
            maintenance,
            Separator,
            N(Native::Services),
            Separator,
            N(Native::Hide),
            N(Native::HideOthers),
            N(Native::ShowAll),
            Separator,
            N(Native::Quit),
        ];
        let window = vec![N(Native::Minimize), Separator, N(Native::BringAllToFront)];
        vec![
            (APP_NAME, app_menu),
            ("File", file),
            ("Edit", edit),
            ("Go", go),
            ("View", view),
            ("Window", window),
        ]
    } else {
        file.extend([Separator, maintenance]);
        vec![("File", file), ("Edit", edit), ("Go", go), ("View", view)]
    }
}

/// Specs in this platform's layout, in menu order.
fn specs() -> Vec<&'static Spec> {
    fn walk(entries: &[Entry], out: &mut Vec<&'static Spec>) {
        for entry in entries {
            match entry {
                Entry::Item(spec) => out.push(spec),
                Entry::Submenu(_, children) => walk(children, out),
                _ => {}
            }
        }
    }
    let mut out = Vec::new();
    for (_, entries) in layout() {
        walk(&entries, &mut out);
    }
    out
}

/// An item as created in the menu.
struct Built {
    spec: &'static Spec,
    item: MenuItemKind<Wry>,
    parent: Submenu<Wry>,
    /// Text commands: the item swapped in when the rule's result changes.
    swap: Option<MenuItemKind<Wry>>,
}

impl Built {
    fn apply(&mut self, facts: &Facts) -> tauri::Result<()> {
        let enabled = (self.spec.enabled)(facts);
        if matches!(self.spec.action, Action::Text(_)) {
            let live = matches!(self.item, MenuItemKind::Predefined(_));
            if live != enabled
                && let Some(swap) = self.swap.take()
            {
                let id = self.item.id().clone();
                let position = self
                    .parent
                    .items()?
                    .iter()
                    .position(|item| item.id() == &id);
                if let Some(position) = position {
                    self.parent.remove_at(position)?;
                    self.parent.insert(&swap, position)?;
                    self.swap = Some(std::mem::replace(&mut self.item, swap));
                } else {
                    self.swap = Some(swap);
                }
            }
            return Ok(());
        }
        match &self.item {
            MenuItemKind::Check(item) => {
                item.set_enabled(enabled)?;
                if let Some(checked) = self.spec.checked {
                    item.set_checked(checked(facts))?;
                }
            }
            MenuItemKind::MenuItem(item) => item.set_enabled(enabled)?,
            _ => {}
        }
        Ok(())
    }
}

#[derive(Default)]
pub struct ShellState {
    report: Mutex<ShellReport>,
    items: Mutex<Vec<Built>>,
    recent_folders: Mutex<Vec<(String, MenuItem<Wry>)>>,
}

fn can_open_recent_folder(report: &ShellReport, path: &str) -> bool {
    !report.has_folder || report.folder_path.as_deref() != Some(path)
}

/// Called off the main thread: native menu operations dispatch there.
pub fn rebuild_recents(
    app: &AppHandle,
    files: &[String],
    folders: &[RecentFolder],
    generation: u64,
) -> tauri::Result<()> {
    // menu.get() doesn't reliably find nested submenus, so walk the top level.
    let menu = app
        .menu()
        .ok_or_else(|| tauri::Error::AssetNotFound("App menu".into()))?;
    let mut found = None;
    'search: for top in menu.items()? {
        if let MenuItemKind::Submenu(top) = top {
            for child in top.items()? {
                if let MenuItemKind::Submenu(sub) = child
                    && sub.id().as_ref() == "recent-files-sub"
                {
                    found = Some(sub);
                    break 'search;
                }
            }
        }
    }
    let sub = found.ok_or_else(|| tauri::Error::AssetNotFound("Open Recent menu".into()))?;
    for _ in 0..sub.items()?.len() {
        sub.remove_at(0)?;
    }
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .and_then(|home| home.into_string().ok());
    let heading = |label: &str, id: &str| -> tauri::Result<()> {
        sub.append(&MenuItem::with_id(
            app,
            format!("rfh-{generation}-{id}"),
            label,
            false,
            None::<&str>,
        )?)
    };
    if !files.is_empty() {
        heading("Recent Files", "files")?;
        for (index, path) in files.iter().enumerate() {
            sub.append(&MenuItem::with_id(
                app,
                format!("rf-{generation}-{index}"),
                recent_label(path, home.as_deref()),
                true,
                None::<&str>,
            )?)?;
        }
        sub.append(&PredefinedMenuItem::separator(app)?)?;
    }
    let mut open_folders = Vec::new();
    let mut file_index = 0;
    if !folders.is_empty() {
        heading("Recent Folders", "folders")?;
        for (index, folder) in folders.iter().enumerate() {
            let folder_sub = Submenu::with_id(
                app,
                format!("rds-{generation}-{index}"),
                recent_label(&folder.path, home.as_deref()),
                true,
            )?;
            let open = MenuItem::with_id(
                app,
                format!("rd-{generation}-{index}"),
                "Open Folder",
                true,
                None::<&str>,
            )?;
            folder_sub.append(&open)?;
            open_folders.push((folder.path.clone(), open));
            if !folder.files.is_empty() {
                folder_sub.append(&PredefinedMenuItem::separator(app)?)?;
                for path in &folder.files {
                    let label = folder_relative_path(&folder.path, path)
                        .ok_or_else(|| tauri::Error::AssetNotFound("Recent file path".into()))?;
                    folder_sub.append(&MenuItem::with_id(
                        app,
                        format!("rff-{generation}-{file_index}"),
                        label,
                        true,
                        None::<&str>,
                    )?)?;
                    file_index += 1;
                }
            }
            sub.append(&folder_sub)?;
        }
        sub.append(&PredefinedMenuItem::separator(app)?)?;
    }
    let has_items = !files.is_empty() || !folders.is_empty();
    if !has_items {
        heading("No Recent Items", "empty")?;
        sub.append(&PredefinedMenuItem::separator(app)?)?;
    }
    sub.append(&MenuItem::with_id(
        app,
        format!("rfc-{generation}"),
        CLEAR_RECENT_ITEMS.label,
        has_items,
        None::<&str>,
    )?)?;
    let old = std::mem::replace(
        &mut *lock(&app.state::<ShellState>().recent_folders),
        open_folders,
    );
    // Dropping native menu handles can dispatch to the main thread too.
    drop(old);
    Ok(())
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|p| p.into_inner())
}

impl ShellState {
    pub fn set_report(&self, report: ShellReport) {
        *lock(&self.report) = report;
    }

    pub fn has_unsaved_changes(&self) -> bool {
        lock(&self.report).dirty
    }

    pub fn discard_unsaved_changes(&self) {
        lock(&self.report).dirty = false;
    }
}

pub fn build(app: &AppHandle) -> tauri::Result<()> {
    fn append(
        app: &AppHandle,
        parent: &Submenu<Wry>,
        entries: &[Entry],
        built: &mut Vec<Built>,
    ) -> tauri::Result<()> {
        for entry in entries {
            match entry {
                Entry::Item(spec) => {
                    // Everything starts disabled; apply() sets the real state.
                    let item = if spec.checked.is_some() {
                        MenuItemKind::Check(CheckMenuItem::with_id(
                            app,
                            spec.id,
                            spec.label,
                            false,
                            false,
                            spec.shortcut,
                        )?)
                    } else {
                        MenuItemKind::MenuItem(MenuItem::with_id(
                            app,
                            spec.id,
                            spec.label,
                            false,
                            spec.shortcut,
                        )?)
                    };
                    let swap = match spec.action {
                        Action::Text(command) => {
                            Some(MenuItemKind::Predefined(command.predefined(app)?))
                        }
                        _ => None,
                    };
                    parent.append(&item)?;
                    built.push(Built {
                        spec,
                        item,
                        parent: parent.clone(),
                        swap,
                    });
                }
                Entry::Separator => parent.append(&PredefinedMenuItem::separator(app)?)?,
                Entry::Native(native) => parent.append(&native.create(app)?)?,
                Entry::Submenu(title, children) => {
                    let submenu = Submenu::new(app, *title, true)?;
                    append(app, &submenu, children, built)?;
                    parent.append(&submenu)?;
                }
                Entry::OpenRecent => {
                    let submenu = Submenu::with_id(app, "recent-files-sub", "Open Recent", true)?;
                    submenu.append_items(&[
                        &MenuItem::with_id(
                            app,
                            "recent-empty",
                            "No Recent Items",
                            false,
                            None::<&str>,
                        )?,
                        &PredefinedMenuItem::separator(app)?,
                        &MenuItem::with_id(
                            app,
                            "recent-clear",
                            "Clear Recent Items",
                            false,
                            None::<&str>,
                        )?,
                    ])?;
                    parent.append(&submenu)?;
                }
            }
        }
        Ok(())
    }

    let menu = Menu::new(app)?;
    let mut built = Vec::new();
    for (title, entries) in layout() {
        let submenu = Submenu::new(app, title, true)?;
        append(app, &submenu, &entries, &mut built)?;
        menu.append(&submenu)?;
    }
    app.set_menu(menu)?;
    *lock(&app.state::<ShellState>().items) = built;
    apply(app);
    Ok(())
}

/// Re-evaluates every rule. Call on the main thread (sync commands, menu clicks
/// and window events run there) whenever a fact changes.
pub fn apply(app: &AppHandle) {
    let state = app.state::<ShellState>();
    let window = app.get_webview_window("main");
    let facts = Facts {
        report: lock(&state.report).clone(),
        window_shown: window
            .as_ref()
            .is_some_and(|w| w.is_visible().unwrap_or(true) && !w.is_minimized().unwrap_or(false)),
        window_focused: window
            .as_ref()
            .is_some_and(|w| w.is_focused().unwrap_or(true)),
        has_recents: app.state::<RecentPaths>().has_items(),
    };
    for built in lock(&state.items).iter_mut() {
        if let Err(err) = built.apply(&facts) {
            eprintln!("Could not update menu item {}: {err}", built.spec.id);
        }
    }
    for (path, item) in lock(&state.recent_folders).iter() {
        if let Err(err) = item.set_enabled(can_open_recent_folder(&facts.report, path)) {
            eprintln!("Could not update recent folder menu: {err}");
        }
    }
}

/// Brings the window back (macOS hides it on close) and updates the menu.
pub fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    apply(app);
}

/// Runs the clicked item's action. Open Recent items are looked up by id.
pub fn handle_click(app: &AppHandle, id: &str) {
    match specs()
        .into_iter()
        .find(|spec| spec.id == id)
        .map(|spec| spec.action)
    {
        Some(Action::Emit(event)) => {
            let _ = app.emit(event, ());
        }
        Some(Action::ShowAndEmit(event)) => {
            show_window(app);
            let _ = app.emit(event, ());
        }
        Some(Action::SetTheme(theme)) => {
            let _ = app.emit("theme-set", theme.as_str());
        }
        Some(Action::Text(_)) => {}
        #[cfg(debug_assertions)]
        Some(Action::DevTools) => {
            if let Some(window) = app.get_webview_window("main") {
                window.open_devtools();
            }
        }
        None => match app.state::<RecentPaths>().action(id) {
            Some(RecentAction::Clear) => {
                let _ = app.emit("clear-recent", ());
            }
            Some(RecentAction::OpenFile(path)) => {
                show_window(app);
                let _ = app.emit("open-recent-file", path);
            }
            Some(RecentAction::OpenFolder(path)) => {
                show_window(app);
                let _ = app.emit("open-recent-folder", path);
            }
            Some(RecentAction::OpenFolderFile(file)) => {
                show_window(app);
                let _ = app.emit("open-recent-folder-file", file);
            }
            None => {}
        },
    }
    // muda toggles a clicked check mark itself; restore the rules' state, since
    // the frontend may cancel the action.
    apply(app);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::{BTreeMap, HashSet};

    #[test]
    fn recent_folder_open_is_disabled_only_for_the_active_folder() {
        let mut report = ShellReport::default();
        assert!(can_open_recent_folder(&report, "/a"));
        report.has_folder = true;
        report.folder_path = Some("/a".into());
        assert!(!can_open_recent_folder(&report, "/a"));
        assert!(can_open_recent_folder(&report, "/b"));
        report.has_folder = false;
        report.folder_path = None;
        assert!(can_open_recent_folder(&report, "/a"));
    }

    const FIXTURE: &str = include_str!("../../ui/__tests__/fixtures/shell-report.json");

    fn shown() -> Facts {
        Facts {
            window_shown: true,
            window_focused: true,
            ..Facts::default()
        }
    }

    /// Ids of the enabled items, and the mark of each check item.
    fn states(facts: &Facts) -> (Vec<&'static str>, BTreeMap<&'static str, bool>) {
        let specs = specs();
        let enabled = specs
            .iter()
            .filter(|s| (s.enabled)(facts))
            .map(|s| s.id)
            .collect();
        let checked = specs
            .iter()
            .filter_map(|s| s.checked.map(|checked| (s.id, checked(facts))))
            .collect();
        (enabled, checked)
    }

    fn enabled(facts: &Facts) -> Vec<&'static str> {
        let mut ids = states(facts).0;
        // Always enabled; asserted once below.
        ids.retain(|id| !ALWAYS.contains(id));
        ids
    }

    const ALWAYS: [&str; 9] = [
        "open-file",
        "open-folder",
        "reset-preferences",
        "forget-grants",
        "reset-app-data",
        "theme-system",
        "theme-light",
        "theme-dark",
        "devtools",
    ];

    #[test]
    fn ids_are_unique_and_text_commands_share_one_menu() {
        let specs = specs();
        let ids: HashSet<_> = specs.iter().map(|s| s.id).collect();
        assert_eq!(ids.len(), specs.len());
        assert!(specs.len() > 20);
        let (_, edit) = layout()
            .into_iter()
            .find(|(title, _)| *title == "Edit")
            .unwrap();
        let in_edit = edit
            .iter()
            .filter(|e| matches!(e, Entry::Item(s) if matches!(s.action, Action::Text(_))))
            .count();
        let all = specs
            .iter()
            .filter(|s| matches!(s.action, Action::Text(_)))
            .count();
        assert_eq!((in_edit, all), (6, 6));
    }

    #[test]
    fn only_always_available_items_are_enabled_with_nothing_open() {
        let (ids, _) = states(&shown());
        let expected: Vec<_> = ALWAYS
            .into_iter()
            .filter(|id| cfg!(debug_assertions) || *id != "devtools")
            .collect();
        let mut ids = ids;
        ids.sort_unstable();
        let mut expected = expected;
        expected.sort_unstable();
        assert_eq!(ids, expected);
        // Also with a folder open: no document means nothing to edit or copy.
        let mut facts = shown();
        facts.report.has_folder = true;
        facts.report.explorer_shown = true;
        assert_eq!(enabled(&facts), ["close-folder", "explorer-toggle"]);
    }

    #[test]
    fn document_commands_follow_the_open_document() {
        let mut facts = shown();
        facts.report.document = Some(DocumentKind::Text);
        assert_eq!(
            enabled(&facts),
            [
                "save-as-file",
                "print-file",
                "close-file",
                "copy",
                "select-all",
                "find-in-doc",
                "edit-mode"
            ]
        );
        // The print sheet takes focus; a second Print would stack on it.
        facts.window_focused = false;
        assert!(!enabled(&facts).contains(&"print-file"));
        facts.window_focused = true;
        facts.report.dirty = true;
        facts.report.document = Some(DocumentKind::Markdown);
        facts.report.can_back = true;
        assert!(enabled(&facts).contains(&"save-file"));
        assert!(enabled(&facts).contains(&"toc-toggle"));
        assert!(enabled(&facts).contains(&"nav-back"));
        assert!(!enabled(&facts).contains(&"nav-forward"));
    }

    #[test]
    fn text_commands_need_a_focused_text_field_or_a_native_dialog() {
        let text = ["undo", "redo", "cut", "copy", "paste", "select-all"];
        let mut facts = shown();
        facts.report.typing = true;
        assert_eq!(enabled(&facts), text);
        let mut facts = shown();
        facts.window_focused = false;
        assert_eq!(enabled(&facts), text);
    }

    #[test]
    fn a_hidden_window_disables_everything_that_acts_on_it() {
        let mut facts = shown();
        facts.window_shown = false;
        facts.window_focused = false;
        facts.has_recents = true;
        facts.report = ShellReport {
            document: Some(DocumentKind::Markdown),
            dirty: true,
            edit_mode: true,
            can_back: true,
            can_forward: true,
            has_folder: true,
            folder_path: Some("/docs".into()),
            explorer_shown: true,
            toc_visible: true,
            theme: Theme::Dark,
            typing: true,
        };
        assert_eq!(enabled(&facts), ["clear-recent-items"]);
    }

    #[test]
    fn check_marks_follow_the_report() {
        let mut facts = shown();
        facts.report.edit_mode = true;
        facts.report.toc_visible = true;
        facts.report.explorer_shown = true;
        facts.report.theme = Theme::Light;
        let (_, checked) = states(&facts);
        let on: Vec<_> = checked
            .iter()
            .filter(|(_, on)| **on)
            .map(|(id, _)| *id)
            .collect();
        // The explorer is only checked while a folder is open.
        assert_eq!(on, ["edit-mode", "theme-light", "toc-toggle"]);
        facts.report.has_folder = true;
        assert!(states(&facts).1["explorer-toggle"]);
    }

    #[test]
    fn about_shows_the_commit_the_app_was_built_from() {
        let head = std::process::Command::new("git")
            .args(["rev-parse", "--short=7", "HEAD"])
            .current_dir(env!("CARGO_MANIFEST_DIR"))
            .output()
            .ok()
            .filter(|output| output.status.success())
            .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_owned());
        // Equal after a commit or checkout too: build.rs reruns when HEAD moves.
        assert_eq!(BUILD_COMMIT, head.as_deref());
        assert_eq!(about_metadata().and_then(|about| about.short_version), head);
    }

    #[test]
    fn the_frontend_report_must_have_exactly_the_shared_fields() {
        let report: ShellReport = serde_json::from_str(FIXTURE).expect("fixture parses");
        assert_eq!(report.document, Some(DocumentKind::Markdown));
        let fixture: serde_json::Map<String, serde_json::Value> =
            serde_json::from_str(FIXTURE).unwrap();
        for key in fixture.keys() {
            let mut missing = fixture.clone();
            missing.remove(key);
            assert!(
                serde_json::from_value::<ShellReport>(missing.into()).is_err(),
                "{key} is optional"
            );
        }
        let mut extra = fixture;
        extra.insert("unknown".into(), true.into());
        assert!(serde_json::from_value::<ShellReport>(extra.into()).is_err());
    }
}
