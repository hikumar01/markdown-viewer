import { invoke } from '@tauri-apps/api/core'
import type { DocumentKind } from './document'
import type { ThemePreference } from './features/theme'

// Window state Rust uses to enable menu items, and to ask before quitting while
// `dirty`. Keep fields in sync with ShellReport in menu_bar.rs and
// __tests__/fixtures/shell-report.json (tests enforce); fill them in shellFacts().
export interface ShellReport {
  document: DocumentKind | null
  dirty: boolean
  editMode: boolean
  canBack: boolean
  canForward: boolean
  hasFolder: boolean
  folderPath: string | null
  explorerShown: boolean
  // The saved preference, not whether the panel is on screen.
  tocVisible: boolean
  theme: ThemePreference
  // A text field (editor, Find, explorer search) has focus.
  typing: boolean
}

// `typing` is tracked here; main.ts supplies the rest.
export type ReportedFacts = Omit<ShellReport, 'typing'>

const TEXT_INPUT_TYPES = new Set(['text', 'search', 'url', 'email', 'password', 'tel', 'number'])

function isTextField(target: EventTarget | null): boolean {
  if (target instanceof HTMLInputElement) return TEXT_INPUT_TYPES.has(target.type)
  return target instanceof HTMLTextAreaElement || (target instanceof HTMLElement && target.isContentEditable)
}

let readFacts: (() => ReportedFacts) | null = null
let typing = false
// JSON of the last report Rust accepted.
let sent: string | null = null

export function initShellSync(read: () => ReportedFacts): void {
  readFacts = read
  typing = isTextField(document.activeElement)
  document.addEventListener('focusin', e => { typing = isTextField(e.target); syncShell() })
  document.addEventListener('focusout', e => { typing = isTextField(e.relatedTarget); syncShell() })
  syncShell()
}

// Call after any reported state changes; sends only when the report differs.
export function syncShell(): void {
  if (!readFacts) return
  const report: ShellReport = { ...readFacts(), typing }
  const json = JSON.stringify(report)
  if (json === sent) return
  sent = json
  invoke('sync_shell', { report }).catch((err: unknown) => {
    // Unknown native state: send again next time.
    sent = null
    console.error(err)
  })
}
