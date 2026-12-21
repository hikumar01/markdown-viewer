import { beforeEach, describe, expect, it, vi } from 'vitest'
import { FolderExplorer } from '../explorer/explorer'
import { __resetInvoke, __setInvokeImpl, __invokeCalls } from './stubs/tauri-core'
import { __emit, __resetEvents } from './stubs/tauri-event'
import { __getConfirmCalls, __resetDialog, __setConfirmResult } from './stubs/tauri-dialog'
import { addRecentFolder, getExplorerSession, getRecentFolders, setExplorerSession } from '../settings'
import { clearRecentItems } from '../features/recent'
import { initShellSync } from '../shellReport'

const HTML = `<div id="app"><main id="content">Current document</main>
  <button id="explorer-show"></button><aside id="explorer">
  <strong id="explorer-title"></strong><button id="explorer-refresh"></button>
  <button id="explorer-hide"></button><button id="explorer-close"></button>
  <input id="explorer-search" />
  <p id="explorer-status"></p><div id="folder-tree" role="tree"></div></aside></div>`

function listing(entries: Array<{ name: string; path: string; kind: string; reason?: string; targetPath?: string; isSymlink?: boolean }>, nextOffset: number | null = null) {
  return { entries, nextOffset, watchError: null }
}

beforeEach(() => {
  document.body.innerHTML = HTML
  localStorage.clear()
  __resetInvoke()
  __resetEvents()
  __setInvokeImpl((cmd, args) => {
    if (cmd === 'open_folder_dialog') return '/root'
    if (cmd === 'open_folder') return { id: 1, path: '/root', watchError: null }
    if (cmd === 'list_directory') return args?.path === '/root'
      ? listing([
        { name: 'nested', path: '/root/nested', kind: 'directory' },
        { name: '.hidden.txt', path: '/root/.hidden.txt', kind: 'text' },
        { name: 'image.png', path: '/root/image.png', kind: 'unsupported', reason: 'Unsupported file type' },
      ])
      : listing([{ name: 'readme.md', path: '/root/nested/readme.md', kind: 'markdown' }])
  })
})

