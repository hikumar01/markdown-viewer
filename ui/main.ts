import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { message as dialogMessage, confirm as dialogConfirm } from '@tauri-apps/plugin-dialog'
import { renderMarkdown } from './renderer/renderClient'
import { initMermaid } from './renderer/mermaid'
import { detectTheme, applyThemePreference } from './features/theme'
import type { Theme, ThemePreference } from './features/theme'
import { attachLinkHandlers, setBasePath } from './features/links'
import { initDragDrop } from './features/drag'
import { initToc, clearToc, toggleToc, isTocVisible, refreshTocVisibility } from './features/toc'
import { initSearch, clearSearch, openSearch, updateSearchContent } from './features/search'
import { clearRecentItems, syncRecentMenu, recentRevision, recordRecentOpen } from './features/recent'
import type { RecentSource } from './features/recent'
import { printPreview } from './features/print'
import { initShellSync, syncShell } from './shellReport'
import type { ReportedFacts } from './shellReport'
import {
  removeRecentFileEverywhere,
  getLastFile, setLastFile, clearLastFile, getLastOpenDir, setLastOpenDir,
  getDocumentPosition, setDocumentPosition, resetPreferences, clearAppData, getThemePreference,
} from './settings'
import type { DocumentPosition } from './settings'
import { debounce } from './debounce'
import { AppState } from './appState'
import { getElements, showDocument, showWelcomeView, setEditLayout, commandKey } from './dom'
import { renderPreview, cancelPreview, previewSettled } from './preview'
import { MarkdownEditor } from './editor'
import { isAccessDeclined, isChangedOnDisk, isFileNotFound, showPlainText } from './document'
import type { DocumentResult, DocumentKind, SavedDocument } from './document'
import { FolderExplorer } from './explorer/explorer'
import { installGlobalErrorHandlers } from './errors'
import { RecoveryJournal } from './recovery'
import type { Recovery } from './recovery'

// Coalesces bursts of file-change events (e.g. an editor auto-saving per keystroke).
const RELOAD_DEBOUNCE_MS = 300
// Trails typing so each keystroke doesn't trigger a full unified + Mermaid render.
const LIVE_PREVIEW_MS = 150
// Ignore watcher events this long after our own save, so it doesn't reset the editor.
const SAVE_SUPPRESS_MS = 1000
const POSITION_SAVE_MS = 250
const HEADINGS = 'h1[id], h2[id], h3[id], h4[id], h5[id], h6[id]'
// The save prompt returns the clicked label.
const SAVE = 'Save'
const DONT_SAVE = "Don't Save"

const app = new AppState()
const editor = new MarkdownEditor()
const recovery = new RecoveryJournal()
let currentTheme: Theme = 'default'
let scrollSyncAttached = false
// Live-preview renders in flight. Each resets #content's scroll; this stops that
// echo from moving the editor. A counter, so overlapping renders can't release
// the guard while a later reset is still pending.
let liveRenderDepth = 0
let loadGeneration = 0
let explorer: FolderExplorer | null = null
let confirmingExit = false
let closingFolder = false
// Document whose position the panes show. Null during a load, so scrolls from
// the swap are saved against neither file.
let trackedPath: string | null = null

function showDocumentKind(kind: DocumentKind): void {
  const { app: appEl, content } = getElements()
  appEl.classList.toggle('text-document', kind === 'text')
  content.classList.toggle('markdown-body', kind === 'markdown')
}

function findInDocument(): void {
  if (app.documentKind === 'text' && app.editMode) editor.search()
  else openSearch()
}

// --- Navigation history ---

// For Back/Forward and auto-reload, which must not push history.
async function loadWithoutHistory(path: string): Promise<void> {
  app.navigatingHistory = true
  try { await loadFile(path, 'passive') }
  finally { app.navigatingHistory = false }
}

async function goBack(): Promise<void> {
  if (!(await confirmSaveIfDirty('going back'))) return
  const path = app.history.back()
  if (path === null) return
  await loadWithoutHistory(path)
  syncShell()
}

async function goForward(): Promise<void> {
  if (!(await confirmSaveIfDirty('going forward'))) return
  const path = app.history.forward()
  if (path === null) return
  await loadWithoutHistory(path)
  syncShell()
}

