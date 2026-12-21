//! The frontend's shell report and the Open Recent submenu; menu rules live in
//! `menu_bar.rs`.

use serde::{Deserialize, Serialize};
use std::path::Path;

use crate::menu_bar::{self, ShellReport, ShellState};

/// Bounds IPC input only; the frontend decides how many recents to keep.
const MAX_MENU_PATHS: usize = 100;
const MAX_MENU_PATH_BYTES: usize = 32_768;

/// Not `async`, so it runs on the main thread like the menu.
#[tauri::command]
pub fn sync_shell(app: tauri::AppHandle, state: tauri::State<'_, ShellState>, report: ShellReport) {
    state.set_report(report);
    menu_bar::apply(&app);
}

#[derive(Debug, PartialEq)]
pub enum RecentAction {
    Clear,
    OpenFile(String),
    OpenFolder(String),
    OpenFolderFile(RecentFolderFile),
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RecentFolder {
    pub path: String,
    pub files: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct RecentFolderFile {
    pub folder: String,
    pub path: String,
}

/// Paths behind Open Recent, in menu order. Ids embed a per-rebuild generation
/// ("rf-3-0") so they never collide with stale ones, and a stale click is
/// ignored instead of opening whatever now sits at its index.
#[derive(Default, Debug)]
struct RecentMenu {
    files: Vec<String>,
    folders: Vec<String>,
    folder_files: Vec<RecentFolderFile>,
    generation: u64,
}

impl RecentMenu {
    fn action(&self, id: &str) -> Option<RecentAction> {
        let (kind, rest) = id.split_once('-')?;
        let (generation, index) = match rest.split_once('-') {
            Some((generation, index)) => (generation, Some(index.parse::<usize>().ok()?)),
            None => (rest, None),
        };
        if generation.parse::<u64>().ok()? != self.generation {
            return None;
        }
        match (kind, index) {
            ("rfc", None) => Some(RecentAction::Clear),
            ("rf", Some(index)) => self.files.get(index).cloned().map(RecentAction::OpenFile),
            ("rff", Some(index)) => self
                .folder_files
                .get(index)
                .cloned()
                .map(RecentAction::OpenFolderFile),
            ("rd", Some(index)) => self
                .folders
                .get(index)
                .cloned()
                .map(RecentAction::OpenFolder),
            _ => None,
        }
    }
}

#[derive(Default)]
pub struct RecentPaths {
    menu: std::sync::Mutex<RecentMenu>,
    // Stops overlapping rebuilds interleaving. Never taken on the main thread,
    // which the rebuild waits on.
    rebuild: std::sync::Mutex<()>,
}

impl RecentPaths {
    fn menu(&self) -> std::sync::MutexGuard<'_, RecentMenu> {
        self.menu.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Maps a clicked menu item id to its action; `None` for other ids.
    pub fn action(&self, id: &str) -> Option<RecentAction> {
        self.menu().action(id)
    }

    pub fn has_items(&self) -> bool {
        let menu = self.menu();
        !menu.files.is_empty() || !menu.folders.is_empty()
    }
}

/// Menu label for a recent path: the name, then its parent with `~` for home.
pub(crate) fn recent_label(path: &str, home: Option<&str>) -> String {
    let path_ref = Path::new(path);
    let name = path_ref
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(path);
    let parent = path_ref.parent().and_then(|p| p.to_str()).unwrap_or("");
    let parent = shorten_path_with_home(parent, home);
    if parent.is_empty() {
        name.to_string()
    } else {
        format!("{name}  {parent}")
    }
}

fn validate_paths(files: &[String], folders: &[RecentFolder]) -> Result<(), String> {
    let count = files.len().saturating_add(folders.len()).saturating_add(
        folders
            .iter()
            .map(|folder| folder.files.len())
            .sum::<usize>(),
    );
    if count > MAX_MENU_PATHS {
        return Err(format!("Open Recent takes at most {MAX_MENU_PATHS} paths"));
    }
    let valid_path = |path: &str| {
        path.len() <= MAX_MENU_PATH_BYTES && !path.contains('\0') && Path::new(path).is_absolute()
    };
    if files.iter().any(|path| !valid_path(path))
        || folders.iter().any(|folder| {
            !valid_path(&folder.path)
                || folder.files.iter().any(|path| {
                    !valid_path(path) || folder_relative_path(&folder.path, path).is_none()
                })
        })
    {
        return Err("Invalid Open Recent paths".into());
    }
    Ok(())
}

pub(crate) fn folder_relative_path<'a>(root: &str, path: &'a str) -> Option<&'a str> {
    use std::path::Component;
    let relative = Path::new(path).strip_prefix(root).ok()?;
    if relative.as_os_str().is_empty()
        || relative
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
    {
        return None;
    }
    relative.to_str()
}

/// Paths are not checked on disk; a missing one is reported when clicked.
///
/// Must be `async`: menu calls dispatch to the main thread, where a sync
/// command would deadlock waiting for itself.
#[tauri::command]
pub async fn sync_recent_menu(
    app: tauri::AppHandle,
    state: tauri::State<'_, RecentPaths>,
    files: Vec<String>,
    folders: Vec<RecentFolder>,
) -> Result<(), String> {
    validate_paths(&files, &folders)?;
    let _rebuilding = state.rebuild.lock().unwrap_or_else(|p| p.into_inner());

    // Invalidate old ids first, so a click mid-rebuild maps to nothing.
    let generation = {
        let mut menu = state.menu();
        menu.generation += 1;
        menu.files.clear();
        menu.folders.clear();
        menu.folder_files.clear();
        menu.generation
    };

    menu_bar::rebuild_recents(&app, &files, &folders, generation)
        .map_err(|_| "Could not update Open Recent".to_string())?;

    {
        let mut menu = state.menu();
        if menu.generation == generation {
            menu.files = files;
            menu.folder_files = folders
                .iter()
                .flat_map(|folder| {
                    folder.files.iter().map(|path| RecentFolderFile {
                        folder: folder.path.clone(),
                        path: path.clone(),
                    })
                })
                .collect();
            menu.folders = folders.into_iter().map(|folder| folder.path).collect();
        }
    }
    // Refresh the app menu's Clear Recent Items; apply() needs the main thread.
    let handle = app.clone();
    app.run_on_main_thread(move || menu_bar::apply(&handle))
        .map_err(|e| e.to_string())
}

