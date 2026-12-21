import { describe, it, expect, beforeEach } from 'vitest'
import {
  KEYS,
  getThemePreference,
  setThemePreference,
  hasThemePreference,
  getTocVisible,
  setTocVisible,
  getRecentFiles,
  addRecentFile,
  removeRecentFile,
  clearRecentFiles,
  getLastFile,
  setLastFile,
  clearLastFile,
  getLastOpenDir,
  setLastOpenDir,
  getRecentFolders, addRecentFolder, removeRecentFolder,
  getExplorerSession, setExplorerSession, clearExplorerSessions,
  addRecentFolderFile, removeRecentFileEverywhere, folderRelativePath,
  getDocumentPosition, setDocumentPosition, clearDocumentPositions,
  resetPreferences, clearAppData,
} from '../settings'

beforeEach(() => {
  localStorage.clear()
})

describe('theme preference', () => {
  it("defaults to 'system' and reports no stored preference", () => {
    expect(getThemePreference()).toBe('system')
    expect(hasThemePreference()).toBe(false)
  })

  it('round-trips a preference and reports it as stored', () => {
    setThemePreference('dark')
    expect(getThemePreference()).toBe('dark')
    expect(hasThemePreference()).toBe(true)
    expect(localStorage.getItem(KEYS.theme)).toBe('dark')
  })

  it("normalizes a garbage stored value to 'system'", () => {
    localStorage.setItem(KEYS.theme, 'rainbow')
    expect(getThemePreference()).toBe('system')
  })
})

describe('toc visibility', () => {
  it('defaults to visible when unset', () => {
    expect(getTocVisible()).toBe(true)
  })

  it('persists closed as the string "closed" and reads it back', () => {
    setTocVisible(false)
    expect(localStorage.getItem(KEYS.toc)).toBe('closed')
    expect(getTocVisible()).toBe(false)
    setTocVisible(true)
    expect(localStorage.getItem(KEYS.toc)).toBe('open')
    expect(getTocVisible()).toBe(true)
  })
})

describe('recent files', () => {
  it('returns [] when unset or malformed', () => {
    expect(getRecentFiles()).toEqual([])
    localStorage.setItem(KEYS.recent, 'not json')
    expect(getRecentFiles()).toEqual([])
    localStorage.setItem(KEYS.recent, '{"not":"an array"}')
    expect(getRecentFiles()).toEqual([])
  })

  it('filters non-string, empty and duplicate entries', () => {
    localStorage.setItem(KEYS.recent, JSON.stringify(['/a.md', 3, null, '', '/b.md', '/a.md', { x: 1 }]))
    expect(getRecentFiles()).toEqual(['/a.md', '/b.md'])
  })

  it('puts the newest first, moves a reopened file to the front, and removes or clears', () => {
    addRecentFile('/a.md')
    addRecentFile('/b.md')
    addRecentFile('/a.md')
    expect(getRecentFiles()).toEqual(['/a.md', '/b.md'])
    removeRecentFile('/missing.md')
    removeRecentFile('/a.md')
    expect(getRecentFiles()).toEqual(['/b.md'])
    clearRecentFiles()
    expect(getRecentFiles()).toEqual([])
  })

  it('keeps the 10 newest, trimming a longer list stored by an earlier release', () => {
    localStorage.setItem(KEYS.recent, JSON.stringify(Array.from({ length: 50 }, (_, i) => `/old${i}.md`)))
    expect(getRecentFiles()).toHaveLength(10)
    addRecentFile('/new.md')
    expect(getRecentFiles()).toEqual(['/new.md', ...Array.from({ length: 9 }, (_, i) => `/old${i}.md`)])
    expect(JSON.parse(localStorage.getItem(KEYS.recent)!)).toHaveLength(10)
  })
})

describe('last file / last-open dir', () => {
  it('returns null when unset', () => {
    expect(getLastFile()).toBeNull()
    expect(getLastOpenDir()).toBeNull()
  })

  it('round-trips and clears the last file', () => {
    setLastFile('/x.md')
    expect(getLastFile()).toBe('/x.md')
    clearLastFile()
    expect(getLastFile()).toBeNull()
  })

  it('round-trips the last-open dir', () => {
    setLastOpenDir('/dir/x.md')
    expect(getLastOpenDir()).toBe('/dir/x.md')
  })
})