// --- Title / menu sync ---

function updateTitle(): void {
  const name = app.filePath ? app.filePath.replace(/\\/g, '/').split('/').pop()! : ''
  // A leading bullet marks unsaved changes.
  const filename = name ? (app.dirty ? `\u2022 ${name}` : name) : ''
  invoke('set_window_title', { filename }).catch(console.error)
  // Print dialogs name the PDF after the page title.
  document.title = name.replace(/(.)\.[^.]+$/, '$1') || 'Markdown Viewer'
}

function shellFacts(): ReportedFacts {
  return {
    document:      app.filePath === null ? null : app.documentKind,
    dirty:         app.dirty,
    editMode:      app.editMode,
    canBack:       app.history.canBack,
    canForward:    app.history.canForward,
    hasFolder:     explorer?.hasFolder ?? false,
    folderPath:    explorer?.currentFolder?.path ?? null,
    explorerShown: explorer?.isShown ?? false,
    tocVisible:    isTocVisible(),
    theme:         getThemePreference(),
  }
}

// Call wherever app.dirty changes: updates Rust's quit guard and the recovery journal.
function syncRecovery(text?: string): void {
  syncShell()
  if (app.dirty && app.filePath) {
    recovery.keep({ path: app.filePath, version: app.fileVersion, text: text ?? editor.getText() })
  } else void recovery.clear()
}

// --- File loading ---

async function handleOpenError(path: string, err: unknown): Promise<void> {
  if (isAccessDeclined(err)) return
  if (isFileNotFound(err)) {
    removeRecentFileEverywhere(path)
    syncRecentMenu()
    await dialogMessage(`${path}\n\nThis file no longer exists. Any recent entries for it have been removed.`, {
      title: 'File Not Found', kind: 'warning',
    })
  } else {
    await dialogMessage(`Could not open file:\n${path}\n\n${err}`, {
      title: 'Open Failed',
      kind: 'error',
    })
  }
}

async function loadFile(path: string, source: RecentSource, folderId?: number, revision = recentRevision()): Promise<boolean> {
  const generation = ++loadGeneration
  const folder = explorer?.currentFolder
  cancelPreview()
  scheduleLivePreview.cancel()
  try {
    // Read before touching any state; watch only after a successful read so a
    // failed one never leaves a stale watcher.
    const document = await invoke<DocumentResult>('read_document', { path, folderId: folderId ?? null })
    if (generation !== loadGeneration) return false
    path = document.path
    const content = document.text
    const kind = document.kind
    const canonicalPath = path.replace(/\\/g, '/')
    const documentBasePath = canonicalPath.substring(0, canonicalPath.lastIndexOf('/') + 1)
    const changingDocument = path !== app.filePath || kind !== app.documentKind
    rememberPosition()
    trackedPath = null

    // Reveal the document pane before rendering so Mermaid can measure it.
    showDocument()
    showDocumentKind(kind)
    if (changingDocument) clearSearch()
    clearToc()
    if (kind === 'markdown') await renderPreview(content, documentBasePath)
    else {
      showPlainText(getElements().content, content)
      updateSearchContent(getElements().content)
    }
    if (generation !== loadGeneration) return false

    // Commit only once the read and render have succeeded.
    setBasePath(documentBasePath)
    app.filePath = path
    app.basePath = documentBasePath
    app.documentKind = kind
    app.sourceText = content
    app.fileVersion = document.version
    app.diskChanged = false
    app.dirty = false
    if (app.editMode) {
      editor.setKind(kind)
      editor.setText(content)
    }
    // A reload keeps its place; another document resumes where it was last read.
    if (changingDocument) restorePosition(getDocumentPosition(path))
    trackedPath = path
    explorer?.setActive(path)
    invoke('watch_file', { path }).catch(console.error)

    recordRecentOpen(path, source, folder && folder === explorer?.currentFolder ? folder.path : null, revision)
    if (!app.navigatingHistory) app.history.push(path)

    updateTitle()
    syncRecentMenu()
    setLastOpenDir(path)
    setLastFile(path)
    syncRecovery()
    return true
  } catch (err) {
    if (generation !== loadGeneration) return false
    await handleOpenError(path, err)
    return false
  }
}

