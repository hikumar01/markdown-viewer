// Typed façade over localStorage: each key is declared once and every read is
// validated. index.html's inline boot script reads the raw `theme` key, so
// KEYS.theme must never change.

import { getStorageItem, setStorageItem, removeStorageItem } from './storage'
import type { ThemePreference } from './features/theme'

export const KEYS = {
  theme: 'theme',
  toc: 'toc',
  recent: 'recent',
  lastFile: 'lastFilePath',
  lastOpenDir: 'lastOpenFilePath',
  recentFolders: 'recentFolders',
  explorer: 'explorerSession',
  positions: 'documentPositions',
} as const

// Keys reset by Maintenance → Reset Preferences.
const PREFERENCE_KEYS = [KEYS.theme, KEYS.toc] as const

// Recent-list sizes are set only here; Rust just bounds its IPC input.
const MAX_RECENT_FILES = 10
const MAX_RECENT_FOLDERS = 5
const MAX_POSITIONS = 100
const MAX_ANCHOR_LENGTH = 512

// --- Theme ------------------------------------------------------------------

export function getThemePreference(): ThemePreference {
  const v = getStorageItem(KEYS.theme)
  return v === 'light' || v === 'dark' || v === 'system' ? v : 'system'
}

export function setThemePreference(pref: ThemePreference): void {
  setStorageItem(KEYS.theme, pref)
}

export function hasThemePreference(): boolean {
  return getStorageItem(KEYS.theme) !== null
}

// --- Table of Contents visibility -------------------------------------------

export function getTocVisible(): boolean {
  // Visible unless explicitly closed.
  return getStorageItem(KEYS.toc) !== 'closed'
}

export function setTocVisible(visible: boolean): void {
  setStorageItem(KEYS.toc, visible ? 'open' : 'closed')
}

// --- Recent files and folders -----------------------------------------------

// Most recent first: non-empty strings, no duplicates.
function readPaths(key: string, max: number): string[] {
  try {
    const value: unknown = JSON.parse(getStorageItem(key) ?? '[]')
    return Array.isArray(value)
      ? [...new Set(value.filter((path): path is string => typeof path === 'string' && path.length > 0))].slice(0, max)
      : []
  } catch { return [] }
}

function addPath(key: string, path: string, max: number): void {
  setStorageItem(key, JSON.stringify([path, ...readPaths(key, max).filter(p => p !== path)].slice(0, max)))
}

function removePath(key: string, path: string, max: number): void {
  setStorageItem(key, JSON.stringify(readPaths(key, max).filter(p => p !== path)))
}

export function getRecentFiles(): string[] {
  return readPaths(KEYS.recent, MAX_RECENT_FILES)
}

export function addRecentFile(path: string): void {
  addPath(KEYS.recent, path, MAX_RECENT_FILES)
}

export function removeRecentFile(path: string): void {
  removePath(KEYS.recent, path, MAX_RECENT_FILES)
}

export function clearRecentFiles(): void {
  removeStorageItem(KEYS.recent)
}

export function getRecentFolders(): string[] {
  return readPaths(KEYS.recentFolders, MAX_RECENT_FOLDERS)
}

export function addRecentFolder(path: string): void {
  addPath(KEYS.recentFolders, path, MAX_RECENT_FOLDERS)
  const retained = getRecentFolders()
  writeSessions(readSessions().filter(session => retained.includes(session.root)))
}

// Also forgets the folder's explorer state.
export function removeRecentFolder(path: string): void {
  removePath(KEYS.recentFolders, path, MAX_RECENT_FOLDERS)
  writeSessions(readSessions().filter(session => session.root !== path))
}

export function clearRecentFolders(): void {
  removeStorageItem(KEYS.recentFolders)
}

// --- Last file / last-open directory ----------------------------------------

export function getLastFile(): string | null {
  return getStorageItem(KEYS.lastFile)
}

export function setLastFile(path: string): void {
  setStorageItem(KEYS.lastFile, path)
}

export function clearLastFile(): void {
  removeStorageItem(KEYS.lastFile)
}

export function getLastOpenDir(): string | null {
  return getStorageItem(KEYS.lastOpenDir)
}

export function setLastOpenDir(path: string): void {
  setStorageItem(KEYS.lastOpenDir, path)
}

// --- Explorer state ---------------------------------------------------------

// One entry per recent folder, most recent first.
export interface ExplorerSession {
  root: string
  expanded: string[]
  selected: string | null
  focused: string | null
  scrollTop: number
  recentFiles: string[]
}

// Presentation/history only: Rust still validates the canonical path and grant.
export function folderRelativePath(root: string, path: string): string | null {
  const base = root.replace(/\\/g, '/').replace(/\/$/, '')
  const normalized = path.replace(/\\/g, '/')
  if (!normalized.startsWith(`${base}/`)) return null
  const relative = normalized.slice(base.length + 1)
  return relative && relative.split('/').every(part => part && part !== '.' && part !== '..')
    ? relative : null
}

function readSession(value: unknown): ExplorerSession | null {
  if (!value || typeof value !== 'object' || !('root' in value) || typeof value.root !== 'string'
    || !('expanded' in value) || !Array.isArray(value.expanded)
    || !value.expanded.every((p: unknown) => typeof p === 'string')
    || !('selected' in value) || (value.selected !== null && typeof value.selected !== 'string')
    || !('focused' in value) || (value.focused !== null && typeof value.focused !== 'string')
    || !('scrollTop' in value) || typeof value.scrollTop !== 'number'
    || !Number.isFinite(value.scrollTop) || value.scrollTop < 0) return null
  const root = value.root
  return {
    root: value.root, expanded: [...new Set<string>(value.expanded)],
    selected: value.selected, focused: value.focused, scrollTop: value.scrollTop,
    recentFiles: 'recentFiles' in value && Array.isArray(value.recentFiles)
      ? [...new Set(value.recentFiles.filter((path): path is string =>
        typeof path === 'string' && folderRelativePath(root, path) !== null))].slice(0, MAX_RECENT_FILES)
      : [],
  }
}

