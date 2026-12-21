import { invoke } from '@tauri-apps/api/core'
import {
  getRecentFiles, clearRecentFiles, getRecentFolders, clearRecentFolders,
  clearDocumentPositions, clearExplorerSessions,
  addRecentFile, addRecentFolderFile, getExplorerSession,
} from '../settings'

export type RecentSource = 'standalone' | 'browse' | 'passive' | { folder: string }

let revision = 0
let menuRequest = 0
let menuSync: Promise<void> | null = null

export function recentRevision(): number {
  return revision
}

export function recordRecentOpen(path: string, source: RecentSource, folder: string | null, started: number): void {
  if (started !== revision || source === 'passive') return
  if (source === 'standalone') addRecentFile(path)
  const root = typeof source === 'object' ? source.folder : folder
  if (root) addRecentFolderFile(root, path)
}

// Also clears reading positions and explorer state: they record what was opened too.
export function clearRecentItems(): void {
  revision++
  clearRecentFiles()
  clearRecentFolders()
  clearDocumentPositions()
  clearExplorerSessions()
}

// Includes successful intentional opens, not reloads or session restoration.
export async function syncRecentMenu(): Promise<void> {
  const request = ++menuRequest
  // Serialize rebuilds and coalesce waiting updates so a delayed older payload
  // cannot restore entries after Clear Recent Items.
  while (menuSync) {
    await menuSync
    if (request !== menuRequest) return
  }
  menuSync = invoke<void>('sync_recent_menu', {
    files: getRecentFiles(),
    folders: getRecentFolders().map(path => ({ path, files: getExplorerSession(path)?.recentFiles ?? [] })),
  }).catch((err: unknown) => { console.error(err) })
  await menuSync
  menuSync = null
}