// User-initiated opens; reload and history moves have their own unsaved-edits guards.
async function openFileInteractive(path: string, source: RecentSource = 'standalone', folderId?: number): Promise<void> {
  const revision = recentRevision()
  if (!(await confirmSaveIfDirty('opening another document'))) return
  await loadFile(path, source, folderId, revision)
}

async function reloadCurrentFile(): Promise<void> {
  if (!app.filePath) return
  // Never clobber unsaved edits with an external change; save asks first, discard reloads.
  if (app.editMode && app.dirty) {
    app.diskChanged = true
    return
  }
  // Keep the reader's place across the re-render, clamped to the new height.
  const { content: contentEl } = getElements()
  const before = contentEl.scrollTop
  await loadWithoutHistory(app.filePath)
  contentEl.scrollTop = Math.min(before, contentEl.scrollHeight)
}

const scheduleReload = debounce(() => { reloadCurrentFile().catch(console.error) }, RELOAD_DEBOUNCE_MS)

// --- Editing ---

const scheduleLivePreview = debounce(() => {
  if (!app.editMode || app.documentKind !== 'markdown') return
  // The editor leads while typing: block preview→editor sync during the render,
  // then realign. Release a frame later, since the reset's scroll event fires in
  // the next frame's scroll steps.
  liveRenderDepth++
  renderPreview(editor.getText(), app.basePath)
    .then(() => {
      alignPreviewToEditor()
      requestAnimationFrame(() => { liveRenderDepth-- })
    })
    .catch(() => { liveRenderDepth-- })
}, LIVE_PREVIEW_MS)

function handleEditorChange(text: string): void {
  app.dirty = text !== app.sourceText
  updateTitle()
  syncRecovery(text)
  scheduleLivePreview()
}

function enterEditMode(): void {
  if (!app.filePath || app.editMode) return
  if (app.documentKind === 'text') clearSearch()
  app.editMode = true
  setEditLayout(true)

  const { editor: host } = getElements()
  if (!editor.isMounted()) {
    editor.mount(host, app.sourceText, currentTheme, handleEditorChange, app.documentKind)
    attachScrollSync()
  } else {
    editor.setKind(app.documentKind)
    editor.setText(app.sourceText)
  }
  editor.setTheme(currentTheme)
  editor.focus()
  syncShell()
}

async function exitEditMode(): Promise<void> {
  if (!app.editMode) return
  if (app.dirty) {
    const discard = await dialogConfirm('You have unsaved changes. Discard them?', {
      title: 'Discard Changes',
      kind: 'warning',
      okLabel: 'Discard',
      cancelLabel: 'Keep Editing',
    })
    if (!discard) return
    app.dirty = false
    editor.setText(app.sourceText)
  }
  app.editMode = false
  setEditLayout(false)
  // Re-render so diagrams and images re-measure at full width (max-width only
  // scales down). A reload held back by the discarded edits runs now.
  if (app.diskChanged) await reloadCurrentFile()
  else if (app.documentKind === 'markdown') await renderPreview(app.sourceText, app.basePath)
  else {
    showPlainText(getElements().content, app.sourceText)
    updateSearchContent(getElements().content)
  }
  updateTitle()
  syncRecovery()
}

async function toggleEditMode(): Promise<void> {
  if (app.editMode) await exitEditMode()
  else enterEditMode()
}

// Resolves to the new version. A non-null `expectedVersion` makes Rust refuse
// the write if another program changed the file since.
function writeDocument(path: string, content: string, expectedVersion: string | null): Promise<string> {
  // Ignore the watcher event our own write triggers.
  app.suppressReloadUntil = Date.now() + SAVE_SUPPRESS_MS
  return invoke<string>('write_document', { path, content, expectedVersion })
}

