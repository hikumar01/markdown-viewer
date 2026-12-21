import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { message as dialogMessage, confirm as dialogConfirm } from '@tauri-apps/plugin-dialog'
import { debounce } from '../debounce'
import { isAccessDeclined } from '../document'
import { recentRevision, syncRecentMenu } from '../features/recent'
import { syncShell } from '../shellReport'
import {
  getLastOpenDir, getRecentFolders, addRecentFolder, removeRecentFolder,
  getExplorerSession, setExplorerSession,
} from '../settings'
import { VirtualTree } from './virtualTree'

// Must match app.css's narrow layout, where the explorer is an overlay.
const NARROW_LAYOUT = '(max-width: 760px)'

interface Folder { id: number; path: string; watchError: string | null }
interface Entry {
  name: string
  path: string
  kind: 'directory' | 'markdown' | 'text' | 'unsupported'
  reason: string | null
  targetPath?: string | null
  isSymlink?: boolean
}
interface Listing { entries: Entry[]; nextOffset: number | null; watchError: string | null }
interface Directory extends Listing { loading: boolean; error: string | null; pages: number }
interface SearchResults { entries: Entry[]; truncated: boolean; warnings: string[] }
interface Row {
  path: string
  parent: string
  depth: number
  entry?: Entry
  action?: 'retry' | 'more'
  label?: string
  disabled?: boolean
  position?: number
  size?: number
}

function within(root: string, path: string): boolean {
  const base = root.replace(/\\/g, '/').replace(/\/$/, '')
  const normalized = path.replace(/\\/g, '/')
  return normalized === base || normalized.startsWith(`${base}/`)
}

export class FolderExplorer {
  private folder: Folder | null = null
  private readonly directories = new Map<string, Directory>()
  private readonly expanded = new Set<string>()
  private selected: string | null = null
  private focused: string | null = null
  private generation = 0
  private searchGeneration = 0
  private opening = false
  private refreshing = false
  private refreshPending = false
  private rows: Row[] = []
  private searchResults: Entry[] | null = null
  private readonly tree = document.getElementById('folder-tree')!
  private readonly status = document.getElementById('explorer-status')!
  private readonly title = document.getElementById('explorer-title')!
  private readonly searchInput = document.getElementById('explorer-search') as HTMLInputElement
  private readonly virtual = new VirtualTree(this.tree, (row: Row) => this.createRow(row),
    row => JSON.stringify([row.path, row.action ?? '']))
  private readonly refreshLater = debounce(() => this.refresh(), 300)
  private readonly searchLater = debounce(() => { this.search().catch(console.error) }, 250)
  private readonly persistLater = debounce(() => this.persist(), 100)
  private readonly onOpen: (path: string, folderId: number) => Promise<void>

