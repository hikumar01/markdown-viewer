import { afterEach, describe, expect, it, vi } from 'vitest'
import HTML from '../../index.html?raw'
import { EditorView } from 'codemirror'

// Headings the mocked preview renders, as [id, offset from the top of the
// document]; their on-screen position follows #content's scrollTop.
const layout = vi.hoisted(() => ({ headings: [] as Array<[string, number]> }))

vi.mock('../preview', () => ({
  cancelPreview: vi.fn(),
  previewSettled: vi.fn(async () => {}),
  renderPreview: vi.fn(async (text: string) => {
    const content = document.getElementById('content')!
    content.textContent = `Markdown: ${text}`
    for (const [id, top] of layout.headings) {
      const heading = document.createElement('h2')
      heading.id = id
      heading.getBoundingClientRect = () => ({ top: top - content.scrollTop }) as DOMRect
      content.append(heading)
    }
  }),
}))
vi.mock('../renderer/renderClient', () => ({ renderMarkdown: vi.fn(async () => '') }))
vi.mock('../renderer/mermaid', () => ({ initMermaid: vi.fn() }))

afterEach(() => {
  vi.restoreAllMocks()
  layout.headings = []
})

type InvokeImpl = (cmd: string, args?: Record<string, unknown>) => unknown

// Loads a fresh copy of the app and runs its startup, as a launch would.
// `prepare` runs once the page exists, before startup reads any state.
async function launch(
  impl: InvokeImpl,
  options: {
    keepStorage?: boolean
    prepare?: (settings: typeof import('../settings'), dialog: typeof import('./stubs/tauri-dialog')) => void
  } = {},
) {
  vi.resetModules()
  if (!options.keepStorage) localStorage.clear()
  document.body.innerHTML = new DOMParser().parseFromString(HTML, 'text/html').body.innerHTML
  const core = await import('./stubs/tauri-core')
  const events = await import('./stubs/tauri-event')
  const dialog = await import('./stubs/tauri-dialog')
  const settings = await import('../settings')
  core.__resetInvoke()
  events.__resetEvents()
  dialog.__resetDialog()
  core.__setInvokeImpl(impl)
  options.prepare?.(settings, dialog)
  const add = vi.spyOn(window, 'addEventListener')
  await import('../main')
  const bootstrap = add.mock.calls.find(([name]) => name === 'DOMContentLoaded')?.[1]
  // A later launch in the same test must record its own startup handler.
  add.mockRestore()
  if (typeof bootstrap !== 'function') throw new Error('Missing bootstrap')
  await bootstrap.call(window, new Event('DOMContentLoaded'))
  return { core, events, dialog, settings }
}

type InvokeCalls = Array<{ cmd: string; args?: Record<string, unknown> }>

// The last report sent to Rust, which enables and checks the menu items from it.
function shellReport(calls: InvokeCalls): Record<string, unknown> | undefined {
  return calls.filter(call => call.cmd === 'sync_shell').pop()?.args?.report as Record<string, unknown> | undefined
}

function readDocuments(cmd: string, args?: Record<string, unknown>): unknown {
  const path = String(args?.path)
  if (cmd === 'read_document') return path.endsWith('.md')
    ? { path, kind: 'markdown', text: '# Guide' }
    : { path, kind: 'text', text: 'line one\nline two' }
  if (cmd === 'open_folder') return { id: 1, path, watchError: null }
  if (cmd === 'list_directory') return { entries: [], nextOffset: null, watchError: null }
  if (cmd === 'get_pending_open') return null
}

// Gives #content a scrollable height, as layout would.
function measureContent(): HTMLElement {
  const content = document.getElementById('content')!
  Object.defineProperty(content, 'scrollHeight', { configurable: true, value: 3000 })
  Object.defineProperty(content, 'clientHeight', { configurable: true, value: 500 })
  return content
}