async function saveFile(): Promise<void> {
  if (!app.filePath || !app.dirty) return
  const path = app.filePath
  const generation = loadGeneration
  const text = editor.getText()
  const stillOpen = () => app.filePath === path && generation === loadGeneration
  try {
    let version: string
    try {
      version = await writeDocument(path, text, app.fileVersion)
    } catch (err) {
      if (!isChangedOnDisk(err) || !stillOpen()) throw err
      app.suppressReloadUntil = 0
      app.diskChanged = true
      const overwrite = await dialogConfirm(
        `File changed by another program since you opened it:\n${path}\n\n`
          + 'Replace its changes with yours? To keep both, cancel and use Save As.',
        { title: 'File Changed on Disk', kind: 'warning', okLabel: 'Overwrite', cancelLabel: 'Cancel' },
      )
      if (!overwrite || !stillOpen()) return
      version = await writeDocument(path, text, null)
    }
    if (!stillOpen()) return
    app.sourceText = text
    app.fileVersion = version
    app.diskChanged = false
    app.dirty = editor.getText() !== text
    setLastFile(path)
    updateTitle()
    syncRecovery()
  } catch (err) {
    app.suppressReloadUntil = 0
    await dialogMessage(`Could not save file:\n${path}\n\n${err}`, {
      title: 'Save Failed',
      kind: 'error',
    })
  }
}

// Save As: makes the written file the open document, mirroring loadFile's commit.
function adoptSavedFile(
  { path, version }: SavedDocument,
  text: string,
  revision: number,
  folder: FolderExplorer['currentFolder'] | undefined,
): void {
  const normalPath = path.replace(/\\/g, '/')
  const basePath = normalPath.substring(0, normalPath.lastIndexOf('/') + 1)

  rememberPosition()
  trackedPath = path
  setBasePath(basePath)
  app.filePath = path
  app.basePath = basePath
  app.sourceText = text
  app.fileVersion = version
  app.diskChanged = false
  app.dirty = app.editMode && editor.getText() !== text
  explorer?.setActive(path)

  // Save As may follow an external delete that showed the welcome view.
  showDocument()
  setEditLayout(app.editMode)

  // Replaces any previous watch.
  invoke('watch_file', { path }).catch(console.error)

  recordRecentOpen(path, 'standalone', folder && folder === explorer?.currentFolder ? folder.path : null, revision)
  // A new document location: record it like an open.
  app.history.push(path)

  updateTitle()
  syncRecentMenu()
  setLastOpenDir(path)
  setLastFile(path)
  syncRecovery()
}

// Resolves true if saved; false if cancelled or the write failed.
async function saveAsFile(): Promise<boolean> {
  if (!app.filePath && !app.sourceText && !editor.isMounted()) return false
  const text = app.editMode ? editor.getText() : app.sourceText
  const generation = loadGeneration
  const revision = recentRevision()
  const folder = explorer?.currentFolder
  const kind = app.documentKind

  const startDir = app.filePath ?? getLastOpenDir() ?? null
  const defaultName = app.filePath
    ? app.filePath.replace(/\\/g, '/').split('/').pop()!
    : app.documentKind === 'markdown' ? 'untitled.md' : 'untitled.txt'

  const dest = await invoke<string | null>('save_file_dialog', { startDir, defaultName, kind })
  if (!dest || generation !== loadGeneration) return false

  // Ignore the watcher event our own write triggers.
  app.suppressReloadUntil = Date.now() + SAVE_SUPPRESS_MS
  try {
    const saved = await invoke<SavedDocument>('write_document_as', { path: dest, content: text, kind })
    if (generation !== loadGeneration) return true
    adoptSavedFile(saved, text, revision, folder)
    return true
  } catch (err) {
    app.suppressReloadUntil = 0
    await dialogMessage(`Could not save file:\n${dest}\n\n${err}`, {
      title: 'Save Failed',
      kind: 'error',
    })
    return false
  }
}

let printing = false

// Prints what's on screen, unsaved edits included.
async function printDocument(): Promise<void> {
  if (printing || !app.filePath) return
  printing = true
  try {
    const { content } = getElements()
    if (app.editMode && app.documentKind === 'markdown') scheduleLivePreview.flush()
    // Text edit mode hides #content behind the editor; print shows it.
    if (app.editMode && app.documentKind === 'text') showPlainText(content, editor.getText())
    await previewSettled()
    await printPreview(content)
  } catch (err) {
    await dialogMessage(`Could not print:\n${err}`, { title: 'Print Failed', kind: 'error' })
  } finally {
    printing = false
  }
}