describe('folder explorer', () => {
  it('does not restore recents when a folder open started before clearing completes', async () => {
    let finish: ((folder: { id: number; path: string; watchError: null }) => void) | undefined
    __setInvokeImpl(cmd => {
      if (cmd === 'open_folder') return new Promise(resolve => { finish = resolve })
      if (cmd === 'list_directory') return listing([])
    })
    const explorer = new FolderExplorer(async () => {})
    const opening = explorer.open('/root')
    await vi.waitFor(() => expect(finish).toBeDefined())
    clearRecentItems()
    finish?.({ id: 1, path: '/root', watchError: null })
    expect(await opening).toBe(true)
    explorer.setActive('/root/a.md')
    expect(getRecentFolders()).toEqual([])
    expect(getExplorerSession('/root')).toBeNull()
  })

  it('loads children lazily, preserves hierarchy, and opens supported files only', async () => {
    const open = vi.fn(async () => {})
    const explorer = new FolderExplorer(open)
    await explorer.open()
    expect(__invokeCalls.filter(c => c.cmd === 'list_directory').length).toBe(1)
    expect(document.querySelector('[data-path="/root/.hidden.txt"]')).not.toBeNull()
    const directory = document.querySelector<HTMLButtonElement>('[data-path="/root/nested"]')!
    directory.click()
    await vi.waitFor(() => expect(document.querySelector('[data-path="/root/nested/readme.md"]')).not.toBeNull())
    const markdown = document.querySelector<HTMLButtonElement>('[data-path="/root/nested/readme.md"]')!
    expect(markdown.getAttribute('aria-level')).toBe('2')
    markdown.click()
    expect(open).toHaveBeenCalledWith('/root/nested/readme.md', 1)
    const unsupported = document.querySelector<HTMLButtonElement>('[data-path="/root/image.png"]')!
    expect(unsupported.getAttribute('aria-disabled')).toBe('true')
    expect(unsupported.title).toContain('Unsupported file type')
    unsupported.click()
    expect(open).toHaveBeenCalledTimes(1)
    explorer.setActive('/root/nested/readme.md')
    expect(markdown.getAttribute('aria-selected')).toBe('true')
    document.querySelector<HTMLButtonElement>('[data-path="/root/nested"]')!.click()
    expect(document.querySelector('[data-path="/root/nested/readme.md"]')).toBeNull()
  })

  it('closing the folder leaves the current document untouched', async () => {
    const explorer = new FolderExplorer(async () => {})
    await explorer.open()
    await explorer.close()
    expect(document.getElementById('content')!.textContent).toBe('Current document')
    expect(document.getElementById('app')!.classList.contains('has-folder')).toBe(false)
    expect(document.getElementById('folder-tree')!.children.length).toBe(0)
  })

  it('checks View → Folder Explorer only while the explorer is shown', async () => {
    const explorer = new FolderExplorer(async () => {})
    initShellSync(() => ({
      document: null, dirty: false, editMode: false, canBack: false, canForward: false, tocVisible: false,
      theme: 'system', hasFolder: explorer.hasFolder, folderPath: explorer.currentFolder?.path ?? null, explorerShown: explorer.isShown,
    }))
    // What Rust last heard; View → Folder Explorer is enabled and checked from it.
    const menu = () => {
      const report = __invokeCalls.filter(c => c.cmd === 'sync_shell').pop()?.args?.report as
        { hasFolder: boolean; explorerShown: boolean } | undefined
      return { hasFolder: report?.hasFolder, explorerShown: report?.explorerShown }
    }
    // happy-dom's own API; resizing fires media-query change events.
    const setWidth = (width: number) =>
      (window as unknown as { happyDOM: { setViewport(size: { width: number }): void } }).happyDOM.setViewport({ width })
    await explorer.init()
    expect(menu()).toEqual({ hasFolder: false, explorerShown: false })
    await explorer.open()
    expect(menu()).toEqual({ hasFolder: true, explorerShown: true })
    document.getElementById('explorer-hide')!.click()
    expect(menu()).toEqual({ hasFolder: true, explorerShown: false })
    document.getElementById('explorer-show')!.click()
    expect(menu()).toEqual({ hasFolder: true, explorerShown: true })

    // The narrow layout shows the explorer only as an opened overlay.
    setWidth(500)
    await vi.waitFor(() => expect(menu()).toEqual({ hasFolder: true, explorerShown: false }))
    explorer.toggle()
    expect(menu()).toEqual({ hasFolder: true, explorerShown: true })
    explorer.toggle()
    expect(menu()).toEqual({ hasFolder: true, explorerShown: false })
    setWidth(1024)
    await vi.waitFor(() => expect(menu()).toEqual({ hasFolder: true, explorerShown: true }))

    await explorer.close()
    expect(menu()).toEqual({ hasFolder: false, explorerShown: false })
  })

  it('lists the folder under File → Open Recent as soon as it opens', async () => {
    addRecentFolder('/older')
    const explorer = new FolderExplorer(async () => {})
    await explorer.open()
    const menus = () => __invokeCalls.filter(c => c.cmd === 'sync_recent_menu').map(c => c.args!.folders)
    expect(menus()).toEqual([[{ path: '/root', files: [] }, { path: '/older', files: [] }]])
    await explorer.close()
    expect(getRecentFolders()).toEqual(['/root', '/older'])
  })

  it('offers to remove a recent folder that can no longer be opened', async () => {
    __resetDialog()
    addRecentFolder('/gone')
    addRecentFolder('/kept')
    __setInvokeImpl((cmd) => {
      if (cmd === 'open_folder') return Promise.reject('Folder not found')
    })
    __setConfirmResult(true)
    await new FolderExplorer(async () => {}).open('/gone')
    expect(__getConfirmCalls()[0]?.msg).toContain('Remove it from Open Recent?')
    expect(getRecentFolders()).toEqual(['/kept'])
    expect(__invokeCalls.filter(c => c.cmd === 'sync_recent_menu').pop()?.args?.folders).toEqual([{ path: '/kept', files: [] }])
  })

  it('shows failed listings with Retry instead of an empty folder', async () => {
    __setInvokeImpl((cmd) => {
      if (cmd === 'open_folder_dialog') return '/root'
      if (cmd === 'open_folder') return { id: 1, path: '/root', watchError: null }
      if (cmd === 'list_directory') return Promise.reject('Permission denied')
    })
    const explorer = new FolderExplorer(async () => {})
    await explorer.open()
    expect(document.getElementById('folder-tree')!.textContent).toContain('Permission denied — Retry')
  })

  it('ignores a pending listing after the folder is closed', async () => {
    let resolve!: (value: ReturnType<typeof listing>) => void
    __setInvokeImpl((cmd) => {
      if (cmd === 'open_folder_dialog') return '/root'
      if (cmd === 'open_folder') return { id: 1, path: '/root', watchError: null }
      if (cmd === 'list_directory') return new Promise(r => { resolve = r })
    })
    const explorer = new FolderExplorer(async () => {})
    const opening = explorer.open()
    await vi.waitFor(() => expect(resolve).toBeDefined())
    await explorer.close()
    resolve(listing([{ name: 'stale.txt', path: '/root/stale.txt', kind: 'text' }]))
    await opening
    expect(document.getElementById('folder-tree')!.children.length).toBe(0)
  })

  it('pages large listings and supports keyboard navigation', async () => {
    __setInvokeImpl((cmd, args) => {
      if (cmd === 'open_folder_dialog') return '/root'
      if (cmd === 'open_folder') return { id: 1, path: '/root', watchError: null }
      if (cmd === 'list_directory') return args?.offset === 0
        ? listing([{ name: 'a.txt', path: '/root/a.txt', kind: 'text' }], 1000)
        : listing([{ name: 'b.txt', path: '/root/b.txt', kind: 'text' }])
    })
    const explorer = new FolderExplorer(async () => {})
    await explorer.open()
    document.querySelector<HTMLButtonElement>('[data-action="more"]')!.click()
    await vi.waitFor(() => expect(document.querySelectorAll('[role="treeitem"]').length).toBe(2))
    const a = document.querySelector<HTMLButtonElement>('[data-path="/root/a.txt"]')!
    a.focus()
    a.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    expect((document.activeElement as HTMLElement).dataset.path).toBe('/root/b.txt')
  })

  it('retains loaded pages and selection when the directory is refreshed', async () => {
    __setInvokeImpl((cmd, args) => {
      if (cmd === 'open_folder') return { id: 1, path: '/root', watchError: null }
      if (cmd === 'list_directory') return args?.offset === 0
        ? listing([{ name: 'a.txt', path: '/root/a.txt', kind: 'text' }], 1000)
        : listing([{ name: 'b.txt', path: '/root/b.txt', kind: 'text' }])
    })
    const explorer = new FolderExplorer(async () => {})
    await explorer.open('/root')
    document.querySelector<HTMLButtonElement>('[data-action="more"]')!.click()
    await vi.waitFor(() => expect(document.querySelector('[data-path="/root/b.txt"]')).not.toBeNull())
    explorer.setActive('/root/b.txt')
    document.getElementById('explorer-refresh')!.click()
    await vi.waitFor(() => expect(__invokeCalls.filter(call => call.cmd === 'list_directory')).toHaveLength(4))
    await vi.waitFor(() => expect(document.querySelector('[data-path="/root/b.txt"]')?.getAttribute('aria-selected')).toBe('true'))
    await explorer.close()
  })

  it('reports invalid pagination instead of repeatedly requesting the same page', async () => {
    __setInvokeImpl(cmd => {
      if (cmd === 'open_folder') return { id: 1, path: '/root', watchError: null }
      if (cmd === 'list_directory') return listing([], 0)
    })
    const explorer = new FolderExplorer(async () => {})
    await explorer.open('/root')
    expect(document.getElementById('folder-tree')!.textContent).toContain('pagination did not advance')
    expect(__invokeCalls.filter(call => call.cmd === 'list_directory')).toHaveLength(1)
    await explorer.close()
  })

  it('refreshes for its own watcher events only', async () => {
    const explorer = new FolderExplorer(async () => {})
    await explorer.init()
    await explorer.open()
    __emit('folder-changed', 2)
    expect(__invokeCalls.filter(c => c.cmd === 'list_directory').length).toBe(1)
    __emit('folder-changed', 1)
    await vi.waitFor(() => expect(__invokeCalls.filter(c => c.cmd === 'list_directory').length).toBe(2))
    await explorer.close()
  })

  it('searches unexpanded names, shows relative paths, and ignores stale results', async () => {
    const resolve = new Map<string, (value: unknown) => void>()
    __setInvokeImpl((cmd, args) => {
      if (cmd === 'open_folder') return { id: 1, path: '/root', watchError: null }
      if (cmd === 'list_directory') return listing([])
      if (cmd === 'search_folder') return new Promise(r => { resolve.set(String(args?.query), r) })
    })
    const open = vi.fn(async () => {})
    const explorer = new FolderExplorer(open)
    await explorer.open('/root')
    const input = document.getElementById('explorer-search') as HTMLInputElement
    input.value = 'old'
    input.dispatchEvent(new Event('input'))
    await vi.waitFor(() => expect(resolve.has('old')).toBe(true))
    input.value = 'notes'
    input.dispatchEvent(new Event('input'))
    await vi.waitFor(() => expect(resolve.has('notes')).toBe(true))
    resolve.get('notes')!({ entries: [{ name: 'notes.txt', path: '/root/deep/notes.txt', kind: 'text' }], truncated: true, warnings: ['Unreadable folder'] })
    await vi.waitFor(() => expect(document.getElementById('folder-tree')!.textContent).toContain('deep/notes.txt'))
    resolve.get('old')!({ entries: [{ name: 'old.txt', path: '/root/old.txt', kind: 'text' }], truncated: false, warnings: [] })
    await Promise.resolve()
    expect(document.getElementById('folder-tree')!.textContent).not.toContain('old.txt')
    expect(document.getElementById('explorer-status')!.textContent).toContain('refine your query')
    expect(document.getElementById('explorer-status')!.textContent).toContain('Unreadable folder')
    document.querySelector<HTMLButtonElement>('[data-path="/root/deep/notes.txt"]')!.click()
    expect(open).toHaveBeenCalledWith('/root/deep/notes.txt', 1)
    input.value = ''
    input.dispatchEvent(new Event('input'))
    expect(__invokeCalls.some(c => c.cmd === 'cancel_folder_search')).toBe(true)
    await explorer.close()
  })

  it('reopening a folder restores its expansion and selection without opening a document', async () => {
    setExplorerSession({ root: '/root', expanded: ['/root', '/root/nested'], selected: '/root/nested/readme.md', focused: null, scrollTop: 0 })
    const open = vi.fn(async () => {})
    const explorer = new FolderExplorer(open)
    explorer.setActive('/root/nested/readme.md')
    await explorer.open('/root')
    expect(document.querySelector('[data-path="/root/nested/readme.md"]')?.getAttribute('aria-selected')).toBe('true')
    expect(open).not.toHaveBeenCalled()
    expect(getRecentFolders()).toEqual(['/root'])
    document.querySelector<HTMLButtonElement>('[data-path="/root/nested"]')!.click()
    await explorer.close()
    expect(getExplorerSession('/root')?.expanded).toEqual(['/root'])
    expect(getRecentFolders()).toEqual(['/root'])
  })

  it('does not remember a folder left open after Clear Recent Items until it is reopened', async () => {
    const explorer = new FolderExplorer(async () => {})
    await explorer.open('/root')
    clearRecentItems()
    explorer.setActive('/root/.hidden.txt')
    await explorer.close()
    expect(getExplorerSession('/root')).toBeNull()
    await explorer.open('/root')
    expect(getExplorerSession('/root')).not.toBeNull()
    await explorer.close()
  })

  it('does not apply one folder\'s state, or a saved selection that is no longer open, to another', async () => {
    setExplorerSession({ root: '/other', expanded: ['/other', '/root/nested'], selected: '/root/nested/readme.md', focused: null, scrollTop: 0 })
    const explorer = new FolderExplorer(async () => {})
    await explorer.open('/root')
    expect(document.querySelector('[data-path="/root/nested/readme.md"]')).toBeNull()
    await explorer.close()
    setExplorerSession({ root: '/root', expanded: ['/root'], selected: '/root/.hidden.txt', focused: null, scrollTop: 0 })
    await explorer.open('/root')
    expect(document.querySelector('[data-path="/root/.hidden.txt"]')?.getAttribute('aria-selected')).toBe('false')
    await explorer.close()
  })

  it('virtualizes large listings while keyboard End can reach an unmounted row', async () => {
    __setInvokeImpl((cmd) => {
      if (cmd === 'open_folder') return { id: 1, path: '/root', watchError: null }
      if (cmd === 'list_directory') return listing(Array.from({ length: 1000 }, (_, i) => ({ name: `${i}.txt`, path: `/root/${i}.txt`, kind: 'text' })))
    })
    const explorer = new FolderExplorer(async () => {})
    await explorer.open('/root')
    expect(document.querySelectorAll('[role="treeitem"]').length).toBeLessThan(50)
    const first = document.querySelector<HTMLButtonElement>('[data-path="/root/0.txt"]')!
    first.focus()
    const tree = document.getElementById('folder-tree')!
    tree.scrollTop = 10_000
    tree.dispatchEvent(new Event('scroll'))
    expect((document.activeElement as HTMLElement).dataset.path).toBe('/root/0.txt')
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    expect((document.activeElement as HTMLElement).dataset.path).toBe('/root/999.txt')
    expect(document.querySelectorAll('[role="treeitem"]').length).toBeLessThan(50)
    await explorer.close()
  })

  it('restores an expanded directory and selection beyond the first listing page', async () => {
    setExplorerSession({ root: '/root', expanded: ['/root', '/root/nested'], selected: '/root/nested/readme.md', focused: null, scrollTop: 0 })
    __setInvokeImpl((cmd, args) => {
      if (cmd === 'open_folder') return { id: 1, path: '/root', watchError: null }
      if (cmd === 'list_directory' && args?.path === '/root/nested') {
        return listing([{ name: 'readme.md', path: '/root/nested/readme.md', kind: 'markdown' }])
      }
      if (cmd === 'list_directory') return args?.offset === 0
        ? listing([{ name: 'a.txt', path: '/root/a.txt', kind: 'text' }], 1000)
        : listing([{ name: 'nested', path: '/root/nested', kind: 'directory' }])
    })
    const explorer = new FolderExplorer(async () => {})
    explorer.setActive('/root/nested/readme.md')
    await explorer.open('/root')
    expect(__invokeCalls).toContainEqual({ cmd: 'list_directory', args: { id: 1, path: '/root', offset: 1000 } })
    expect(document.querySelector('[data-path="/root/nested/readme.md"]')?.getAttribute('aria-selected')).toBe('true')
    await explorer.close()
  })

  it('highlights a supported symlink by the canonical document path', async () => {
    __setInvokeImpl(cmd => {
      if (cmd === 'open_folder') return { id: 1, path: '/root', watchError: null }
      if (cmd === 'list_directory') return listing([{ name: 'alias', path: '/root/alias', kind: 'text', targetPath: '/root/notes.txt', isSymlink: true }])
    })
    const explorer = new FolderExplorer(async () => {})
    await explorer.open('/root')
    explorer.setActive('/root/notes.txt')
    const alias = document.querySelector<HTMLElement>('[data-path="/root/alias"]')!
    expect(alias.getAttribute('aria-selected')).toBe('true')
    expect(alias.title).toContain('Symbolic link')
    await explorer.close()
  })

  it('counts documents under the folder, and link targets it lists, as in the folder', async () => {
    const link = (name: string, targetPath: string) =>
      ({ name, path: `/root/${name}`, kind: 'text', targetPath, isSymlink: true })
    __setInvokeImpl(cmd => {
      if (cmd === 'open_folder') return { id: 1, path: '/root', watchError: null }
      if (cmd === 'list_directory') return listing([link('listed', '/elsewhere/listed.txt')])
      if (cmd === 'search_folder') return { entries: [link('found', '/elsewhere/found.txt')], truncated: false, warnings: [] }
    })
    const explorer = new FolderExplorer(async () => {})
    expect(explorer.contains('/root/a.txt')).toBe(false)
    await explorer.open('/root')
    expect(explorer.contains('/root/deep/a.txt')).toBe(true)
    expect(explorer.contains('/rooted/a.txt')).toBe(false)
    expect(explorer.contains('/elsewhere/listed.txt')).toBe(true)
    expect(explorer.contains('/elsewhere/found.txt')).toBe(false)
    const input = document.getElementById('explorer-search') as HTMLInputElement
    input.value = 'found'
    input.dispatchEvent(new Event('input'))
    await vi.waitFor(() => expect(explorer.contains('/elsewhere/found.txt')).toBe(true))
    await explorer.close()
    expect(explorer.contains('/root/deep/a.txt')).toBe(false)
  })
})