describe('mixed document lifecycle', () => {
  it('preserves text editing, saving, a document kept open over an unrelated folder, and Markdown navigation', async () => {
    vi.resetModules()
    localStorage.clear()
    document.body.innerHTML = new DOMParser().parseFromString(HTML, 'text/html').body.innerHTML
    const core = await import('./stubs/tauri-core')
    const events = await import('./stubs/tauri-event')
    const dialog = await import('./stubs/tauri-dialog')
    const settings = await import('../settings')
    settings.setExplorerSession({
      root: '/root', expanded: ['/root'], selected: '/outside/initial.txt', focused: null, scrollTop: 0,
    })
    settings.setLastFile('/outside/initial.txt')
    core.__resetInvoke()
    events.__resetEvents()
    dialog.__resetDialog()
    let saveDestination: string | null = '/root/saved.txt'
    let saveFailure = false
    core.__setInvokeImpl((cmd, args) => {
      if (cmd === 'read_document') return {
        path: args?.path, kind: String(args?.path).endsWith('.md') ? 'markdown' : 'text',
        text: String(args?.path).endsWith('.md') ? '# Markdown' : '<b>literal text</b>', version: 'read',
      }
      if (cmd === 'save_file_dialog') return saveDestination
      if (cmd === 'write_document_as') return saveFailure
        ? Promise.reject(new Error('Disk full')) : { path: '/root/saved.txt', version: 'saved' }
      if (cmd === 'open_folder_dialog') return '/other'
      if (cmd === 'open_folder') return { id: 1, path: args?.path, watchError: null }
      if (cmd === 'list_directory') return { entries: [], nextOffset: null, watchError: null }
      if (cmd === 'classify_drop') {
        const path = (args?.paths as string[])[0]!
        return { path, kind: path.endsWith('.md') ? 'file' : 'directory' }
      }
      if (cmd === 'get_pending_open') return null
    })
    const add = vi.spyOn(window, 'addEventListener')
    await import('../main')
    const bootstrap = add.mock.calls.find(([name]) => name === 'DOMContentLoaded')?.[1]
    if (typeof bootstrap !== 'function') throw new Error('Missing bootstrap')
    await bootstrap.call(window, new Event('DOMContentLoaded'))
    // The last document reopens at launch; the last folder does not.
    await vi.waitFor(() => expect(document.getElementById('content')!.textContent).toBe('<b>literal text</b>'))
    expect(core.__invokeCalls).toContainEqual({
      cmd: 'read_document', args: { path: '/outside/initial.txt', folderId: null },
    })
    expect(document.getElementById('app')!.classList.contains('has-folder')).toBe(false)
    expect(core.__invokeCalls.some(call => call.cmd === 'open_folder')).toBe(false)

    const content = document.getElementById('content')!
    Object.defineProperty(content, 'scrollHeight', { configurable: true, value: 2000 })
    Object.defineProperty(content, 'clientHeight', { configurable: true, value: 500 })
    content.scrollTop = 450
    content.scrollLeft = 80
    events.__emit('open-file', '/root/notes.txt')
    await vi.waitFor(() => expect(settings.getLastFile()).toBe('/root/notes.txt'))
    await vi.waitFor(() => expect(document.getElementById('app')!.classList.contains('text-document')).toBe(true))
    // Open Recent lists the document as soon as it is open.
    expect(core.__invokeCalls.filter(call => call.cmd === 'sync_recent_menu').pop()?.args?.files)
      .toEqual(['/root/notes.txt'])
    expect(document.getElementById('content')!.textContent).toBe('<b>literal text</b>')
    expect(document.getElementById('content')!.querySelector('b')).toBeNull()
    expect(content.scrollTop).toBe(0)
    expect(content.scrollLeft).toBe(0)
    expect(shellReport(core.__invokeCalls)).toMatchObject({ document: 'text', editMode: false })

    content.scrollTop = 320
    const watches = core.__invokeCalls.filter(call => call.cmd === 'watch_file').length
    events.__emit('file-changed', '/root/notes.txt')
    await vi.waitFor(() => expect(core.__invokeCalls.filter(call => call.cmd === 'watch_file')).toHaveLength(watches + 1))
    expect(content.scrollTop).toBe(320)

    events.__emit('toggle-edit', null)
    await vi.waitFor(() => expect(document.querySelector('.cm-editor')).not.toBeNull())
    const view = EditorView.findFromDOM(document.querySelector<HTMLElement>('.cm-editor')!)!
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: 'edited plain text' } })
    dialog.__setMessageResult('Cancel')
    events.__emit('open-file', '/root/next.md')
    await vi.waitFor(() => expect(savePrompts(dialog)).toHaveLength(1))
    expect(savePrompts(dialog)[0]!.msg).toBe('Save your changes before opening another document?\n/root/notes.txt')
    expect(document.getElementById('app')!.classList.contains('text-document')).toBe(true)

    events.__emit('request-exit', null)
    events.__emit('request-exit', null)
    await vi.waitFor(() => expect(savePrompts(dialog)).toHaveLength(2))
    expect(savePrompts(dialog)[1]!.msg).toBe('Save your changes before quitting?\n/root/notes.txt')
    expect(core.__invokeCalls.some(call => call.cmd === 'exit_application')).toBe(false)

    // A folder the document is not in would close it; Cancel keeps it open.
    events.__emit('open-folder', null)
    await vi.waitFor(() => expect(savePrompts(dialog)).toHaveLength(3))
    expect(savePrompts(dialog)[2]!.msg).toBe('Save your changes before closing the document?\n/root/notes.txt')
    expect(document.getElementById('app')!.classList.contains('has-folder')).toBe(true)
    events.__emit('close-folder', null)
    await vi.waitFor(() => expect(document.getElementById('app')!.classList.contains('has-folder')).toBe(false))
    expect(view.state.doc.toString()).toBe('edited plain text')
    events.__emit('tauri://drag-drop', { paths: ['/other'], position: { x: 0, y: 0 } })
    await vi.waitFor(() => expect(savePrompts(dialog)).toHaveLength(4))
    expect(document.getElementById('app')!.classList.contains('has-folder')).toBe(true)
    expect(view.state.doc.toString()).toBe('edited plain text')
    events.__emit('close-folder', null)
    await vi.waitFor(() => expect(document.getElementById('app')!.classList.contains('has-folder')).toBe(false))

    events.__emit('menu-save', null)
    await vi.waitFor(() => expect(core.__invokeCalls).toContainEqual({
      cmd: 'write_document', args: { path: '/root/notes.txt', content: 'edited plain text', expectedVersion: 'read' },
    }))
    events.__emit('menu-save-as', null)
    await vi.waitFor(() => expect(core.__invokeCalls).toContainEqual({
      cmd: 'write_document_as', args: { path: '/root/saved.txt', content: 'edited plain text', kind: 'text' },
    }))
    await vi.waitFor(() => expect(core.__invokeCalls).toContainEqual({ cmd: 'watch_file', args: { path: '/root/saved.txt' } }))

    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: 'only remaining copy' } })
    dialog.__setConfirmResult(true)
    saveDestination = null
    events.__emit('file-deleted', '/root/saved.txt')
    await vi.waitFor(() => expect(core.__invokeCalls.filter(call => call.cmd === 'save_file_dialog')).toHaveLength(2))
    expect(view.state.doc.toString()).toBe('only remaining copy')
    expect(settings.getLastFile()).toBe('/root/saved.txt')
    expect(document.getElementById('app')!.classList.contains('has-file')).toBe(true)

    saveDestination = '/root/saved.txt'
    saveFailure = true
    events.__emit('file-deleted', '/root/saved.txt')
    await vi.waitFor(() => expect(dialog.__getMessageCalls().some(call => call.msg.includes('Disk full'))).toBe(true))
    expect(view.state.doc.toString()).toBe('only remaining copy')
    expect(settings.getLastFile()).toBe('/root/saved.txt')
    expect(document.getElementById('app')!.classList.contains('has-file')).toBe(true)
    dialog.__setMessageResult('Cancel')
    const prompts = savePrompts(dialog).length
    events.__emit('request-exit', null)
    await vi.waitFor(() => expect(savePrompts(dialog)).toHaveLength(prompts + 1))
    expect(core.__invokeCalls.some(call => call.cmd === 'exit_application')).toBe(false)

    saveFailure = false
    events.__emit('menu-save', null)
    await vi.waitFor(() => expect(core.__invokeCalls).toContainEqual({
      cmd: 'write_document', args: { path: '/root/saved.txt', content: 'only remaining copy', expectedVersion: 'saved' },
    }))
    // Quitting no longer asks, and Save greys out.
    await vi.waitFor(() => expect(shellReport(core.__invokeCalls.slice(
      core.__invokeCalls.map(call => call.cmd).lastIndexOf('write_document'),
    ))).toMatchObject({ dirty: false, editMode: true }))
    view.contentDOM.blur()
    view.dispatch({ selection: { anchor: 5 } })
    view.scrollDOM.scrollTop = 600
    content.scrollTop = 600
    dialog.__setConfirmResult(true)
    events.__emit('tauri://drag-drop', { paths: ['/root/next.md'], position: { x: 0, y: 0 } })
    await vi.waitFor(() => expect(document.getElementById('content')!.textContent).toBe('Markdown: # Markdown'))
    expect(content.scrollTop).toBe(0)
    expect(view.scrollDOM.scrollTop).toBe(0)
    expect(view.state.selection.main.head).toBe(0)
    expect(document.getElementById('app')!.classList.contains('text-document')).toBe(false)
    events.__emit('nav-back', null)
    await vi.waitFor(() => expect(document.getElementById('app')!.classList.contains('text-document')).toBe(true))
    events.__emit('close-file', null)
    await vi.waitFor(() => expect(document.getElementById('app')!.classList.contains('has-file')).toBe(false))
    events.__emit('request-exit', null)
    await vi.waitFor(() => expect(core.__invokeCalls).toContainEqual({ cmd: 'exit_application', args: undefined }))
  })

  it('asks before a save overwrites changes made by another program', async () => {
    const disk = { text: 'line one', version: 'v1' }
    const { core, events, dialog } = await launch((cmd, args) => {
      if (cmd === 'read_document') return { path: args?.path, kind: 'text', ...disk }
      if (cmd === 'write_document') {
        if (args?.expectedVersion !== null && args?.expectedVersion !== disk.version) {
          return Promise.reject('The file was changed by another program')
        }
        disk.text = String(args?.content)
        disk.version = `v-${disk.text}`
        return disk.version
      }
      if (cmd === 'get_pending_open') return null
    })
    const content = document.getElementById('content')!
    const writes = () => core.__invokeCalls.filter(call => call.cmd === 'write_document').map(call => call.args)
    events.__emit('open-file', '/root/notes.txt')
    await vi.waitFor(() => expect(content.textContent).toBe('line one'))
    events.__emit('toggle-edit', null)
    await vi.waitFor(() => expect(document.querySelector('.cm-editor')).not.toBeNull())
    const view = EditorView.findFromDOM(document.querySelector<HTMLElement>('.cm-editor')!)!
    const type = (text: string) => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } })

    // Unsaved edits hold back the reload; discarding them shows the new file.
    type('mine')
    Object.assign(disk, { text: 'theirs', version: 'v2' })
    events.__emit('file-changed', '/root/notes.txt')
    await new Promise(resolve => setTimeout(resolve, 400))
    events.__emit('toggle-edit', null)
    await vi.waitFor(() => expect(content.textContent).toBe('theirs'))

    events.__emit('toggle-edit', null)
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe('theirs'))
    type('mine')
    Object.assign(disk, { text: 'external', version: 'v3' })
    dialog.__setConfirmResult(false)
    events.__emit('menu-save', null)
    await vi.waitFor(() => expect(dialog.__getConfirmCalls()).toHaveLength(2))
    expect(dialog.__getConfirmCalls()[1]!.msg).toContain('changed by another program')
    expect(writes()).toEqual([{ path: '/root/notes.txt', content: 'mine', expectedVersion: 'v2' }])
    expect(disk.text).toBe('external')

    dialog.__setConfirmResult(true)
    events.__emit('menu-save', null)
    await vi.waitFor(() => expect(disk.text).toBe('mine'))
    expect(writes().slice(-1)).toEqual([{ path: '/root/notes.txt', content: 'mine', expectedVersion: null }])

    // The next save expects the version it just wrote and does not ask again.
    type('mine again')
    events.__emit('menu-save', null)
    await vi.waitFor(() => expect(disk.text).toBe('mine again'))
    expect(writes().slice(-1)).toEqual([{ path: '/root/notes.txt', content: 'mine again', expectedVersion: 'v-mine' }])
    expect(dialog.__getConfirmCalls()).toHaveLength(3)
  })

  it('forgets a last document that no longer opens so later launches do not retry it', async () => {
    const { settings, dialog } = await launch(cmd => {
      if (cmd === 'read_document') return Promise.reject('File not found')
      if (cmd === 'get_pending_open') return null
    }, { prepare: settings => settings.setLastFile('/Users/me/Desktop/gone.md') })
    await vi.waitFor(() => expect(settings.getLastFile()).toBeNull())
    expect(dialog.__getMessageCalls().filter(call => call.msg.includes('gone.md'))).toHaveLength(1)
  })
})