// Resolves true once restored edits are in the editor. If their document no
// longer opens, the journal stays for the next launch.
async function offerUnsavedEdits(saved: Recovery): Promise<boolean> {
  const restore = await dialogConfirm(
    `MarkdownViewer closed before changes to this file were saved:\n${saved.path}\n\nRestore them?`,
    { title: 'Restore Unsaved Changes', kind: 'warning', okLabel: 'Restore', cancelLabel: 'Discard' },
  )
  if (!restore) {
    await recovery.discard()
    return false
  }
  if (!(await loadFile(saved.path, 'passive'))) return false
  enterEditMode()
  // The edits' base version, so later external changes still prompt on save.
  app.fileVersion = saved.version
  editor.setText(saved.text)
  if (!app.dirty) await recovery.discard()
  return true
}

// True if it's safe to proceed: nothing unsaved, saved, or Don't Save. A failed
// save or a dismissed dialog cancels.
async function confirmSaveIfDirty(action: string): Promise<boolean> {
  if (!app.dirty) return true
  const choice = await dialogMessage(`Save your changes before ${action}?\n${app.filePath}`, {
    title: 'Unsaved Changes',
    kind: 'warning',
    buttons: { yes: SAVE, no: DONT_SAVE, cancel: 'Cancel' },
  })
  if (choice === SAVE) {
    await saveFile()
    return !app.dirty
  }
  return choice === DONT_SAVE
}

// The folder opens first; a document outside it then closes, unless the save
// prompt is cancelled.
async function openFolderInteractive(path?: string): Promise<void> {
  if (!explorer || !(await explorer.open(path))) return
  const current = app.filePath
  if (current === null || explorer.contains(current)) return
  if (!(await confirmSaveIfDirty('closing the document'))) return
  if (app.filePath === current) showWelcome()
}

// A document from the folder closes with it; one opened from elsewhere stays.
async function closeFolderInteractive(): Promise<void> {
  if (!explorer || closingFolder) return
  closingFolder = true
  try {
    const path = app.filePath
    if (path !== null && explorer.contains(path)) {
      if (!(await confirmSaveIfDirty('closing the folder'))) return
      if (app.filePath === path) showWelcome()
    }
    await explorer.close()
  } finally { closingFolder = false }
}

// --- Scroll sync (edit mode) ---
//
// A guard cleared on the next rAF would ping-pong: a programmatic scroll's event
// fires in the next frame's scroll steps, after the guard is gone. So each
// programmatic scroll arms a one-shot ignore flag on its target pane instead.

let ignoreEditorScroll = false
let ignoreContentScroll = false

function scrollRatio(el: HTMLElement): number {
  const max = el.scrollHeight - el.clientHeight
  return max > 0 ? el.scrollTop / max : 0
}

// True only if scrollTop moved; callers arm the ignore flag off this, so a
// no-op can't leave it stuck and swallow a real user scroll.
function applyScrollRatio(el: HTMLElement, ratio: number): boolean {
  const target = Math.round(ratio * (el.scrollHeight - el.clientHeight))
  if (Math.abs(target - el.scrollTop) < 1) return false
  el.scrollTop = target
  return true
}

// After a live re-render resets #content's scroll.
function alignPreviewToEditor(): void {
  if (!app.editMode || app.documentKind !== 'markdown') return
  const scroller = editor.getScroller()
  if (scroller && applyScrollRatio(getElements().content, scrollRatio(scroller))) {
    ignoreContentScroll = true
  }
}