function readSessions(): ExplorerSession[] {
  try {
    const value: unknown = JSON.parse(getStorageItem(KEYS.explorer) ?? '[]')
    // Also accept the legacy single-object form.
    const sessions = (Array.isArray(value) ? value : [value])
      .map(readSession)
      .filter((session): session is ExplorerSession => session !== null)
    return sessions
      .filter((session, index) => sessions.findIndex(other => other.root === session.root) === index)
      .slice(0, MAX_RECENT_FOLDERS)
  } catch { return [] }
}

function writeSessions(sessions: ExplorerSession[]): void {
  setStorageItem(KEYS.explorer, JSON.stringify(sessions.slice(0, MAX_RECENT_FOLDERS)))
}

export function getExplorerSession(root: string): ExplorerSession | null {
  return readSessions().find(session => session.root === root) ?? null
}

export function setExplorerSession(value: Omit<ExplorerSession, 'recentFiles'>): void {
  const sessions = readSessions()
  // Explorer snapshots must never overwrite newer history or resurrect cleared entries.
  const recentFiles = sessions.find(session => session.root === value.root)?.recentFiles ?? []
  writeSessions([{ ...value, recentFiles }, ...sessions.filter(session => session.root !== value.root)])
}

export function addRecentFolderFile(root: string, path: string): void {
  if (!getRecentFolders().includes(root) || folderRelativePath(root, path) === null) return
  const sessions = readSessions()
  const session = sessions.find(session => session.root === root)
    ?? { root, expanded: [root], selected: null, focused: null, scrollTop: 0, recentFiles: [] }
  session.recentFiles = [path, ...session.recentFiles.filter(file => file !== path)].slice(0, MAX_RECENT_FILES)
  writeSessions([session, ...sessions.filter(other => other.root !== root)])
}

export function removeRecentFileEverywhere(path: string): void {
  removeRecentFile(path)
  writeSessions(readSessions().map(session => ({
    ...session, recentFiles: session.recentFiles.filter(file => file !== path),
  })))
}

export function clearExplorerSessions(): void {
  removeStorageItem(KEYS.explorer)
}

// --- Reading positions ------------------------------------------------------

// `ratio` (0–1 of the scroll range) is the fallback; the preview adds the heading
// at the top and the distance below it, the editor character offsets.
export interface DocumentPosition {
  ratio: number
  anchor?: string
  offset?: number
  top?: number
  cursor?: number
}

function isOffset(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0
}

// Only known, well-formed fields pass; anything else drops the whole entry.
function readPosition(value: unknown): [string, DocumentPosition] | null {
  if (!value || typeof value !== 'object') return null
  const { path, ratio, anchor, offset, top, cursor } = value as Record<string, unknown>
  if (typeof path !== 'string' || !path || typeof ratio !== 'number' || !(ratio >= 0 && ratio <= 1)) return null
  const position: DocumentPosition = { ratio }
  if (anchor !== undefined) {
    if (typeof anchor !== 'string' || !anchor || anchor.length > MAX_ANCHOR_LENGTH || !isOffset(offset)) return null
    position.anchor = anchor
    position.offset = offset
  }
  if (top !== undefined || cursor !== undefined) {
    if (!isOffset(top) || !isOffset(cursor)) return null
    position.top = top
    position.cursor = cursor
  }
  return [path, position]
}

function getDocumentPositions(): Array<[string, DocumentPosition]> {
  try {
    const value: unknown = JSON.parse(getStorageItem(KEYS.positions) ?? '[]')
    if (!Array.isArray(value)) return []
    const entries = value.map(readPosition).filter((entry): entry is [string, DocumentPosition] => entry !== null)
    return entries.filter(([path], index) => entries.findIndex(([other]) => other === path) === index)
      .slice(0, MAX_POSITIONS)
  } catch { return [] }
}

export function getDocumentPosition(path: string): DocumentPosition | null {
  return getDocumentPositions().find(([stored]) => stored === path)?.[1] ?? null
}

// Clamps or omits parts readPosition would reject (a sub-pixel ratio past 1, an
// over-long heading id) so they never cost the whole entry.
export function setDocumentPosition(path: string, position: DocumentPosition): void {
  const { anchor, offset, top, cursor } = position
  const kept: DocumentPosition = { ratio: Math.min(Math.max(position.ratio, 0), 1) || 0 }
  if (anchor && anchor.length <= MAX_ANCHOR_LENGTH && isOffset(offset)) Object.assign(kept, { anchor, offset })
  if (isOffset(top) && isOffset(cursor)) Object.assign(kept, { top, cursor })
  const others = getDocumentPositions().filter(([stored]) => stored !== path)
  const entries = [[path, kept] as const, ...others].slice(0, MAX_POSITIONS)
  setStorageItem(KEYS.positions, JSON.stringify(entries.map(([stored, value]) => ({ path: stored, ...value }))))
}

export function clearDocumentPositions(): void {
  removeStorageItem(KEYS.positions)
}

// --- Maintenance ------------------------------------------------------------

export function resetPreferences(): void {
  for (const key of PREFERENCE_KEYS) removeStorageItem(key)
}

export function clearAppData(): void {
  for (const key of Object.values(KEYS)) removeStorageItem(key)
}