describe('unsaved-edit recovery', () => {
  const kept = { path: '/root/notes.txt', version: 'v1', text: 'mine' }
  const journalCommands = (calls: Array<{ cmd: string }>) =>
    calls.map(call => call.cmd).filter(cmd => /recovery|write_document|exit_application/.test(cmd))

  it('restores edits a crash left unsaved and keeps them until they are saved', async () => {
    const { core, events, dialog } = await launch((cmd, args) => {
      if (cmd === 'read_recovery') return kept
      if (cmd === 'read_document') return { path: args?.path, kind: 'text', text: 'theirs', version: 'v2' }
      if (cmd === 'write_document') return 'v3'
      if (cmd === 'get_pending_open') return null
    }, { prepare: settings => settings.setLastFile('/root/last.md') })
    expect(dialog.__getConfirmCalls()[0]!.msg).toContain('/root/notes.txt')
    const view = EditorView.findFromDOM(document.querySelector<HTMLElement>('.cm-editor')!)!
    expect(view.state.doc.toString()).toBe('mine')
    expect(core.__invokeCalls.filter(call => call.cmd === 'read_document').map(call => call.args?.path))
      .toEqual(['/root/notes.txt'])

    await vi.waitFor(() => expect(core.__invokeCalls).toContainEqual({ cmd: 'save_recovery', args: kept }), { timeout: 2000 })
    // Saving checks the version the edits started from, then drops the journal.
    events.__emit('menu-save', null)
    await vi.waitFor(() => expect(journalCommands(core.__invokeCalls).slice(-2)).toEqual(['write_document', 'clear_recovery']))
    expect(core.__invokeCalls).toContainEqual({
      cmd: 'write_document', args: { path: '/root/notes.txt', content: 'mine', expectedVersion: 'v1' },
    })
  })

  it('deletes edits declined at launch or discarded at exit', async () => {
    const { core, events, dialog } = await launch(
      (cmd, args) => cmd === 'read_recovery' ? kept : readDocuments(cmd, args),
      { prepare: (settings, dialog) => { settings.setLastFile('/root/last.md'); dialog.__setConfirmResult(false) } },
    )
    await vi.waitFor(() => expect(document.getElementById('content')!.textContent).toBe('Markdown: # Guide'))
    expect(journalCommands(core.__invokeCalls)).toEqual(['read_recovery', 'clear_recovery'])

    events.__emit('toggle-edit', null)
    await vi.waitFor(() => expect(document.querySelector('.cm-editor')).not.toBeNull())
    const view = EditorView.findFromDOM(document.querySelector<HTMLElement>('.cm-editor')!)!
    view.dispatch({ changes: { from: 0, insert: 'unsaved ' } })
    const exiting = core.__invokeCalls.length
    dialog.__setMessageResult("Don't Save")
    events.__emit('request-exit', null)
    await vi.waitFor(() => expect(core.__invokeCalls.map(call => call.cmd)).toContain('exit_application'))
    expect(journalCommands(core.__invokeCalls.slice(exiting))).toEqual(['clear_recovery', 'exit_application'])
  })

  it('deletes kept edits that the file already holds, so they are not offered again', async () => {
    const { core } = await launch((cmd, args) => {
      if (cmd === 'read_recovery') return kept
      if (cmd === 'read_document') return { path: args?.path, kind: 'text', text: 'mine', version: 'v1' }
      if (cmd === 'get_pending_open') return null
    })
    expect(journalCommands(core.__invokeCalls)).toEqual(['read_recovery', 'clear_recovery'])
  })
})

const classes = () => document.getElementById('app')!.classList
const savePrompts = (dialog: typeof import('./stubs/tauri-dialog')) =>
  dialog.__getMessageCalls().filter(call => (call.opts as { title?: string }).title === 'Unsaved Changes')
const settle = () => new Promise(resolve => setTimeout(resolve, 0))
const editorText = () => EditorView.findFromDOM(document.querySelector<HTMLElement>('.cm-editor')!)!.state.doc.toString()

// Opens `path`, after the folder /root if asked, with an unsaved edit if asked.
async function openDocument(path: string, options: { folder?: boolean, edit?: boolean, impl?: InvokeImpl } = {}) {
  const impl = options.impl ?? readDocuments
  const launched = await launch((cmd, args) => cmd === 'open_folder_dialog' ? '/root' : impl(cmd, args))
  if (options.folder) {
    launched.events.__emit('open-folder', null)
    await vi.waitFor(() => expect(classes().contains('has-folder')).toBe(true))
  }
  launched.events.__emit('open-file', path)
  await vi.waitFor(() => expect(launched.settings.getLastFile()).toBe(path))
  if (options.edit) {
    launched.events.__emit('toggle-edit', null)
    await vi.waitFor(() => expect(document.querySelector('.cm-editor')).not.toBeNull())
    const view = EditorView.findFromDOM(document.querySelector<HTMLElement>('.cm-editor')!)!
    view.contentDOM.blur()
    view.dispatch({ changes: { from: 0, insert: 'unsaved ' } })
  }
  return launched
}