function attachScrollSync(): void {
  if (scrollSyncAttached) return
  const scroller = editor.getScroller()
  const { content } = getElements()
  if (!scroller) return

  scroller.addEventListener('scroll', () => rememberPositionLater())
  scroller.addEventListener('scroll', () => {
    // Echo of our own scroll.
    if (ignoreEditorScroll) { ignoreEditorScroll = false; return }
    if (!app.editMode || app.documentKind !== 'markdown') return
    if (applyScrollRatio(content, scrollRatio(scroller))) ignoreContentScroll = true
  })

  content.addEventListener('scroll', () => {
    // Echo of our own scroll.
    if (ignoreContentScroll) { ignoreContentScroll = false; return }
    // The editor leads while typing; a live re-render's scroll reset must not move it.
    if (!app.editMode || app.documentKind !== 'markdown' || liveRenderDepth !== 0) return
    if (applyScrollRatio(scroller, scrollRatio(content))) ignoreEditorScroll = true
  })

  scrollSyncAttached = true
}

// --- Reading positions ---
//
// Saved per document and restored on reopen, even after a restart. Content may
// have changed since, so stored values are hints, clamped on restore.

// Heading-relative, because images and diagrams above may render at a
// different height, which would shift a plain scroll offset.
function headingAtTop(content: HTMLElement): Pick<DocumentPosition, 'anchor' | 'offset'> {
  const top = content.getBoundingClientRect().top
  let found: Pick<DocumentPosition, 'anchor' | 'offset'> = {}
  for (const heading of content.querySelectorAll<HTMLElement>(HEADINGS)) {
    const below = Math.round(top - heading.getBoundingClientRect().top)
    if (below < 0) break
    found = { anchor: heading.id, offset: below }
  }
  return found
}

function capturePosition(): DocumentPosition {
  const scroller = editor.getScroller()
  if (app.editMode && scroller) return { ratio: scrollRatio(scroller), ...editor.getPosition() }
  const { content } = getElements()
  return { ratio: scrollRatio(content), ...(app.documentKind === 'markdown' ? headingAtTop(content) : {}) }
}

function rememberPosition(): void {
  rememberPositionLater.cancel()
  if (trackedPath) setDocumentPosition(trackedPath, capturePosition())
}

const rememberPositionLater = debounce(rememberPosition, POSITION_SAVE_MS)

function restorePosition(position: DocumentPosition | null): void {
  const { content } = getElements()
  content.scrollLeft = 0
  if (app.editMode) {
    // The editor leads and sync brings the preview along. A position saved while
    // reading has no line offsets, so fall back to its ratio.
    if (applyScrollRatio(content, position?.ratio ?? 0)) ignoreContentScroll = true
    const lines = position?.top !== undefined ? position : null
    editor.setPosition(lines)
    const scroller = editor.getScroller()
    if (!lines && position && scroller && applyScrollRatio(scroller, position.ratio)) ignoreEditorScroll = true
    return
  }
  const heading = position?.anchor
    ? Array.from(content.querySelectorAll<HTMLElement>(HEADINGS)).find(h => h.id === position.anchor)
    : undefined
  content.scrollTop = heading
    ? content.scrollTop + heading.getBoundingClientRect().top - content.getBoundingClientRect().top + (position?.offset ?? 0)
    : Math.round((position?.ratio ?? 0) * Math.max(0, content.scrollHeight - content.clientHeight))
}

// --- Welcome / close ---

function showWelcome(): void {
  rememberPosition()
  trackedPath = null
  loadGeneration++
  cancelPreview()
  scheduleLivePreview.cancel()
  invoke('unwatch_file').catch(console.error)
  // A queued auto-reload must not fire against a closed document.
  scheduleReload.cancel()

  app.filePath = null
  app.basePath = ''
  app.sourceText = ''
  app.fileVersion = null
  app.diskChanged = false
  app.dirty = false
  app.editMode = false
  explorer?.setActive(null)
  showDocumentKind('markdown')
  setEditLayout(false)

  // Closing ends the session, so Back/Forward are disabled.
  app.history.reset()

  showWelcomeView()
  clearToc()
  clearSearch()

  updateTitle()
  syncRecovery()
  clearLastFile()
}

function setTheme(theme: Theme): void {
  currentTheme = theme
  if (editor.isMounted()) editor.setTheme(theme)
}

// --- Maintenance ---

async function confirmMaintenance(title: string, message: string, okLabel: string): Promise<boolean> {
  return dialogConfirm(message, { title, kind: 'warning', okLabel, cancelLabel: 'Cancel' })
}

