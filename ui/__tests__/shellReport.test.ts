import { afterEach, describe, expect, it, vi } from 'vitest'
import fixture from './fixtures/shell-report.json?raw'
import type { ReportedFacts, ShellReport } from '../shellReport'

const FACTS: ReportedFacts = {
  document: null, dirty: false, editMode: false, canBack: false, canForward: false,
  hasFolder: false, folderPath: null, explorerShown: false, tocVisible: true, theme: 'system',
}

async function load() {
  vi.resetModules()
  const core = await import('./stubs/tauri-core')
  core.__resetInvoke()
  const shell = await import('../shellReport')
  const reports = () => core.__invokeCalls.filter(call => call.cmd === 'sync_shell')
    .map(call => call.args!.report as ShellReport)
  return { core, shell, reports }
}

describe('shell report', () => {
  afterEach(() => vi.restoreAllMocks())

  it('has exactly the fields Rust accepts', () => {
    // tsc checks the fields here and Rust parses the same fixture (menu_bar.rs),
    // so the two definitions can't drift apart.
    const sample: ShellReport = { ...FACTS, document: 'markdown', typing: false }
    expect(sample).toEqual(JSON.parse(fixture))
  })

  it('sends the whole report at start, then again only when it changes', async () => {
    const { shell, reports } = await load()
    const facts = { ...FACTS }
    shell.syncShell()
    expect(reports()).toEqual([])
    shell.initShellSync(() => facts)
    expect(reports()).toEqual([{ ...FACTS, typing: false }])
    shell.syncShell()
    expect(reports()).toHaveLength(1)
    facts.dirty = true
    shell.syncShell()
    expect(reports()).toEqual([{ ...FACTS, typing: false }, { ...FACTS, dirty: true, typing: false }])
  })

  it('reports typing while a text field has focus', async () => {
    const { shell, reports } = await load()
    document.body.innerHTML = '<input id="field" type="search"><button id="button"></button>'
    shell.initShellSync(() => FACTS)
    const typing = () => reports().pop()?.typing
    expect(typing()).toBe(false)
    const field = document.getElementById('field')!
    field.focus()
    expect(typing()).toBe(true)
    field.blur()
    expect(typing()).toBe(false)
    field.focus()
    document.getElementById('button')!.focus()
    expect(typing()).toBe(false)
  })

  it('sends the report again after a failed send', async () => {
    const { core, shell, reports } = await load()
    core.__setInvokeImpl(() => Promise.reject(new Error('menu gone')))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    shell.initShellSync(() => FACTS)
    await vi.waitFor(() => expect(console.error).toHaveBeenCalled())
    core.__setInvokeImpl(() => undefined)
    shell.syncShell()
    expect(reports()).toHaveLength(2)
  })
})