describe('File → Close Folder', () => {
  it('closes a document from the folder with it', async () => {
    const { events, dialog, settings } = await openDocument('/root/guide.md', { folder: true })
    events.__emit('close-folder', null)
    await vi.waitFor(() => expect(classes().contains('has-folder')).toBe(false))
    expect(classes().contains('has-file')).toBe(false)
    expect(settings.getLastFile()).toBeNull()
    expect(savePrompts(dialog)).toHaveLength(0)
  })

  it('leaves a document from elsewhere open, unsaved changes included', async () => {
    const { events, dialog } = await openDocument('/outside/notes.txt', { folder: true, edit: true })
    events.__emit('close-folder', null)
    await vi.waitFor(() => expect(classes().contains('has-folder')).toBe(false))
    expect(classes().contains('has-file')).toBe(true)
    expect(editorText()).toBe('unsaved line one\nline two')
    expect(savePrompts(dialog)).toHaveLength(0)
  })

  it('offers to save unsaved changes first, and keeps both open unless they are saved', async () => {
    let saveFails = true
    const { core, events, dialog } = await openDocument('/root/notes.txt', { folder: true, edit: true, impl: (cmd, args) => cmd === 'write_document'
      ? (saveFails ? Promise.reject('Disk full') : 'v2') : readDocuments(cmd, args) })
    const stillOpen = () => {
      expect(classes().contains('has-folder')).toBe(true)
      expect(classes().contains('has-file')).toBe(true)
      expect(editorText()).toBe('unsaved line one\nline two')
      expect(core.__invokeCalls.some(call => call.cmd === 'close_folder')).toBe(false)
    }

    // The explorer's close button asks the same way.
    dialog.__setMessageResult('Cancel')
    document.getElementById('explorer-close')!.click()
    await vi.waitFor(() => expect(savePrompts(dialog)).toHaveLength(1))
    expect(savePrompts(dialog)[0]!.msg).toContain('/root/notes.txt')
    await settle()
    stillOpen()

    dialog.__setMessageResult('Save')
    events.__emit('close-folder', null)
    await vi.waitFor(() => expect(dialog.__getMessageCalls().some(call => call.msg.includes('Disk full'))).toBe(true))
    await settle()
    stillOpen()

    saveFails = false
    events.__emit('close-folder', null)
    await vi.waitFor(() => expect(classes().contains('has-folder')).toBe(false))
    expect(classes().contains('has-file')).toBe(false)
    expect(core.__invokeCalls).toContainEqual({
      cmd: 'write_document', args: { path: '/root/notes.txt', content: 'unsaved line one\nline two', expectedVersion: undefined },
    })
  })

  it('drops unsaved changes the user chooses not to save', async () => {
    const { core, events, dialog } = await openDocument('/root/notes.txt', { folder: true, edit: true })
    dialog.__setMessageResult("Don't Save")
    events.__emit('close-folder', null)
    await vi.waitFor(() => expect(classes().contains('has-folder')).toBe(false))
    expect(classes().contains('has-file')).toBe(false)
    expect(core.__invokeCalls.some(call => call.cmd === 'write_document')).toBe(false)
    // The next launch must not offer them back.
    expect(core.__invokeCalls.map(call => call.cmd)).toContain('clear_recovery')
  })
})

describe('opening another folder', () => {
  const impl = (cmd: string, args?: Record<string, unknown>) => cmd === 'classify_drop'
    ? { path: (args?.paths as string[])[0], kind: 'directory' } : readDocuments(cmd, args)
  const dropFolder = (events: typeof import('./stubs/tauri-event'), path: string) =>
    events.__emit('tauri://drag-drop', { paths: [path], position: { x: 0, y: 0 } })

  it('closes a document that is not inside the dropped folder', async () => {
    const { core, events, dialog, settings } = await openDocument('/root/guide.md', { folder: true, impl })
    dropFolder(events, '/docs')
    await vi.waitFor(() => expect(classes().contains('has-file')).toBe(false))
    expect(core.__invokeCalls).toContainEqual({ cmd: 'open_folder', args: { path: '/docs' } })
    expect(classes().contains('has-folder')).toBe(true)
    expect(settings.getLastFile()).toBeNull()
    expect(savePrompts(dialog)).toHaveLength(0)
  })

  it('keeps a document that is inside the new folder', async () => {
    const { core, events, settings } = await openDocument('/docs/guide.md', { impl })
    dropFolder(events, '/docs')
    await vi.waitFor(() => expect(core.__invokeCalls).toContainEqual({ cmd: 'open_folder', args: { path: '/docs' } }))
    await vi.waitFor(() => expect(classes().contains('has-folder')).toBe(true))
    await settle()
    expect(classes().contains('has-file')).toBe(true)
    expect(settings.getLastFile()).toBe('/docs/guide.md')
  })

  it('offers to save unsaved changes, and drops them only if asked to', async () => {
    const { core, events, dialog } = await openDocument('/outside/notes.txt', { edit: true, impl })
    dialog.__setMessageResult('Cancel')
    events.__emit('open-folder', null)
    await vi.waitFor(() => expect(savePrompts(dialog)).toHaveLength(1))
    expect(savePrompts(dialog)[0]!.msg).toBe('Save your changes before closing the document?\n/outside/notes.txt')
    await settle()
    expect(classes().contains('has-folder')).toBe(true)
    expect(editorText()).toBe('unsaved line one\nline two')

    dialog.__setMessageResult("Don't Save")
    events.__emit('open-recent-folder', '/docs')
    await vi.waitFor(() => expect(classes().contains('has-file')).toBe(false))
    expect(savePrompts(dialog)).toHaveLength(2)
    expect(core.__invokeCalls.some(call => call.cmd === 'write_document')).toBe(false)
    expect(core.__invokeCalls.map(call => call.cmd)).toContain('clear_recovery')
  })

  it('keeps the document when the folder does not open', async () => {
    const { events, dialog, settings } = await openDocument('/outside/notes.txt', {
      impl: (cmd, args) => cmd === 'open_folder' ? Promise.reject('Folder not found') : impl(cmd, args),
    })
    dropFolder(events, '/missing')
    await vi.waitFor(() => expect(dialog.__getMessageCalls().some(call => call.msg.includes('Folder not found'))).toBe(true))
    expect(classes().contains('has-folder')).toBe(false)
    expect(classes().contains('has-file')).toBe(true)
    expect(settings.getLastFile()).toBe('/outside/notes.txt')
  })
})