function applyDefaultPreferences(): void {
  resetPreferences()
  setTheme(applyThemePreference('system'))
  syncShell()
  refreshTocVisibility(app.filePath !== null && app.documentKind === 'markdown')
}

async function resetPreferencesInteractive(): Promise<void> {
  if (!(await confirmMaintenance('Reset Preferences',
    'Reset the theme and Table of Contents to their defaults?\n\nOpen documents, Open Recent and granted locations are not changed.',
    'Reset'))) return
  applyDefaultPreferences()
}

async function forgetGrantsInteractive(): Promise<void> {
  if (!(await confirmMaintenance('Forget Granted Locations',
    'Forget every file and folder you have opened?\n\nOpening them again from Open Recent or a restored session will ask first. The open document and folder stay available.',
    'Forget'))) return
  await invoke('forget_access_grants', { keepDocument: app.filePath !== null })
}

async function resetAppDataInteractive(): Promise<void> {
  const unsaved = app.dirty ? '\n\nYour unsaved changes will be discarded.' : ''
  if (!(await confirmMaintenance('Reset All App Data',
    `Close the open document and folder, clear Open Recent and reading positions, reset preferences, and forget granted locations?\n\nFiles on disk are not changed.${unsaved}`,
    'Reset'))) return
  // Close first so nothing open writes its state back afterwards.
  await explorer?.close()
  await recovery.discard()
  showWelcome()
  await invoke('forget_access_grants', { keepDocument: false })
  clearAppData()
  clearRecentItems()
  applyDefaultPreferences()
  syncRecentMenu()
}

function runMaintenance(action: () => Promise<void>): void {
  action().catch(async (err: unknown) => {
    console.error('[maintenance]', err)
    await dialogMessage(`Could not complete the action:\n${err}`, { title: 'Maintenance Failed', kind: 'error' })
  })
}