  // `requestClose` backs the close button; it defaults to closing just the folder.
  constructor(onOpen: (path: string, folderId: number) => Promise<void>, requestClose?: () => Promise<void>) {
    this.onOpen = onOpen
    const close = requestClose ?? (() => this.close())
    document.getElementById('explorer-refresh')!.addEventListener('click', () => this.refresh())
    document.getElementById('explorer-close')!.addEventListener('click', () => { close().catch(console.error) })
    document.getElementById('explorer-hide')!.addEventListener('click', () => this.toggle())
    document.getElementById('explorer-show')!.addEventListener('click', () => this.toggle())
    this.searchInput.addEventListener('input', () => {
      this.cancelSearch()
      this.searchResults = null
      this.tree.scrollTop = 0
      if (this.searchInput.value.trim()) {
        this.status.textContent = 'Searching…'
        this.rows = []
        this.virtual.setRows([])
        this.searchLater()
      } else {
        this.status.textContent = this.folder?.watchError ?? ''
        this.render()
      }
    })
    this.searchInput.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        this.searchInput.value = ''
        this.searchInput.dispatchEvent(new Event('input'))
      }
    })
    this.tree.addEventListener('click', e => {
      const row = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-index]') : null
      const item = row ? this.rows[Number(row.dataset.index)] : undefined
      if (item) this.activate(item).catch(console.error)
    })
    this.tree.addEventListener('keydown', e => this.onKey(e))
    this.tree.addEventListener('focusin', e => {
      if (e.target instanceof HTMLElement) this.focused = e.target.dataset.path ?? null
      this.persistLater()
    })
    this.tree.addEventListener('scroll', () => this.persistLater())
    window.addEventListener('pagehide', () => this.persist())
    // Crossing the narrow breakpoint shows or hides the explorer.
    window.matchMedia(NARROW_LAYOUT).addEventListener('change', () => syncShell())
  }

  async init(): Promise<void> {
    await listen<number>('folder-changed', ({ payload }) => {
      if (payload === this.folder?.id) this.refreshLater()
    })
    await listen<number>('folder-watch-error', ({ payload }) => {
      if (payload === this.folder?.id) {
        this.folder.watchError = 'Live updates unavailable; use Refresh.'
        this.status.textContent = this.folder.watchError
      }
    })
  }

  // Restores saved expansion, selection and scroll; resolves true once open.
  async open(path?: string): Promise<boolean> {
    if (this.opening) return false
    this.opening = true
    const generation = this.generation
    const revision = recentRevision()
    try {
      path ??= await invoke<string | null>('open_folder_dialog', {
        startDir: this.folder?.path ?? getLastOpenDir(),
      }) ?? undefined
      if (!path || generation !== this.generation) return false
      const folder = await invoke<Folder>('open_folder', { path })
      if (generation !== this.generation) { await invoke('close_folder'); return false }
      const restored = getExplorerSession(folder.path)
      this.cancelSearch()
      this.refreshLater.cancel()
      this.persistLater.cancel()
      this.persist()
      this.folder = folder
      this.generation++
      this.directories.clear()
      this.expanded.clear()
      this.expanded.add(folder.path)
      this.searchInput.value = ''
      this.searchResults = null
      this.focused = restored?.focused ?? null
      this.tree.scrollTop = 0
      this.title.textContent = folder.path.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? folder.path
      this.title.title = folder.path
      this.status.textContent = folder.watchError ?? ''
      const app = document.getElementById('app')!
      app.classList.add('has-folder')
      app.classList.remove('explorer-hidden')
      app.classList.toggle('explorer-mobile-open', window.matchMedia(NARROW_LAYOUT).matches)
      if (revision === recentRevision()) addRecentFolder(folder.path)
      syncRecentMenu()
      syncShell()
      await this.load(folder.path)
      if (restored && folder === this.folder) {
        for (const expanded of restored.expanded.filter(p => within(folder.path, p)).sort((a, b) => a.length - b.length)) {
          if (folder !== this.folder) return false
          await this.reveal(expanded, true)
        }
        // Selection follows the open document; reveal it only if it was selected here last time.
        if (this.selected && this.selected === restored.selected && within(folder.path, this.selected)) {
          await this.reveal(this.selected)
        }
        this.tree.scrollTop = restored.scrollTop
        this.render()
      }
      this.persist()
      return folder === this.folder
    } catch (err) {
      if (isAccessDeclined(err)) return false
      if (path && getRecentFolders().includes(path)) {
        const remove = await dialogConfirm(`Could not open folder:\n${path}\n${err}\n\nRemove it from Open Recent?`,
          { title: 'Open Folder Failed', kind: 'warning', okLabel: 'Remove', cancelLabel: 'Keep' })
        if (remove) { removeRecentFolder(path); syncRecentMenu() }
      } else {
        await dialogMessage(`Could not open folder:\n${err}`, { title: 'Open Folder Failed', kind: 'error' })
      }
      return false
    } finally { this.opening = false }
  }

  async close(): Promise<void> {
    this.persist()
    this.generation++
    this.cancelSearch()
    await invoke('close_folder')
    this.folder = null
    this.directories.clear()
    this.expanded.clear()
    this.refreshLater.cancel()
    this.persistLater.cancel()
    this.refreshPending = false
    this.rows = []
    this.virtual.setRows([])
    document.getElementById('app')!.classList.remove('has-folder', 'explorer-hidden', 'explorer-mobile-open')
    syncShell()
  }

  get currentFolder(): Readonly<Folder> | null {
    return this.folder
  }

  toggle(): void {
    if (!this.folder) return
    document.getElementById('app')!.classList.toggle(
      window.matchMedia(NARROW_LAYOUT).matches ? 'explorer-mobile-open' : 'explorer-hidden')
    syncShell()
  }

  get hasFolder(): boolean {
    return this.folder !== null
  }

  // Mirrors the CSS visibility rules of each layout.
  get isShown(): boolean {
    const app = document.getElementById('app')!
    return this.folder !== null && (window.matchMedia(NARROW_LAYOUT).matches
      ? app.classList.contains('explorer-mobile-open')
      : !app.classList.contains('explorer-hidden'))
  }

  setActive(path: string | null): void {
    this.selected = path
    for (const element of this.tree.querySelectorAll<HTMLElement>('[role="treeitem"]')) {
      const row = this.rows[Number(element.dataset.index)]
      element.setAttribute('aria-selected', String(row?.entry && this.isSelected(row.entry)))
    }
    this.persist()
  }

  // Includes targets of listed links: a document opened via a link has its target's path.
  contains(path: string): boolean {
    if (!this.folder) return false
    if (within(this.folder.path, path)) return true
    const linked = (entries: Entry[]) => entries.some(entry => entry.targetPath === path)
    return [...this.directories.values()].some(directory => linked(directory.entries))
      || linked(this.searchResults ?? [])
  }

  private isSelected(entry: Entry): boolean {
    return entry.path === this.selected || (entry.targetPath != null && entry.targetPath === this.selected)
  }

  // Only folders in Open Recent are remembered, so Clear Recent Items sticks.
  private persist(): void {
    if (this.folder && getRecentFolders().includes(this.folder.path)) setExplorerSession({
      root: this.folder.path, expanded: [...this.expanded], selected: this.selected,
      focused: this.focused, scrollTop: this.tree.scrollTop,
    })
  }

  private cancelSearch(): void {
    this.searchLater.cancel()
    const request = ++this.searchGeneration
    if (this.folder) invoke('cancel_folder_search', { id: this.folder.id, request }).catch(console.error)
  }

  private async search(): Promise<void> {
    const folder = this.folder
    const query = this.searchInput.value.trim()
    if (!folder || !query) return
    const request = ++this.searchGeneration
    try {
      const results = await invoke<SearchResults>('search_folder', { id: folder.id, request, query })
      if (folder !== this.folder || request !== this.searchGeneration) return
      this.searchResults = results.entries
      this.status.textContent = [
        `${results.entries.length} matches`,
        results.truncated ? '500-result limit reached; refine your query.' : '',
        ...results.warnings, folder.watchError,
      ].filter(Boolean).join('\n')
      this.render()
    } catch (err) {
      if (folder !== this.folder || request !== this.searchGeneration) return
      this.searchResults = []
      this.status.textContent = `Search failed: ${err}. Use Refresh to retry.`
      this.render()
    }
  }

  private async load(path: string, more = false): Promise<void> {
    const folder = this.folder
    if (!folder) return
    const previous = this.directories.get(path)
    const state: Directory = {
      entries: previous?.entries.slice() ?? [], nextOffset: null, watchError: null,
      loading: true, error: null, pages: previous?.pages ?? 1,
    }
    this.directories.set(path, state)
    this.render()
    try {
      const entries = new Map((more ? state.entries : []).map(entry => [entry.path, entry]))
      const targetPages = more ? 1 : previous?.pages ?? 1
      let offset = more ? previous?.nextOffset ?? 0 : 0
      let pages = more ? previous?.pages ?? 0 : 0
      for (let page = 0; page < targetPages; page++) {
        const listing = await invoke<Listing>('list_directory', { id: folder.id, path, offset })
        if (folder !== this.folder || this.directories.get(path) !== state) return
        if (listing.nextOffset !== null && (!Number.isSafeInteger(listing.nextOffset) || listing.nextOffset <= offset)) {
          throw new Error('Folder listing pagination did not advance')
        }
        for (const entry of listing.entries) entries.set(entry.path, entry)
        state.nextOffset = listing.nextOffset
        state.watchError = listing.watchError ?? state.watchError
        pages++
        if (listing.nextOffset === null) break
        offset = listing.nextOffset
      }
      state.entries = [...entries.values()]
      state.pages = pages
      if (state.watchError) {
        folder.watchError = state.watchError
        this.status.textContent = state.watchError
      }
    } catch (err) {
      if (folder !== this.folder || this.directories.get(path) !== state) return
      state.error = String(err)
    }
    state.loading = false
    this.render()
  }

  private async reveal(path: string, expand = false): Promise<void> {
    const folder = this.folder
    if (!folder || !within(folder.path, path)) return
    const relative = path.slice(folder.path.length).replace(/^[\\/]/, '').split(/[\\/]/).filter(Boolean)
    const separator = folder.path.includes('\\') ? '\\' : '/'
    let parent = folder.path
    for (let index = 0; index < relative.length; index++) {
      if (folder !== this.folder) return
      this.expanded.add(parent)
      if (!this.directories.has(parent)) await this.load(parent)
      const child = `${parent.replace(/[\\/]$/, '')}${separator}${relative[index]}`
      let directory = this.directories.get(parent)
      while (directory && !directory.loading && !directory.error
        && !directory.entries.some(e => e.path === child) && directory.nextOffset !== null) {
        await this.load(parent, true)
        if (folder !== this.folder) return
        directory = this.directories.get(parent)
      }
      const entry = directory?.entries.find(e => e.path === child)
      if (!entry) break
      if (entry.kind === 'directory' && (expand || index < relative.length - 1)) {
        this.expanded.add(child)
        if (!this.directories.has(child)) await this.load(child)
      }
      parent = child
    }
    this.render()
  }

  private refresh(): void {
    const folder = this.folder
    if (!folder) return
    if (this.searchInput.value.trim()) {
      this.cancelSearch()
      this.status.textContent = 'Searching…'
      this.search().catch(console.error)
      return
    }
    if (this.refreshing) { this.refreshPending = true; return }
    this.refreshing = true
    const paths = Array.from(this.expanded)
    let index = 0
    const worker = async (): Promise<void> => {
      while (index < paths.length && folder === this.folder) await this.load(paths[index++]!)
    }
    Promise.all(Array.from({ length: Math.min(4, paths.length) }, worker)).finally(() => {
      this.refreshing = false
      if (this.refreshPending) { this.refreshPending = false; this.refresh() }
    }).catch(console.error)
  }

  private render(): void {
    if (!this.folder) return
    const rows: Row[] = []
    if (this.searchInput.value.trim()) {
      for (const [index, entry] of (this.searchResults ?? []).entries()) {
        rows.push({ path: entry.path, parent: this.folder.path, depth: 0, entry, position: index + 1, size: this.searchResults?.length })
      }
    } else {
      const pending = [{ path: this.folder.path, depth: 0, index: 0 }]
      while (pending.length) {
        const frame = pending[pending.length - 1]!
        const { path, depth } = frame
        const directory = this.directories.get(path)
        if (!directory) { pending.pop(); continue }
        const entry = directory.entries[frame.index]
        if (entry) {
          rows.push({ path: entry.path, parent: path, depth, entry, position: frame.index + 1,
            size: directory.nextOffset === null ? directory.entries.length : -1 })
          frame.index++
          if (entry.kind === 'directory' && this.expanded.has(entry.path)) {
            pending.push({ path: entry.path, depth: depth + 1, index: 0 })
          }
          continue
        }
        if (directory.loading || directory.error || directory.nextOffset !== null || directory.entries.length === 0) {
          rows.push({ path, parent: path, depth, action: directory.error ? 'retry' : 'more',
            disabled: directory.loading || (!directory.error && directory.nextOffset === null),
            label: directory.loading ? 'Loading…' : directory.error ? `${directory.error} — Retry`
              : directory.nextOffset !== null ? 'Load more…' : 'Empty folder' })
        }
        pending.pop()
      }
    }
    this.rows = rows
    this.virtual.setRows(rows, this.focused === null ? undefined : JSON.stringify([this.focused, '']))
    this.persistLater()
  }

  private createRow(item: Row): HTMLButtonElement {
    const row = document.createElement('button')
    row.type = 'button'
    row.dataset.path = item.path
    row.dataset.parent = item.parent
    row.style.paddingLeft = `${item.depth * 16 + 8}px`
    if (!item.entry) {
      row.className = 'tree-status'
      row.dataset.action = item.action
      row.disabled = item.disabled ?? false
      row.textContent = item.label ?? ''
      row.title = row.textContent
      return row
    }
    const entry = item.entry
    row.className = `tree-row tree-${entry.kind}`
    row.dataset.kind = entry.kind
    row.setAttribute('role', 'treeitem')
    row.setAttribute('aria-level', String(item.depth + 1))
    row.setAttribute('aria-posinset', String(item.position))
    row.setAttribute('aria-setsize', String(item.size))
    row.setAttribute('aria-selected', String(this.isSelected(entry)))
    if (entry.kind === 'directory') row.setAttribute('aria-expanded',
      String(!this.searchInput.value.trim() && this.expanded.has(entry.path)))
    if (entry.kind === 'unsupported') row.setAttribute('aria-disabled', 'true')
    row.title = `${entry.path}${entry.isSymlink ? `\nSymbolic link → ${entry.targetPath ?? 'unavailable target'}` : ''}${entry.reason ? `\n${entry.reason}` : ''}`
    const icon = entry.kind === 'directory' ? (this.expanded.has(entry.path) ? '▾ 📂' : '▸ 📁')
      : entry.kind === 'unsupported' ? '  ⊘' : '  ▤'
    const name = this.searchInput.value.trim() && this.folder
      ? entry.path.slice(this.folder.path.length).replace(/^[\\/]/, '') : entry.name
    row.textContent = `${icon}${entry.isSymlink ? ' ↗' : ''} ${name}`
    return row
  }

  private async activate(row: Row): Promise<void> {
    if (row.action) { await this.load(row.path, row.action === 'more'); return }
    const entry = row.entry
    if (!entry || !this.folder) return
    if (entry.kind === 'directory') {
      if (this.searchInput.value.trim()) {
        this.searchInput.value = ''
        this.cancelSearch()
        this.searchResults = null
        this.status.textContent = this.folder.watchError ?? ''
        await this.reveal(entry.path, true)
        this.virtual.focus(this.rows.findIndex(item => item.path === entry.path))
      } else if (this.expanded.has(entry.path)) {
        this.expanded.delete(entry.path)
        this.render()
      } else {
        this.expanded.add(entry.path)
        await this.load(entry.path)
      }
      this.persist()
    } else if (entry.kind !== 'unsupported') {
      const folder = this.folder
      await this.onOpen(entry.path, folder.id)
      // Persist the alias hierarchy too, so selection is visible after restart.
      if (folder === this.folder && this.isSelected(entry)) {
        await this.reveal(entry.path)
        this.persist()
      }
    }
  }

  private onKey(e: KeyboardEvent): void {
    const element = e.target instanceof HTMLElement ? e.target : null
    const index = element ? Number(element.dataset.index) : -1
    const row = this.rows[index]
    if (!row?.entry) return
    const indices = this.rows.flatMap((item, i) => item.entry ? [i] : [])
    const position = indices.indexOf(index)
    let next: number | undefined
    if (e.key === 'ArrowDown') next = indices[Math.min(position + 1, indices.length - 1)]
    else if (e.key === 'ArrowUp') next = indices[Math.max(0, position - 1)]
    else if (e.key === 'Home') next = indices[0]
    else if (e.key === 'End') next = indices[indices.length - 1]
    else if (e.key === 'ArrowRight') {
      if (row.entry.kind === 'directory' && (this.searchInput.value.trim() || !this.expanded.has(row.path))) {
        this.activate(row).catch(console.error)
      }
      else if (this.rows[index + 1]?.parent === row.path) next = index + 1
    } else if (e.key === 'ArrowLeft') {
      if (this.expanded.has(row.path)) this.activate(row).catch(console.error)
      else next = this.rows.findIndex(item => item.entry && item.path === row.parent)
    } else return
    e.preventDefault()
    if (next !== undefined && next >= 0) this.virtual.focus(next)
  }
}