describe('File → Close File', () => {
  it('closes a document without unsaved changes without asking', async () => {
    const { events, dialog } = await openDocument('/root/notes.txt')
    events.__emit('close-file', null)
    await vi.waitFor(() => expect(classes().contains('has-file')).toBe(false))
    expect(savePrompts(dialog)).toHaveLength(0)
    expect(dialog.__getConfirmCalls()).toHaveLength(0)
  })

  it('offers to save unsaved changes, and keeps the document open unless they are saved', async () => {
    let saveFails = true
    const { core, events, dialog } = await openDocument('/root/notes.txt', { edit: true, impl: (cmd, args) => cmd === 'write_document'
      ? (saveFails ? Promise.reject('Disk full') : 'v2') : readDocuments(cmd, args) })
    const stillOpen = () => {
      expect(classes().contains('has-file')).toBe(true)
      expect(editorText()).toBe('unsaved line one\nline two')
    }

    dialog.__setMessageResult('Cancel')
    events.__emit('close-file', null)
    await vi.waitFor(() => expect(savePrompts(dialog)).toHaveLength(1))
    expect(savePrompts(dialog)[0]!.msg).toBe('Save your changes before closing?\n/root/notes.txt')
    await settle()
    stillOpen()

    dialog.__setMessageResult('Save')
    events.__emit('close-file', null)
    await vi.waitFor(() => expect(dialog.__getMessageCalls().some(call => call.msg.includes('Disk full'))).toBe(true))
    await settle()
    stillOpen()

    saveFails = false
    events.__emit('close-file', null)
    await vi.waitFor(() => expect(classes().contains('has-file')).toBe(false))
    expect(core.__invokeCalls).toContainEqual({
      cmd: 'write_document', args: { path: '/root/notes.txt', content: 'unsaved line one\nline two', expectedVersion: undefined },
    })
  })

  it('drops unsaved changes the user chooses not to save', async () => {
    const { core, events, dialog } = await openDocument('/root/notes.txt', { edit: true })
    dialog.__setMessageResult("Don't Save")
    events.__emit('close-file', null)
    await vi.waitFor(() => expect(classes().contains('has-file')).toBe(false))
    expect(core.__invokeCalls.some(call => call.cmd === 'write_document')).toBe(false)
    expect(core.__invokeCalls.map(call => call.cmd)).toContain('clear_recovery')
    // Rust greys out the document commands and no longer asks before quitting.
    expect(shellReport(core.__invokeCalls)).toMatchObject({ document: null, dirty: false, editMode: false })
  })
})

describe('File → Print', () => {
  const content = () => document.getElementById('content')!
  // Records what #content shows when the OS print dialog would open.
  const spyPrint = (failure?: Error) => {
    const printed: string[] = []
    const print = vi.fn(() => {
      printed.push(content().textContent!)
      return (failure ? Promise.reject(failure) : undefined) as unknown as void
    })
    window.print = print
    return { print, printed }
  }

  it('prints unsaved Markdown edits without waiting for the live preview, titled after the file', async () => {
    const { events } = await openDocument('/root/guide.md', { edit: true })
    const { printed } = spyPrint()
    events.__emit('menu-print', null)
    await vi.waitFor(() => expect(printed).toEqual(['Markdown: unsaved # Guide']))
    expect(document.title).toBe('guide')
  })

  it('prints unsaved text edits from the editor, and reports a print that fails', async () => {
    const { events, dialog } = await openDocument('/root/notes.txt', { edit: true })
    const { printed } = spyPrint(new Error('No printer'))
    events.__emit('menu-print', null)
    await vi.waitFor(() => expect(dialog.__getMessageCalls()).toContainEqual({
      msg: 'Could not print:\nError: No printer', opts: { title: 'Print Failed', kind: 'error' },
    }))
    expect(printed).toEqual(['unsaved line one\nline two'])
  })

  it('opens one print dialog at a time, from the menu or Ctrl+P, and only with a document', async () => {
    const { events } = await launch(readDocuments)
    const { print } = spyPrint()
    events.__emit('menu-print', null)
    await settle()
    expect(print).not.toHaveBeenCalled()

    events.__emit('open-file', '/root/guide.md')
    await vi.waitFor(() => expect(content().textContent).toBe('Markdown: # Guide'))
    events.__emit('menu-print', null)
    events.__emit('menu-print', null)
    await vi.waitFor(() => expect(print).toHaveBeenCalled())
    await settle()
    expect(print).toHaveBeenCalledTimes(1)

    // WebView2 would otherwise open its own print, skipping the preparation.
    const press = (ua: string, init: KeyboardEventInit): boolean => {
      const agent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua)
      try {
        const e = new KeyboardEvent('keydown', { key: 'p', cancelable: true, ...init })
        document.dispatchEvent(e)
        return e.defaultPrevented
      } finally {
        agent.mockRestore()
      }
    }
    expect(press('Mozilla/5.0 (Windows NT 10.0)', { ctrlKey: true })).toBe(true)
    await vi.waitFor(() => expect(print.mock.calls.length).toBeGreaterThan(1))

    // On macOS, Ctrl+P stays with the editor (line up); Cmd+P prints.
    expect(press('Mozilla/5.0 (Macintosh)', { ctrlKey: true })).toBe(false)
    expect(press('Mozilla/5.0 (Macintosh)', { metaKey: true })).toBe(true)
  })
})

describe('leaving a document with unsaved changes', () => {
  it('saves first when asked, then opens the other document', async () => {
    const { core, events, dialog, settings } = await openDocument('/root/notes.txt', { edit: true, impl: (cmd, args) =>
      cmd === 'write_document' ? 'v2' : readDocuments(cmd, args) })
    dialog.__setMessageResult('Save')
    events.__emit('open-file', '/root/guide.md')
    await vi.waitFor(() => expect(settings.getLastFile()).toBe('/root/guide.md'))
    const calls = core.__invokeCalls.map(call => `${call.cmd} ${String(call.args?.path)}`)
    expect(calls.indexOf('write_document /root/notes.txt')).toBeGreaterThan(-1)
    expect(calls.indexOf('write_document /root/notes.txt')).toBeLessThan(calls.indexOf('read_document /root/guide.md'))
    expect(savePrompts(dialog)).toHaveLength(1)
  })

  it('asks before going back, and goes back only once the changes are saved or dropped', async () => {
    const { events, dialog, settings } = await openDocument('/root/notes.txt')
    events.__emit('open-file', '/root/guide.md')
    await vi.waitFor(() => expect(settings.getLastFile()).toBe('/root/guide.md'))
    events.__emit('toggle-edit', null)
    await vi.waitFor(() => expect(document.querySelector('.cm-editor')).not.toBeNull())
    EditorView.findFromDOM(document.querySelector<HTMLElement>('.cm-editor')!)!.dispatch({ changes: { from: 0, insert: 'unsaved ' } })

    dialog.__setMessageResult('Cancel')
    events.__emit('nav-back', null)
    await vi.waitFor(() => expect(savePrompts(dialog)).toHaveLength(1))
    expect(savePrompts(dialog)[0]!.msg).toBe('Save your changes before going back?\n/root/guide.md')
    await settle()
    expect(settings.getLastFile()).toBe('/root/guide.md')

    dialog.__setMessageResult("Don't Save")
    events.__emit('nav-back', null)
    await vi.waitFor(() => expect(settings.getLastFile()).toBe('/root/notes.txt'))
  })

  it('saves before quitting when asked, and keeps running if the save fails', async () => {
    let saveFails = true
    const { core, events, dialog } = await openDocument('/root/notes.txt', { edit: true, impl: (cmd, args) => cmd === 'write_document'
      ? (saveFails ? Promise.reject('Disk full') : 'v2') : readDocuments(cmd, args) })
    const exited = () => core.__invokeCalls.some(call => call.cmd === 'exit_application')
    dialog.__setMessageResult('Save')
    events.__emit('request-exit', null)
    await vi.waitFor(() => expect(dialog.__getMessageCalls().some(call => call.msg.includes('Disk full'))).toBe(true))
    await settle()
    expect(exited()).toBe(false)

    saveFails = false
    events.__emit('request-exit', null)
    await vi.waitFor(() => expect(exited()).toBe(true))
    expect(core.__invokeCalls.filter(call => call.cmd === 'write_document')).toHaveLength(2)
    expect(savePrompts(dialog).map(call => call.msg)).toEqual(Array(2).fill('Save your changes before quitting?\n/root/notes.txt'))
  })
})