window.addEventListener('DOMContentLoaded', async () => {
  installGlobalErrorHandlers(message => dialogMessage(
    `Something went wrong:\n${message}\n\nIf the window looks out of date, reopen the document.`,
    { title: 'Unexpected Error', kind: 'error' },
  ))
  const els = getElements()

  await listen('request-exit', async () => {
    if (confirmingExit) return
    confirmingExit = true
    try {
      if (await confirmSaveIfDirty('quitting')) {
        rememberPosition()
        await recovery.clear()
        await invoke('exit_application')
      }
    } catch (err) {
      console.error('[exit] Could not close application:', err)
      await dialogMessage(`Could not close application:\n${err}`, { title: 'Close Failed', kind: 'error' })
    } finally { confirmingExit = false }
  })

  currentTheme = detectTheme()
  initMermaid()

  initToc()
  initSearch(findInDocument)
  explorer = new FolderExplorer((path, id) => openFileInteractive(path, 'browse', id), closeFolderInteractive)
  await explorer.init()
  await listen('open-folder', () => { openFolderInteractive().catch(console.error) })
  await listen<string>('open-recent-folder', ({ payload }) => { openFolderInteractive(payload).catch(console.error) })
  await listen('close-folder', () => { closeFolderInteractive().catch(console.error) })
  await listen('explorer-toggle', () => explorer?.toggle())

  syncRecentMenu()
  initShellSync(shellFacts)
  els.content.addEventListener('scroll', () => rememberPositionLater())
  window.addEventListener('pagehide', () => rememberPosition())

  // Delegated once on #content, so it survives re-renders.
  attachLinkHandlers(els.content, (path) => openFileInteractive(path, 'browse'))

  await initDragDrop(
    () => app.filePath !== null,
    (path) => openFileInteractive(path),
    (path) => openFolderInteractive(path),
  )

  // Fired by theme.ts only while the preference is 'system'.
  window.addEventListener('theme-changed', (e) => {
    setTheme((e as CustomEvent<Theme>).detail)
  })

  await listen<string>('theme-set', ({ payload: pref }) => {
    setTheme(applyThemePreference(pref as ThemePreference))
    syncShell()
  })

  await listen('nav-back',    () => goBack())
  await listen('nav-forward', () => goForward())

  await listen('toggle-edit',  () => { toggleEditMode().catch(console.error) })
  await listen('menu-save',    () => { saveFile().catch(console.error) })
  await listen('menu-save-as', () => { saveAsFile().catch(console.error) })
  await listen('menu-print',   () => { printDocument().catch(console.error) })
  // WebView2 takes Ctrl+P before the menu does, and its own print skips the preparation.
  document.addEventListener('keydown', (e) => {
    if (commandKey(e) && e.key === 'p') {
      e.preventDefault()
      printDocument().catch(console.error)
    }
  }, { capture: true })

  // Pre-warm Shiki's WASM engine so the first open skips the cold start.
  renderMarkdown('`_`', '').catch(() => {})

  await listen<string>('file-changed', ({ payload }) => {
    if (payload !== app.filePath) return
    // Echo of our own save.
    if (Date.now() < app.suppressReloadUntil) return
    scheduleReload()
  })

  await listen<string>('file-deleted', async ({ payload }) => {
    if (payload !== app.filePath) return
    // Offer Save As rather than silently losing unsaved edits.
    if (app.dirty) {
      const save = await dialogConfirm(
        `File deleted or moved:\n${payload}\n\nSave your unsaved changes to a new file?`,
        { title: 'File Removed', kind: 'warning', okLabel: 'Save As…', cancelLabel: 'Discard' },
      )
      // Keep the edits if Save As is cancelled or fails; they are the only copy.
      if (save) {
        await saveAsFile()
        return
      }
      showWelcome()
      return
    }
    showWelcome()
    await dialogMessage(`File deleted or moved:\n${payload}`, {
      title: 'File Removed',
      kind: 'warning',
    })
  })

  await listen('close-file', async () => {
    const path = app.filePath
    if (!path) return
    if (!(await confirmSaveIfDirty('closing'))) return
    if (app.filePath === path) showWelcome()
  })

  await listen('find-in-doc', findInDocument)

  await listen<string>('open-recent-file', ({ payload: path }) => {
    openFileInteractive(path).catch(console.error)
  })

  await listen<{ folder: string; path: string }>('open-recent-folder-file', ({ payload }) => {
    openFileInteractive(payload.path, { folder: payload.folder }).catch(console.error)
  })

  await listen('clear-recent', () => {
    clearRecentItems()
    syncRecentMenu()
  })

  await listen('reset-preferences', () => runMaintenance(resetPreferencesInteractive))
  await listen('forget-grants', () => runMaintenance(forgetGrantsInteractive))
  await listen('reset-app-data', () => runMaintenance(resetAppDataInteractive))

  await listen('toc-toggle', () => {
    if (!app.filePath || app.documentKind !== 'markdown') return
    toggleToc()
    syncShell()
  })

  // The dialog opens here so it can start in the current or last-used folder.
  await listen('menu-open-file', async () => {
    const revision = recentRevision()
    if (!(await confirmSaveIfDirty('opening another document'))) return
    const startDir = app.filePath ?? getLastOpenDir() ?? null
    const picked = await invoke<string | null>('open_file_dialog', { startDir })
    if (picked) await loadFile(picked, 'standalone', undefined, revision)
  })

  // From OS file associations and single-instance forwarding.
  await listen<string>('open-file', ({ payload }) => {
    openFileInteractive(payload).catch(console.error)
  })

  // A cold-launch open arrives before the WebView listens, so Rust holds it in
  // PendingOpen; fetch it only now that `open-file` is registered. Folders are
  // never reopened at launch.
  const pendingPath = await invoke<string | null>('get_pending_open')
  // Restored edits take precedence over the pending and last document.
  const unsaved = await recovery.read().catch((err: unknown) => {
    console.error('[recovery]', err)
    return null
  })
  if (unsaved && await offerUnsavedEdits(unsaved)) return
  if (pendingPath) {
    loadFile(pendingPath, 'standalone').catch(console.error)
  } else {
    const lastPath = getLastFile()
    // loadFile resolves false on failure; clear the stale entry so launches don't
    // retry it, unless a newer open has replaced it.
    if (lastPath) {
      loadFile(lastPath, 'passive')
        .then(opened => { if (!opened && getLastFile() === lastPath) clearLastFile() })
        .catch(console.error)
    }
  }
})