/// Replaces a leading `home` with `~`, only at a component boundary so a
/// sibling such as `/Users/alice2` is left alone.
fn shorten_path_with_home(path: &str, home: Option<&str>) -> String {
    if let Some(rest) = home.and_then(|home| path.strip_prefix(home))
        && (rest.is_empty() || rest.starts_with(['/', '\\']))
    {
        return format!("~{rest}");
    }
    path.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    // Tests use the pure helper: mutating HOME races with tests on other threads.

    const HOME: Option<&str> = Some("/Users/alice");

    #[test]
    fn shorten_path_replaces_home_prefix_with_tilde() {
        assert_eq!(shorten_path_with_home("/Users/alice/docs", HOME), "~/docs");
        assert_eq!(
            shorten_path_with_home(r"C:\Users\alice\docs", Some(r"C:\Users\alice")),
            r"~\docs"
        );
    }

    #[test]
    fn shorten_path_leaves_non_home_paths_alone() {
        assert_eq!(shorten_path_with_home("/etc/nginx", HOME), "/etc/nginx");
        assert_eq!(
            shorten_path_with_home("/Users/bob/docs", HOME),
            "/Users/bob/docs"
        );
        assert_eq!(
            shorten_path_with_home("/Users/alice2/docs", HOME),
            "/Users/alice2/docs"
        );
        assert_eq!(
            shorten_path_with_home("/Users/alice/docs", None),
            "/Users/alice/docs"
        );
    }

    #[test]
    fn shorten_path_handles_home_exactly() {
        assert_eq!(shorten_path_with_home("/Users/alice", HOME), "~");
    }

    #[test]
    fn recent_label_shows_name_then_shortened_parent() {
        assert_eq!(
            recent_label("/Users/alice/docs/guide.md", HOME),
            "guide.md  ~/docs"
        );
        assert_eq!(recent_label("/Users/alice/notes", HOME), "notes  ~");
        assert_eq!(recent_label("/srv/wiki", HOME), "wiki  /srv");
    }

    fn recent_menu() -> RecentMenu {
        RecentMenu {
            files: vec!["/docs/a.md".into(), "/docs/b.txt".into()],
            folders: vec!["/projects".into()],
            folder_files: vec![RecentFolderFile {
                folder: "/projects".into(),
                path: "/projects/notes.md".into(),
            }],
            generation: 3,
        }
    }

    #[test]
    fn recent_items_map_to_their_current_paths() {
        let menu = recent_menu();
        assert_eq!(
            menu.action("rf-3-1"),
            Some(RecentAction::OpenFile("/docs/b.txt".into()))
        );
        assert_eq!(
            menu.action("rd-3-0"),
            Some(RecentAction::OpenFolder("/projects".into()))
        );
        assert_eq!(menu.action("rfc-3"), Some(RecentAction::Clear));
        assert_eq!(
            menu.action("rff-3-0"),
            Some(RecentAction::OpenFolderFile(RecentFolderFile {
                folder: "/projects".into(),
                path: "/projects/notes.md".into()
            }))
        );
    }

    #[test]
    fn stale_malformed_and_unrelated_ids_are_ignored() {
        let menu = recent_menu();
        for id in [
            "rf-2-0",
            "rfc-2",
            "rd-4-0", // another generation
            "rff-2-0",
            "rff-3-1",
            "rff-3-0-0",
            "rf-3-2",
            "rd-3-1", // past the end
            "rfe-3",
            "rfh-3-rf",
            "rf-3",
            "rd-3", // placeholder, heading, no index
            "rf-3-x",
            "rf-x-0",
            "rf-3-0-1", // malformed
            "open-file",
            "close-folder",
            "",
        ] {
            assert_eq!(menu.action(id), None, "{id}");
        }
    }

    #[test]
    fn recent_paths_are_bounded_and_folder_children_cannot_escape() {
        let root = std::env::temp_dir();
        let folder = root.join("docs").to_string_lossy().into_owned();
        let file = root.join("docs/guide.md").to_string_lossy().into_owned();
        let mut folders = vec![RecentFolder {
            path: folder.clone(),
            files: vec![file.clone()],
        }];
        assert!(validate_paths(std::slice::from_ref(&file), &folders).is_ok());
        assert_eq!(folder_relative_path(&folder, &file), Some("guide.md"));
        for invalid in [
            root.join("docs-other/a.md"),
            root.join("docs/../outside.md"),
            root.join("docs"),
        ] {
            folders[0].files = vec![invalid.to_string_lossy().into_owned()];
            assert!(validate_paths(&[], &folders).is_err());
        }
        folders[0].files = vec![file; MAX_MENU_PATHS];
        assert!(validate_paths(&[], &folders).is_err());
        assert!(validate_paths(&["relative.md".into()], &[]).is_err());
        assert!(validate_paths(&[format!("/{}", "x".repeat(MAX_MENU_PATH_BYTES))], &[]).is_err());
    }
}