describe('reading positions', () => {
  it('returns each document to where it was read, across navigation and restarts', async () => {
    let { core, events, settings } = await launch(readDocuments)
    let content = measureContent()
    layout.headings = [['intro', 0], ['usage', 900]]
    events.__emit('open-file', '/docs/guide.md')
    await vi.waitFor(() => expect(settings.getLastFile()).toBe('/docs/guide.md'))
    content.scrollTop = 950

    events.__emit('open-file', '/docs/notes.txt')
    await vi.waitFor(() => expect(settings.getLastFile()).toBe('/docs/notes.txt'))
    expect(content.scrollTop).toBe(0)
    expect(settings.getDocumentPosition('/docs/guide.md')).toEqual({ ratio: 0.38, anchor: 'usage', offset: 50 })
    content.scrollTop = 500

    // Images above "Usage" now render taller; the heading keeps the place.
    layout.headings = [['intro', 0], ['usage', 1200]]
    events.__emit('nav-back', null)
    await vi.waitFor(() => expect(settings.getLastFile()).toBe('/docs/guide.md'))
    expect(content.scrollTop).toBe(1250)
    events.__emit('nav-forward', null)
    await vi.waitFor(() => expect(settings.getLastFile()).toBe('/docs/notes.txt'))
    expect(content.scrollTop).toBe(500)

    // The editor returns to each document's cursor.
    events.__emit('toggle-edit', null)
    await vi.waitFor(() => expect(document.querySelector('.cm-editor')).not.toBeNull())
    const view = EditorView.findFromDOM(document.querySelector<HTMLElement>('.cm-editor')!)!
    view.contentDOM.blur()
    view.dispatch({ selection: { anchor: 6 } })
    events.__emit('open-file', '/docs/guide.md')
    await vi.waitFor(() => expect(settings.getLastFile()).toBe('/docs/guide.md'))
    expect(view.state.selection.main.head).toBe(0)
    expect(content.scrollTop).toBe(1250)
    events.__emit('nav-back', null)
    await vi.waitFor(() => expect(settings.getLastFile()).toBe('/docs/notes.txt'))
    expect(view.state.selection.main.head).toBe(6)
    events.__emit('toggle-edit', null)
    await vi.waitFor(() => expect(document.getElementById('app')!.classList.contains('edit-mode')).toBe(false))

    content.scrollTop = 750
    events.__emit('request-exit', null)
    await vi.waitFor(() => expect(core.__invokeCalls).toContainEqual({ cmd: 'exit_application', args: undefined }))
    ;({ core, events, settings } = await launch(readDocuments, {
      keepStorage: true, prepare: () => { content = measureContent() },
    }))
    await vi.waitFor(() => expect(core.__invokeCalls.some(call => call.cmd === 'read_document')).toBe(true))
    await vi.waitFor(() => expect(content.scrollTop).toBe(750))

    // Clear Recent Items also forgets where documents were read.
    events.__emit('clear-recent', null)
    expect(settings.getDocumentPosition('/docs/guide.md')).toBeNull()
    expect(settings.getRecentFiles()).toEqual([])
    // Rust greys out Clear Recent Items from the emptied list.
    expect(core.__invokeCalls[core.__invokeCalls.length - 1]).toEqual({ cmd: 'sync_recent_menu', args: { files: [], folders: [] } })
  })
})

describe('View → Theme', () => {
  it('applies the chosen theme and reports it for the check mark', async () => {
    const { core, events } = await launch(readDocuments)
    expect(shellReport(core.__invokeCalls)).toMatchObject({ theme: 'system' })
    events.__emit('theme-set', 'dark')
    expect(document.documentElement.classList.contains('dark')).toBe(true)
    expect(localStorage.getItem('theme')).toBe('dark')
    expect(shellReport(core.__invokeCalls)).toMatchObject({ theme: 'dark' })
  })
})

describe('View → Folder Explorer', () => {
  it('reports whether the panel is showing, apart from whether a folder is open', async () => {
    const { core, events } = await openDocument('/root/guide.md', { folder: true })
    const folderFacts = () => {
      const report = shellReport(core.__invokeCalls)
      return { hasFolder: report?.hasFolder, explorerShown: report?.explorerShown }
    }
    expect(folderFacts()).toEqual({ hasFolder: true, explorerShown: true })
    events.__emit('explorer-toggle', null)
    expect(folderFacts()).toEqual({ hasFolder: true, explorerShown: false })
    events.__emit('close-folder', null)
    await vi.waitFor(() => expect(folderFacts()).toEqual({ hasFolder: false, explorerShown: false }))
  })
})