describe('explorer persistence', () => {
  it('deduplicates recent folders, moves reopened folders to the front, and keeps 5', () => {
    for (let index = 0; index < 7; index++) addRecentFolder(`/folder-${index}`)
    addRecentFolder('/folder-3')
    expect(getRecentFolders()).toEqual(['/folder-3', '/folder-6', '/folder-5', '/folder-4', '/folder-2'])
    removeRecentFolder('/folder-3')
    expect(getRecentFolders()).not.toContain('/folder-3')
  })

  const session = (root: string) => ({ root, expanded: [root, `${root}/sub`], selected: `${root}/sub/a.txt`, focused: null, scrollTop: 32 })

  it('keeps explorer state per folder, newest first, for as many folders as Open Recent', () => {
    for (let index = 0; index < 7; index++) setExplorerSession(session(`/f${index}`))
    setExplorerSession({ ...session('/f3'), scrollTop: 8 })
    expect(getExplorerSession('/f3')?.scrollTop).toBe(8)
    expect(getExplorerSession('/f6')).toEqual({ ...session('/f6'), recentFiles: [] })
    expect(getExplorerSession('/f1')).toBeNull()
    expect(JSON.parse(localStorage.getItem(KEYS.explorer)!).map((s: { root: string }) => s.root))
      .toEqual(['/f3', '/f6', '/f5', '/f4', '/f2'])
    clearExplorerSessions()
    expect(getExplorerSession('/f3')).toBeNull()
  })

  it('forgets a folder\'s explorer state when it leaves Open Recent', () => {
    addRecentFolder('/a')
    setExplorerSession(session('/a'))
    setExplorerSession(session('/b'))
    removeRecentFolder('/a')
    expect(getExplorerSession('/a')).toBeNull()
    expect(getExplorerSession('/b')).toEqual({ ...session('/b'), recentFiles: [] })
  })

  it('reads the single session stored by earlier releases and skips malformed entries', () => {
    localStorage.setItem(KEYS.explorer, JSON.stringify(session('/root')))
    expect(getExplorerSession('/root')).toEqual({ ...session('/root'), recentFiles: [] })
    localStorage.setItem(KEYS.explorer, JSON.stringify([
      { ...session('/bad1'), expanded: ['/bad1', 1] },
      { ...session('/bad2'), scrollTop: -1 },
      null,
      session('/ok'),
    ]))
    expect(getExplorerSession('/bad1')).toBeNull()
    expect(getExplorerSession('/bad2')).toBeNull()
    expect(getExplorerSession('/ok')).toEqual({ ...session('/ok'), recentFiles: [] })
    localStorage.setItem(KEYS.explorer, '{not json')
    expect(getExplorerSession('/ok')).toBeNull()
  })

  it('keeps bounded, deduplicated folder history without explorer snapshots overwriting it', () => {
    addRecentFolder('/docs')
    setExplorerSession(session('/docs'))
    const snapshot = getExplorerSession('/docs')!
    for (let index = 0; index < 12; index++) addRecentFolderFile('/docs', `/docs/${index}.md`)
    addRecentFolderFile('/docs', '/docs/3.md')
    addRecentFolderFile('/docs', '/docs-other/outside.md')
    addRecentFolderFile('/docs', '/docs/../outside.md')
    addRecentFolderFile('/forgotten', '/forgotten/a.md')
    setExplorerSession({ ...snapshot, scrollTop: 64 })
    expect(getExplorerSession('/docs')?.recentFiles).toEqual([
      '/docs/3.md', ...Array.from({ length: 10 }, (_, index) => `/docs/${11 - index}.md`).filter(path => path !== '/docs/3.md'),
    ])
    expect(getExplorerSession('/docs')?.scrollTop).toBe(64)
    expect(getExplorerSession('/forgotten')).toBeNull()
    clearExplorerSessions()
    setExplorerSession(snapshot)
    expect(getExplorerSession('/docs')?.recentFiles).toEqual([])
  })

  it('filters malformed folder history without losing older explorer state', () => {
    localStorage.setItem(KEYS.explorer, JSON.stringify({
      ...session('/docs'), recentFiles: ['/docs/a.md', 1, '', '/docs/a.md', '/docs2/b.md', '/docs/../b.md'],
    }))
    expect(getExplorerSession('/docs')).toEqual({ ...session('/docs'), recentFiles: ['/docs/a.md'] })
    expect(folderRelativePath('/docs', '/docs/sub/setup.md')).toBe('sub/setup.md')
    expect(folderRelativePath('C:\\docs', 'C:\\docs\\sub\\setup.md')).toBe('sub/setup.md')
    expect(folderRelativePath('/', '/setup.md')).toBe('setup.md')
  })

  it('forgets evicted folder history and removes missing files from every retained history', () => {
    addRecentFolder('/docs')
    addRecentFolderFile('/docs', '/docs/sub/a.md')
    addRecentFolder('/docs/sub')
    addRecentFolderFile('/docs/sub', '/docs/sub/a.md')
    addRecentFile('/docs/sub/a.md')
    removeRecentFileEverywhere('/docs/sub/a.md')
    expect(getRecentFiles()).toEqual([])
    expect(getExplorerSession('/docs')?.recentFiles).toEqual([])
    expect(getExplorerSession('/docs/sub')?.recentFiles).toEqual([])
    addRecentFolderFile('/docs', '/docs/keep.md')
    for (let index = 0; index < 4; index++) addRecentFolder(`/other${index}`)
    expect(getExplorerSession('/docs')).toBeNull()
    addRecentFolder('/docs')
    expect(getExplorerSession('/docs')).toBeNull()
  })
})

