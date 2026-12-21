import { describe, it, expect, beforeEach } from 'vitest'
import { clearRecentItems, syncRecentMenu, recentRevision, recordRecentOpen } from '../features/recent'
import {
  addRecentFile, getRecentFiles, addRecentFolder, getRecentFolders,
  getDocumentPosition, setDocumentPosition, getExplorerSession, setExplorerSession,
  addRecentFolderFile,
} from '../settings'
import { __invokeCalls, __resetInvoke, __setInvokeImpl } from './stubs/tauri-core'

beforeEach(() => {
  localStorage.clear()
  __resetInvoke()
})

describe('Open Recent menu', () => {
  it('sends empty lists when nothing was opened', async () => {
    await syncRecentMenu()
    expect(__invokeCalls).toEqual([
      { cmd: 'sync_recent_menu', args: { files: [], folders: [] } },
    ])
  })

  it('lists what was just opened, newest first, including the open file and folder', async () => {
    addRecentFile('/a.md')
    addRecentFolder('/x')
    addRecentFile('/b.md')
    addRecentFolder('/y')
    await syncRecentMenu()
    expect(__invokeCalls).toEqual([
      { cmd: 'sync_recent_menu', args: { files: ['/b.md', '/a.md'], folders: [{ path: '/y', files: [] }, { path: '/x', files: [] }] } },
    ])
  })

  it('sends every stored entry, 10 files and 5 folders at most', async () => {
    for (let i = 0; i < 12; i++) addRecentFile(`/f${i}.md`)
    for (let i = 0; i < 7; i++) addRecentFolder(`/d${i}`)
    await syncRecentMenu()
    expect(__invokeCalls[0]!.args).toEqual({
      files: Array.from({ length: 10 }, (_, i) => `/f${11 - i}.md`),
      folders: ['/d6', '/d5', '/d4', '/d3', '/d2'].map(path => ({ path, files: [] })),
    })
  })

  it('includes separate histories for closed folders without changing folder order', async () => {
    addRecentFolder('/a')
    addRecentFolderFile('/a', '/a/sub/setup.md')
    addRecentFolder('/b')
    addRecentFolderFile('/b', '/b/setup.md')
    recordRecentOpen('/a/other/setup.md', { folder: '/a' }, '/b', recentRevision())
    await syncRecentMenu()
    expect(__invokeCalls[0]!.args).toEqual({
      files: [],
      folders: [
        { path: '/b', files: ['/b/setup.md'] },
        { path: '/a', files: ['/a/other/setup.md', '/a/sub/setup.md'] },
      ],
    })
  })

  it('serializes menu updates so a delayed rebuild cannot undo clearing', async () => {
    let finish: (() => void) | undefined
    __setInvokeImpl(() => new Promise<void>(resolve => { finish = resolve }))
    addRecentFile('/a.md')
    const older = syncRecentMenu()
    clearRecentItems()
    const cleared = syncRecentMenu()
    expect(__invokeCalls).toHaveLength(1)
    __setInvokeImpl(() => undefined)
    finish?.()
    await Promise.all([older, cleared])
    expect(__invokeCalls[1]!.args).toEqual({ files: [], folders: [] })
  })
})

describe('recording intent', () => {
  it('records explicit opens in both lists but browsing only in the owning folder', () => {
    addRecentFolder('/docs')
    recordRecentOpen('/docs/open.md', 'standalone', '/docs', recentRevision())
    recordRecentOpen('/docs/browse.md', 'browse', '/docs', recentRevision())
    recordRecentOpen('/outside.md', 'browse', '/docs', recentRevision())
    recordRecentOpen('/outside.md', 'standalone', '/docs', recentRevision())
    recordRecentOpen('/docs/restore.md', 'passive', '/docs', recentRevision())
    expect(getRecentFiles()).toEqual(['/outside.md', '/docs/open.md'])
    expect(getExplorerSession('/docs')?.recentFiles).toEqual(['/docs/browse.md', '/docs/open.md'])
  })

  it('ignores completions started before clearing, even if a folder was reopened', () => {
    addRecentFolder('/docs')
    const started = recentRevision()
    clearRecentItems()
    addRecentFolder('/docs')
    recordRecentOpen('/docs/late.md', 'standalone', '/docs', started)
    expect(getRecentFiles()).toEqual([])
    expect(getExplorerSession('/docs')).toBeNull()
  })
})

describe('Clear Recent Items', () => {
  it('empties recent files and folders, reading positions and explorer state', () => {
    addRecentFile('/a.md')
    addRecentFolder('/docs')
    setDocumentPosition('/a.md', { ratio: 0.5 })
    setExplorerSession({ root: '/docs', expanded: ['/docs'], selected: null, focused: null, scrollTop: 0 })
    addRecentFolderFile('/docs', '/docs/a.md')
    addRecentFolder('/other')
    addRecentFolderFile('/other', '/other/a.md')
    clearRecentItems()
    expect(getRecentFiles()).toEqual([])
    expect(getRecentFolders()).toEqual([])
    expect(getDocumentPosition('/a.md')).toBeNull()
    expect(getExplorerSession('/docs')).toBeNull()
    expect(getExplorerSession('/other')).toBeNull()
  })
})