describe('File → Open Recent and Maintenance', () => {
  it('keeps explorer browsing out of global recents and records explicit opens in both lists', async () => {
    const { core, events, settings } = await launch((cmd, args) => {
      if (cmd === 'list_directory') return {
        entries: [
          { path: '/docs/browse.txt', name: 'browse.txt', kind: 'text', reason: null },
          { path: '/docs/alias.txt', name: 'alias.txt', kind: 'text', reason: null, targetPath: '/docs/browse.txt' },
        ], nextOffset: null, watchError: null,
      }
      if (cmd === 'read_document' && args?.path === '/docs/alias.txt') return {
        path: '/docs/browse.txt', text: 'alias', kind: 'text',
      }
      if (cmd === 'open_file_dialog') return '/docs/dialog.txt'
      if (cmd === 'save_file_dialog') return '/docs/saved.md'
      if (cmd === 'write_document_as') return { path: '/docs/saved.md', version: 'saved' }
      if (cmd === 'classify_drop') return { path: '/docs/drop.txt', kind: 'file' }
      return readDocuments(cmd, args)
    })
    events.__emit('open-recent-folder', '/docs')
    await vi.waitFor(() => expect(document.querySelector('[data-path="/docs/browse.txt"]')).not.toBeNull())
    document.querySelector<HTMLButtonElement>('[data-path="/docs/browse.txt"]')!.click()
    await vi.waitFor(() => expect(settings.getLastFile()).toBe('/docs/browse.txt'))
    expect(settings.getRecentFiles()).toEqual([])
    expect(settings.getExplorerSession('/docs')?.recentFiles).toEqual(['/docs/browse.txt'])
    document.querySelector<HTMLButtonElement>('[data-path="/docs/alias.txt"]')!.click()
    await vi.waitFor(() => expect(document.getElementById('content')!.textContent).toBe('alias'))
    expect(settings.getExplorerSession('/docs')?.recentFiles).toEqual(['/docs/browse.txt'])

    events.__emit('menu-open-file', null)
    await vi.waitFor(() => expect(settings.getLastFile()).toBe('/docs/dialog.txt'))
    events.__emit('tauri://drag-drop', { paths: ['/docs/drop.txt'], position: { x: 0, y: 0 } })
    await vi.waitFor(() => expect(settings.getLastFile()).toBe('/docs/drop.txt'))
    events.__emit('open-file', '/outside.txt')
    await vi.waitFor(() => expect(settings.getLastFile()).toBe('/outside.txt'))
    expect(settings.getRecentFiles()).toEqual(['/outside.txt', '/docs/drop.txt', '/docs/dialog.txt'])
    expect(settings.getExplorerSession('/docs')?.recentFiles).toEqual(['/docs/drop.txt', '/docs/dialog.txt', '/docs/browse.txt'])

    const global = settings.getRecentFiles()
    const folder = settings.getExplorerSession('/docs')?.recentFiles
    events.__emit('nav-back', null)
    await vi.waitFor(() => expect(settings.getLastFile()).toBe('/docs/drop.txt'))
    const reads = core.__invokeCalls.filter(call => call.cmd === 'read_document').length
    events.__emit('file-changed', '/docs/drop.txt')
    await vi.waitFor(() => expect(core.__invokeCalls.filter(call => call.cmd === 'read_document')).toHaveLength(reads + 1))
    expect(settings.getRecentFiles()).toEqual(global)
    expect(settings.getExplorerSession('/docs')?.recentFiles).toEqual(folder)

    const link = document.createElement('a')
    link.setAttribute('href', 'linked.md')
    document.getElementById('content')!.append(link)
    link.click()
    await vi.waitFor(() => expect(settings.getLastFile()).toBe('/docs/linked.md'))
    expect(settings.getRecentFiles()).toEqual(global)
    expect(settings.getExplorerSession('/docs')?.recentFiles).toEqual(['/docs/linked.md', ...(folder ?? [])])
    events.__emit('menu-save-as', null)
    await vi.waitFor(() => expect(settings.getLastFile()).toBe('/docs/saved.md'))
    expect(settings.getRecentFiles()).toEqual(['/docs/saved.md', ...global])
    expect(settings.getExplorerSession('/docs')?.recentFiles).toEqual(['/docs/saved.md', '/docs/linked.md', ...(folder ?? [])])
  })

  it('opens another folder’s recent file without switching folders or promoting global entries', async () => {
    const { core, events, settings } = await launch(readDocuments, {
      prepare: settings => {
        settings.addRecentFolder('/b')
        settings.addRecentFolderFile('/b', '/b/chosen.txt')
        settings.addRecentFolderFile('/b', '/b/other.txt')
        settings.addRecentFile('/b/chosen.txt')
        settings.addRecentFile('/standalone.txt')
      },
    })
    events.__emit('open-recent-folder', '/a')
    await vi.waitFor(() => expect(shellReport(core.__invokeCalls)?.folderPath).toBe('/a'))
    const folders = settings.getRecentFolders()
    events.__emit('open-recent-folder-file', { folder: '/b', path: '/b/chosen.txt' })
    await vi.waitFor(() => expect(settings.getLastFile()).toBe('/b/chosen.txt'))
    expect(core.__invokeCalls.filter(call => call.cmd === 'open_folder')).toHaveLength(1)
    expect(shellReport(core.__invokeCalls)?.folderPath).toBe('/a')
    expect(settings.getRecentFiles()).toEqual(['/standalone.txt', '/b/chosen.txt'])
    expect(settings.getRecentFolders()).toEqual(folders)
    expect(settings.getExplorerSession('/a')?.recentFiles).toEqual([])
    expect(settings.getExplorerSession('/b')?.recentFiles).toEqual(['/b/chosen.txt', '/b/other.txt'])
    expect(document.querySelector('[aria-selected="true"]')).toBeNull()
    expect(core.__invokeCalls).toContainEqual({
      cmd: 'read_document', args: { path: '/b/chosen.txt', folderId: null },
    })
  })

  it('preserves dirty edits and recency on cancelled or inaccessible folder-history opens, and removes confirmed-missing files everywhere', async () => {
    const { core, events, dialog, settings } = await launch(readDocuments, {
      prepare: settings => {
        settings.addRecentFolder('/b')
        settings.addRecentFolderFile('/b', '/b/missing.txt')
        settings.addRecentFolderFile('/b', '/b/keep.txt')
        settings.addRecentFolder('/')
        settings.addRecentFolderFile('/', '/b/missing.txt')
        settings.addRecentFile('/b/missing.txt')
      },
    })
    events.__emit('open-file', '/current.txt')
    await vi.waitFor(() => expect(settings.getLastFile()).toBe('/current.txt'))
    events.__emit('toggle-edit', null)
    await vi.waitFor(() => expect(document.querySelector('.cm-editor')).not.toBeNull())
    const view = EditorView.findFromDOM(document.querySelector<HTMLElement>('.cm-editor')!)!
    view.contentDOM.blur()
    view.dispatch({ changes: { from: 0, insert: 'unsaved ' } })
    dialog.__setMessageResult('Cancel')
    events.__emit('open-recent-folder-file', { folder: '/b', path: '/b/missing.txt' })
    await vi.waitFor(() => expect(savePrompts(dialog)).toHaveLength(1))
    expect(core.__invokeCalls.filter(call => call.cmd === 'read_document')).toHaveLength(1)

    let failure = 'Cannot read file (it may be inaccessible or its location unavailable)'
    core.__setInvokeImpl((cmd, args) => cmd === 'read_document' ? Promise.reject(failure) : readDocuments(cmd, args))
    dialog.__setMessageResult("Don't Save")
    events.__emit('open-recent-folder-file', { folder: '/b', path: '/b/missing.txt' })
    await vi.waitFor(() => expect(dialog.__getMessageCalls().some(call => call.msg.includes(failure))).toBe(true))
    expect(settings.getExplorerSession('/b')?.recentFiles).toEqual(['/b/keep.txt', '/b/missing.txt'])
    failure = 'File not found'
    events.__emit('open-recent-folder-file', { folder: '/b', path: '/b/missing.txt' })
    await vi.waitFor(() => expect(settings.getRecentFiles()).not.toContain('/b/missing.txt'))
    expect(settings.getExplorerSession('/b')?.recentFiles).toEqual(['/b/keep.txt'])
    expect(settings.getExplorerSession('/')?.recentFiles).toEqual([])
    expect(settings.getLastFile()).toBe('/current.txt')
    expect(view.state.doc.toString()).toBe('unsaved line one\nline two')
    expect(shellReport(core.__invokeCalls)?.dirty).toBe(true)
  })

  it('does not repopulate cleared history when an in-flight document open finishes', async () => {
    let finish: ((result: unknown) => void) | undefined
    const { core, events, settings } = await launch((cmd, args) => cmd === 'read_document'
      ? new Promise(resolve => { finish = resolve }) : readDocuments(cmd, args))
    events.__emit('open-recent-folder', '/docs')
    await vi.waitFor(() => expect(settings.getRecentFolders()).toEqual(['/docs']))
    events.__emit('open-file', '/docs/late.txt')
    await vi.waitFor(() => expect(finish).toBeDefined())
    events.__emit('clear-recent', null)
    finish?.({ path: '/docs/late.txt', kind: 'text', text: 'late' })
    await vi.waitFor(() => expect(settings.getLastFile()).toBe('/docs/late.txt'))
    document.getElementById('folder-tree')!.dispatchEvent(new Event('scroll'))
    window.dispatchEvent(new Event('pagehide'))
    expect(settings.getRecentFiles()).toEqual([])
    expect(settings.getRecentFolders()).toEqual([])
    expect(settings.getExplorerSession('/docs')).toBeNull()
    await vi.waitFor(() => expect(core.__invokeCalls.filter(call => call.cmd === 'sync_recent_menu').pop()?.args)
      .toEqual({ files: [], folders: [] }))
  })

  it('does not record superseded loads, including when a folder switch closes their document', async () => {
    const pending: { finish?: (result: unknown) => void } = {}
    const { core, events, settings } = await launch((cmd, args) => {
      if (cmd === 'read_document' && args?.path === '/a/late.txt') return new Promise(resolve => { pending.finish = resolve })
      return readDocuments(cmd, args)
    })
    events.__emit('open-recent-folder', '/a')
    await vi.waitFor(() => expect(shellReport(core.__invokeCalls)?.folderPath).toBe('/a'))
    events.__emit('open-file', '/a/late.txt')
    await vi.waitFor(() => expect(pending.finish).toBeDefined())
    events.__emit('open-file', '/a/newer.txt')
    await vi.waitFor(() => expect(settings.getLastFile()).toBe('/a/newer.txt'))
    pending.finish?.({ path: '/a/late.txt', kind: 'text', text: 'late' })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(settings.getRecentFiles()).toEqual(['/a/newer.txt'])
    expect(settings.getExplorerSession('/a')?.recentFiles).toEqual(['/a/newer.txt'])
    const firstFinish = pending.finish
    events.__emit('open-file', '/a/late.txt')
    await vi.waitFor(() => expect(pending.finish).not.toBe(firstFinish))
    events.__emit('open-recent-folder', '/b')
    await vi.waitFor(() => expect(shellReport(core.__invokeCalls)?.folderPath).toBe('/b'))
    pending.finish?.({ path: '/a/late.txt', kind: 'text', text: 'late' })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(settings.getLastFile()).toBeNull()
    expect(settings.getRecentFiles()).toEqual(['/a/newer.txt'])
    expect(settings.getExplorerSession('/a')?.recentFiles).toEqual(['/a/newer.txt'])
    expect(settings.getExplorerSession('/b')?.recentFiles).toEqual([])
  })

  it('opens recent folders through the access check and keeps a document inside them open', async () => {
    const { core, events, settings } = await launch(readDocuments)
    events.__emit('open-file', '/docs/guide.md')
    await vi.waitFor(() => expect(settings.getLastFile()).toBe('/docs/guide.md'))
    events.__emit('open-recent-folder', '/docs')
    await vi.waitFor(() => expect(document.getElementById('app')!.classList.contains('has-folder')).toBe(true))
    expect(core.__invokeCalls).toContainEqual({ cmd: 'open_folder', args: { path: '/docs' } })
    expect(settings.getLastFile()).toBe('/docs/guide.md')
  })

  it('resets preferences in place only after confirmation', async () => {
    const { core, events, dialog } = await launch(readDocuments, {
      prepare: settings => { settings.setThemePreference('dark'); settings.setTocVisible(false) },
    })
    dialog.__setConfirmResult(false)
    events.__emit('reset-preferences', null)
    await vi.waitFor(() => expect(dialog.__getConfirmCalls()).toHaveLength(1))
    expect(localStorage.getItem('theme')).toBe('dark')
    expect(shellReport(core.__invokeCalls)).toMatchObject({ tocVisible: false, theme: 'dark' })

    dialog.__setConfirmResult(true)
    events.__emit('reset-preferences', null)
    await vi.waitFor(() => expect(shellReport(core.__invokeCalls)).toMatchObject({ tocVisible: true, theme: 'system' }))
    expect(localStorage.getItem('theme')).toBe('system')
    expect(localStorage.getItem('toc')).toBeNull()
  })

  it('forgets granted locations but keeps the open document usable', async () => {
    const { core, events, dialog, settings } = await launch(readDocuments)
    events.__emit('open-file', '/docs/guide.md')
    await vi.waitFor(() => expect(settings.getLastFile()).toBe('/docs/guide.md'))
    dialog.__setConfirmResult(false)
    events.__emit('forget-grants', null)
    await vi.waitFor(() => expect(dialog.__getConfirmCalls()).toHaveLength(1))
    expect(core.__invokeCalls.some(call => call.cmd === 'forget_access_grants')).toBe(false)

    dialog.__setConfirmResult(true)
    events.__emit('forget-grants', null)
    await vi.waitFor(() => expect(core.__invokeCalls).toContainEqual({ cmd: 'forget_access_grants', args: { keepDocument: true } }))
    expect(document.getElementById('app')!.classList.contains('has-file')).toBe(true)

    core.__setInvokeImpl((cmd, args) => cmd === 'forget_access_grants'
      ? Promise.reject('Could not save access grants') : readDocuments(cmd, args))
    events.__emit('forget-grants', null)
    await vi.waitFor(() => expect(dialog.__getMessageCalls().some(call =>
      call.msg.includes('Could not save access grants'))).toBe(true))
  })

  it('resets all app data after confirming, warning about unsaved changes', async () => {
    const { core, events, dialog, settings } = await launch(readDocuments)
    core.__setInvokeImpl((cmd, args) => cmd === 'open_folder_dialog' ? '/docs' : readDocuments(cmd, args))
    events.__emit('open-folder', null)
    await vi.waitFor(() => expect(document.getElementById('app')!.classList.contains('has-folder')).toBe(true))
    events.__emit('open-file', '/docs/notes.txt')
    await vi.waitFor(() => expect(settings.getLastFile()).toBe('/docs/notes.txt'))
    events.__emit('toggle-edit', null)
    await vi.waitFor(() => expect(document.querySelector('.cm-editor')).not.toBeNull())
    const view = EditorView.findFromDOM(document.querySelector<HTMLElement>('.cm-editor')!)!
    view.contentDOM.blur()
    view.dispatch({ changes: { from: 0, insert: 'unsaved ' } })

    dialog.__setConfirmResult(false)
    events.__emit('reset-app-data', null)
    await vi.waitFor(() => expect(dialog.__getConfirmCalls()).toHaveLength(1))
    expect(dialog.__getConfirmCalls()[0]!.msg).toContain('unsaved changes will be discarded')
    expect(document.getElementById('app')!.classList.contains('has-file')).toBe(true)
    expect(settings.getRecentFiles()).toEqual(['/docs/notes.txt'])

    dialog.__setConfirmResult(true)
    events.__emit('reset-app-data', null)
    await vi.waitFor(() => expect(core.__invokeCalls).toContainEqual({ cmd: 'forget_access_grants', args: { keepDocument: false } }))
    await vi.waitFor(() => expect(core.__invokeCalls[core.__invokeCalls.length - 1]).toEqual({ cmd: 'sync_recent_menu', args: { files: [], folders: [] } }))
    const app = document.getElementById('app')!
    expect(app.classList.contains('has-file')).toBe(false)
    expect(app.classList.contains('has-folder')).toBe(false)
    expect(core.__invokeCalls).toContainEqual({ cmd: 'close_folder', args: undefined })
    expect(settings.getRecentFiles()).toEqual([])
    expect(settings.getRecentFolders()).toEqual([])
    expect(settings.getLastFile()).toBeNull()
    expect(settings.getExplorerSession('/docs')).toBeNull()
    expect(settings.getDocumentPosition('/docs/notes.txt')).toBeNull()
    // The default theme is stored again, as on a first launch.
    expect(localStorage.getItem('theme')).toBe('system')
  })
})