describe('reading positions', () => {
  it('round-trips a position per document and clears them all', () => {
    setDocumentPosition('/a.md', { ratio: 0.25, anchor: 'usage', offset: 12 })
    setDocumentPosition('/b.md', { ratio: 1, top: 40, cursor: 52 })
    expect(getDocumentPosition('/a.md')).toEqual({ ratio: 0.25, anchor: 'usage', offset: 12 })
    expect(getDocumentPosition('/b.md')).toEqual({ ratio: 1, top: 40, cursor: 52 })
    expect(getDocumentPosition('/c.md')).toBeNull()
    clearDocumentPositions()
    expect(getDocumentPosition('/a.md')).toBeNull()
  })

  it('keeps the 100 most recently read documents and replaces older entries', () => {
    for (let index = 0; index < 101; index++) setDocumentPosition(`/doc-${index}.md`, { ratio: 0 })
    expect(getDocumentPosition('/doc-0.md')).toBeNull()
    setDocumentPosition('/doc-1.md', { ratio: 0.5 })
    expect(getDocumentPosition('/doc-1.md')).toEqual({ ratio: 0.5 })
    const stored = JSON.parse(localStorage.getItem(KEYS.positions)!) as Array<{ path: string }>
    expect(stored).toHaveLength(100)
    expect(stored[0]!.path).toBe('/doc-1.md')
    expect(stored.filter(entry => entry.path === '/doc-1.md')).toHaveLength(1)
  })

  it('stores what will read back: ratios clamped, unusable anchors and offsets left out', () => {
    setDocumentPosition('/a.md', { ratio: 1.0004, anchor: 'x'.repeat(513), offset: 4, top: 3, cursor: -1 })
    expect(getDocumentPosition('/a.md')).toEqual({ ratio: 1 })
    setDocumentPosition('/b.md', { ratio: Number.NaN, anchor: 'usage', offset: 8 })
    expect(getDocumentPosition('/b.md')).toEqual({ ratio: 0, anchor: 'usage', offset: 8 })
  })

  it('drops malformed entries instead of trusting stored values', () => {
    localStorage.setItem(KEYS.positions, JSON.stringify([
      { path: '/ratio.md', ratio: 2 },
      { path: '/anchor.md', ratio: 0, anchor: 'x' },
      { path: '/long.md', ratio: 0, anchor: 'x'.repeat(513), offset: 0 },
      { path: '/lines.md', ratio: 0, top: 4 },
      { path: '/negative.md', ratio: 0, top: -1, cursor: 0 },
      { path: '', ratio: 0 },
      { path: '/good.md', ratio: 0.5, extra: '<script>' },
      { path: '/good.md', ratio: 0.9 },
      null,
    ]))
    for (const path of ['/ratio.md', '/anchor.md', '/long.md', '/lines.md', '/negative.md']) {
      expect(getDocumentPosition(path)).toBeNull()
    }
    expect(getDocumentPosition('/good.md')).toEqual({ ratio: 0.5 })
    localStorage.setItem(KEYS.positions, '{not json')
    expect(getDocumentPosition('/good.md')).toBeNull()
  })
})

describe('maintenance', () => {
  it('resetPreferences restores theme and Table of Contents defaults only', () => {
    setThemePreference('dark')
    setTocVisible(false)
    addRecentFile('/a.md')
    setLastFile('/a.md')
    resetPreferences()
    expect(hasThemePreference()).toBe(false)
    expect(getTocVisible()).toBe(true)
    expect(getRecentFiles()).toEqual(['/a.md'])
    expect(getLastFile()).toBe('/a.md')
  })

  it('clearAppData removes every app key and leaves unrelated storage alone', () => {
    setThemePreference('dark')
    addRecentFile('/a.md')
    addRecentFolder('/docs')
    setLastFile('/a.md')
    setLastOpenDir('/docs')
    setDocumentPosition('/a.md', { ratio: 0.5 })
    setExplorerSession({ root: '/docs', expanded: [], selected: null, focused: null, scrollTop: 0 })
    localStorage.setItem('unrelated', 'kept')
    clearAppData()
    for (const key of Object.values(KEYS)) expect(localStorage.getItem(key)).toBeNull()
    expect(localStorage.getItem('unrelated')).toBe('kept')
  })
})
