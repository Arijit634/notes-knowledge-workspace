import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { App } from '../../app/App'
import { AuthRuntime } from '../auth/AuthRuntime'
import { notesApi, type NoteCore } from './NotesApi'
import { noteKeys } from './NotesKeys'
import { AttachmentXhrDouble, syntheticAttachment } from './AttachmentUpload.test-support'

const id = '01990a55-9e12-7ac4-8f5b-31aa4a91d401'
function markdownField() {
  openTools()
  if (!document.getElementById('note-markdown')) fireEvent.click(screen.getByRole('button', { name: 'Markdown source' }))
  return screen.getByLabelText('Markdown')
}
function openTools() {
  const button = screen.queryByRole('button', { name: 'Note tools' })
  if (button?.getAttribute('aria-expanded') === 'false') fireEvent.click(button)
}
const initial: NoteCore = { id, title: 'Saved title', markdown: 'Saved body', lifecycle: 'active',
  pinned: false, tags: [], aiEnabled: false, createdAt: '2026-09-30T00:00:00Z',
  updatedAt: '2026-09-30T00:00:00Z' }
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })
const problem = (status: number, code: string) => json({ type: 'about:blank', title: 'Safe', status,
  code, instance: `/api/notes/${id}`, traceId: `tr_${'a'.repeat(32)}` }, status,
{ 'Content-Type': 'application/problem+json' })

async function readyButton(name: string): Promise<HTMLButtonElement> {
  return waitFor(() => {
    openTools()
    const button = screen.getByRole('button', { name }) as HTMLButtonElement
    expect(button.disabled).toBe(false)
    return button
  })
}

function mount(path: string, state: 'authenticated' | 'anonymous' | 'mfaRequired' = 'authenticated',
  onRequest?: (method: string, path: string, body: unknown) => Response | undefined) {
  window.history.replaceState(null, '', path)
  const calls: Array<{ method: string; path: string; body: unknown; ifMatch: string | null }> = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const target = String(input), method = init?.method || 'GET'
    const body: unknown = init?.body ? JSON.parse(String(init.body)) : null
    calls.push({ method, path: target, body, ifMatch: new Headers(init?.headers).get('If-Match') })
    if (target === '/api/auth/session') return json({ state })
    if (target === '/api/auth/csrf') return json({ csrfToken: 'synthetic-proof' })
    if (target === '/api/me/note-preferences') return json({ defaultAiEnabledForNewNotes: false })
    const response = onRequest?.(method, target, body)
    if (response) return response
    if (target === `/api/notes/${id}/attachments` && method === 'GET') return json({ items: [], nextCursor: null })
    if (target === `/api/notes/${id}` && method === 'GET') return json(initial, 200, { ETag: '"e1"' })
    if (target === '/api/notes' && method === 'GET') return json({ items: [], nextCursor: null })
    return problem(503, 'service_unavailable')
  }))
  const auth = new AuthRuntime()
  render(<App auth={auth} />)
  return { calls, auth }
}

// Compile the lazy route module before measuring DOM-state transitions. Cold
// Vite transformation is not part of the simulated request/authority lifecycle.
beforeAll(async () => { await Promise.all([import('./NotesPages'), import('./MarkdownEditorAdapter')]) }, 60_000)
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); window.history.replaceState(null, '', '/') })

describe('private Notes browser journey', () => {
  it('blocks the Create shortcut during discard confirmation and keeps the draft on Keep writing', async () => {
    const { calls } = mount('/notes/new')
    await screen.findByRole('dialog', { name: 'New note' })
    const ai = screen.getByRole('checkbox', { name: 'Use this note with AI' }) as HTMLInputElement
    await waitFor(() => expect(ai.disabled).toBe(false))
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Uncommitted writing' } })
    fireEvent.click(ai)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await screen.findByRole('dialog', { name: 'Leave with unsaved changes?' })
    fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    expect(calls.filter(c => c.method === 'POST' && c.path === '/api/notes')).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: 'Keep writing' }))
    expect(ai.checked).toBe(true)
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Uncommitted writing')
  })
  it('protects a new Note whose only unsaved change is AI permission', async () => {
    mount('/notes/new')
    const choice = await screen.findByRole('checkbox', { name: 'Use this note with AI' })
    await waitFor(() => expect((choice as HTMLInputElement).disabled).toBe(false))
    fireEvent.click(choice)
    expect((choice as HTMLInputElement).checked).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: /^Cancel$/ }))
    await screen.findByRole('dialog', { name: 'Leave with unsaved changes?' })
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Leave with unsaved changes?' }), { key: 'Escape' })
    expect((choice as HTMLInputElement).checked).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: /^Cancel$/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Discard changes and leave' }))
    await screen.findByRole('heading', { name: 'No notes yet' })
    fireEvent.click(screen.getAllByRole('link', { name: 'New note' })[0])
    expect((await screen.findByRole('checkbox', { name: 'Use this note with AI' }) as HTMLInputElement).checked).toBe(false)
  })
  it.each([200, 412])('discards a late Save %s after the authenticated viewer epoch ends', async status => {
    const { auth } = mount(`/notes/${id}`)
    await screen.findByDisplayValue('Saved title')
    let complete!: (response: Response) => void
    const pending = new Promise<Response>(resolve => { complete = resolve })
    const original = vi.mocked(fetch).getMockImplementation()!
    vi.mocked(fetch).mockImplementation((input, init) => init?.method === 'PUT' ? pending : original(input, init))
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Old private draft' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save note' }))
    await screen.findByText('Saving…')
    await act(async () => { await auth.establish('anonymous') })
    await screen.findByRole('heading', { name: 'Welcome back' })
    const reads = vi.mocked(fetch).mock.calls.length
    await act(async () => { complete(status === 200 ? json({ ...initial, title: 'Old private draft' }, 200, { ETag: '"e2"' }) : problem(412, 'stale_write')); await pending })
    expect(auth.queries.getQueryCache().getAll()).toHaveLength(0)
    expect(vi.mocked(fetch).mock.calls).toHaveLength(reads)
    expect(screen.queryByDisplayValue('Old private draft')).toBeNull()
  })
  it('presents a Notes library with landmarks, real navigation, tag chips and pinned metadata', async () => {
    mount('/notes', 'authenticated', (method, path) => method === 'GET' && path === '/api/notes'
      ? json({ items: [{ ...initial, pinned: true, tags: ['Ideas', 'Watch later'] }], nextCursor: null }) : undefined)
    await screen.findByRole('link', { name: /Saved title/ })
    expect(screen.getAllByRole('main')).toHaveLength(1)
    const nav = screen.getByRole('navigation', { name: 'Workspace navigation' })
    expect(Array.from(nav.querySelectorAll(':scope > a')).map(link => link.getAttribute('href'))).toEqual(['/notes', '/ask', '/publications', '/explore'])
    expect(Array.from(document.querySelectorAll('.workspace-account-menu a')).map(link => link.getAttribute('href'))).toEqual(['/settings/profile', '/settings/public-profile', '/settings/privacy', '/settings/security'])
    expect(within(nav).getByRole('link', { name: 'All notes' }).getAttribute('aria-current')).toBe('page')
    expect(screen.getByRole('link', { name: 'Skip to Notes content' }).getAttribute('href')).toBe('#notes-content')
    expect(screen.getByRole('list', { name: 'Tags' }).textContent).toBe('IdeasWatch later')
    expect(screen.getByText('Pinned')).toBeTruthy()
    expect(screen.getByRole('searchbox', { name: 'Search notes' })).toBeTruthy()
  })

  it('keeps library failure distinct from empty state and exposes a working retry', async () => {
    let failed = true
    mount('/notes', 'authenticated', (method, path) => method === 'GET' && path === '/api/notes'
      ? failed ? problem(503, 'service_unavailable') : json({ items: [], nextCursor: null }) : undefined)
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Notes are temporarily unavailable')
    expect(screen.queryByText('No notes yet')).toBeNull()
    failed = false
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await screen.findByRole('heading', { name: 'No notes yet' })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('groups tools separately from authoring and labels the explicit-save shortcut', async () => {
    mount(`/notes/${id}`)
    await screen.findByDisplayValue('Saved title')
    openTools()
    expect(screen.getByRole('complementary', { name: 'Note tools' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Read' }))
    expect(screen.getByRole('region', { name: 'Markdown preview' })).toBeTruthy()
    expect(markdownField().getAttribute('aria-describedby')).toBe('markdown-help')
    expect(screen.getByText(/Ctrl\/Cmd \+ S/)).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Unsaved title' } })
    expect(screen.getByRole('status', { name: 'Save status' }).textContent).toBe('Unsaved changes')
    fireEvent.click(screen.getByRole('button', { name: 'Markdown source' }))
    expect(screen.queryByRole('region', { name: 'Markdown preview' })).toBeNull()
  })

  const versionId = '01990a55-9e12-7ac4-8f5b-31aa4a91d402'
  const checkpoint = { id: versionId, title: 'Historical title', markdown: 'Historical body',
    sourceRevision: 1, checkpointKind: 'policy', createdAt: '2026-09-30T00:00:00Z' }
  function historyResponse(method: string, path: string): Response | undefined {
    if (method === 'GET' && path === `/api/notes/${id}/versions`) return json({ items: [checkpoint], nextCursor: null })
    if (method === 'GET' && path === `/api/notes/${id}/versions/${versionId}`) return json(checkpoint)
    return undefined
  }

  it('inspects history without changing a dirty draft, then explicitly restores and adopts the new save base', async () => {
    const { calls } = mount(`/notes/${id}`, 'authenticated', (method, path, body) => {
      if (method === 'POST' && path.endsWith('/restore')) return json({ ...initial, title: checkpoint.title,
        markdown: checkpoint.markdown }, 200, { ETag: '"restored"' })
      if (method === 'PUT' && path === `/api/notes/${id}`) return json({ ...initial, ...body as object }, 200, { ETag: '"next"' })
      return historyResponse(method, path)
    })
    await screen.findByDisplayValue('Saved title')
    openTools()
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Unsaved title' } })
    fireEvent.change(markdownField(), { target: { value: ' Exact draft\n ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Show version history' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect Historical title' }))
    await screen.findByRole('region', { name: 'Selected checkpoint' })
    expect((markdownField() as HTMLTextAreaElement).value).toBe(' Exact draft\n ')
    fireEvent.click(await readyButton('Restore this checkpoint'))
    await screen.findByRole('dialog', { name: 'Restore saved checkpoint?' })
    expect(screen.getByText(/draft will be discarded, not saved/)).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Keep current note' }))
    fireEvent.keyDown(document, { ctrlKey: true, key: 's' })
    expect(calls.some(call => call.method === 'PUT')).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Keep current note' }))
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Unsaved title')
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Restore this checkpoint' }))
    expect(calls.some(call => call.method === 'POST')).toBe(false)
    fireEvent.click(await readyButton('Restore this checkpoint'))
    fireEvent.click(await screen.findByRole('button', { name: 'Restore and discard draft' }))
    await screen.findByDisplayValue('Historical title')
    expect((markdownField() as HTMLTextAreaElement).value).toBe('Historical body')
    expect(screen.getByText('Saved')).toBeTruthy()
    expect(calls.filter(call => call.method === 'POST')).toEqual([{ method: 'POST',
      path: `/api/notes/${id}/versions/${versionId}/restore`, body: { confirmRestore: true }, ifMatch: '"e1"' }])
    expect(calls.filter(call => call.path.endsWith('/versions'))).toHaveLength(2)
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'After restore' } })
    fireEvent.click(await readyButton('Save note'))
    await screen.findByText('Saved')
    expect(calls.find(call => call.method === 'PUT')?.ifMatch).toBe('"restored"')
  })

  it('a stale restore preserves the exact dirty draft and does not retry or Save it', async () => {
    let failed = false
    const { calls } = mount(`/notes/${id}`, 'authenticated', (method, path) => {
      if (method === 'POST' && path.endsWith('/restore')) { failed = true; return problem(412, 'stale_write') }
      if (failed && method === 'GET' && path === `/api/notes/${id}`) return json({ ...initial, title: 'Other tab' }, 200, { ETag: '"e2"' })
      return historyResponse(method, path)
    })
    await screen.findByDisplayValue('Saved title')
    openTools()
    fireEvent.change(markdownField(), { target: { value: ' Exact unsaved\n**body** ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Show version history' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect Historical title' }))
    fireEvent.click(await readyButton('Restore this checkpoint'))
    fireEvent.click(await screen.findByRole('button', { name: 'Restore and discard draft' }))
    await screen.findByRole('region', { name: 'Save conflict' })
    expect((markdownField() as HTMLTextAreaElement).value).toBe(' Exact unsaved\n**body** ')
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Saved title')
    expect(calls.filter(call => call.method === 'POST')).toHaveLength(1)
    expect(calls.some(call => call.method === 'PUT')).toBe(false)
    expect((screen.getByRole('button', { name: 'Restore this checkpoint' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Save note' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it.each(['archived', 'trashed'] as const)('allows %s history inspection but not restore', async lifecycle => {
    mount(`/notes/${id}`, 'authenticated', (method, path) => {
      if (method === 'GET' && path === `/api/notes/${id}`) return json({ ...initial, lifecycle }, 200, { ETag: '"e1"' })
      return historyResponse(method, path)
    })
    await screen.findByDisplayValue('Saved title')
    openTools()
    fireEvent.click(screen.getByRole('button', { name: 'Show version history' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect Historical title' }))
    await screen.findByText('Historical body')
    expect((screen.getByRole('button', { name: 'Restore this checkpoint' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('history pagination is bounded and unavailable checkpoints do not change the editor', async () => {
    const { calls } = mount(`/notes/${id}`, 'authenticated', (method, path) => {
      if (method === 'GET' && path === `/api/notes/${id}/versions`) return json({ items: [checkpoint], nextCursor: 'opaque-cursor' })
      if (method === 'GET' && path.endsWith('/versions?cursor=opaque-cursor')) return json({ items: [
        { ...checkpoint, id: 'older', title: 'Older checkpoint', sourceRevision: 1 }], nextCursor: null })
      if (method === 'GET' && path.endsWith(`/versions/${versionId}`)) return problem(404, 'resource_not_found')
      return undefined
    })
    await screen.findByDisplayValue('Saved title')
    openTools()
    fireEvent.click(screen.getByRole('button', { name: 'Show version history' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Load older checkpoints' }))
    await screen.findByRole('button', { name: 'Inspect Older checkpoint' })
    expect(screen.queryByRole('button', { name: 'Load older checkpoints' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Inspect Historical title' }))
    await screen.findByText('This checkpoint is unavailable.')
    expect(screen.queryByRole('button', { name: 'Restore this checkpoint' })).toBeNull()
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Saved title')
    expect(calls.some(call => call.method !== 'GET')).toBe(false)
  })

  it('adopts AI permission and ETag without saving or changing the exact dirty draft', async () => {
    const { calls } = mount(`/notes/${id}`, 'authenticated', (method, path, body) => {
      if (method === 'PUT' && path.endsWith('/ai-access')) return json({ ...initial, aiEnabled: true }, 200, { ETag: '"e2"' })
      if (method === 'PUT' && path === `/api/notes/${id}`) return json({ ...initial, ...body as object, aiEnabled: true }, 200, { ETag: '"e3"' })
      return undefined
    })
    await screen.findByDisplayValue('Saved title')
    openTools()
    expect(screen.getByText(/Writing and ordinary search still work/)).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: ' Exact title ' } })
    fireEvent.change(markdownField(), { target: { value: 'Exact\n**draft** ' } })
    fireEvent.click(await readyButton('Enable AI'))
    await readyButton('Disable AI')
    expect(screen.getByText('AI access is ON.')).toBeTruthy()
    expect(screen.getByText(/after permission and processing checks pass/)).toBeTruthy()
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe(' Exact title ')
    expect((markdownField() as HTMLTextAreaElement).value).toBe('Exact\n**draft** ')
    expect(screen.getByText('Unsaved changes')).toBeTruthy()
    expect(calls.filter(call => call.method === 'PUT')).toEqual([
      { method: 'PUT', path: `/api/notes/${id}/ai-access`, body: { aiEnabled: true }, ifMatch: '"e1"' },
    ])
    fireEvent.click(await readyButton('Save note'))
    await screen.findByText('Saved')
    expect(calls.filter(call => call.method === 'PUT')[1]).toEqual({ method: 'PUT', path: `/api/notes/${id}`,
      body: { title: ' Exact title ', markdown: 'Exact\n**draft** ' }, ifMatch: '"e2"' })
    expect(calls.some(call => /knowledge|processing|acknowledgement|ai-access-bulk/.test(call.path))).toBe(false)
  })

  it('AI conflict retains the exact draft and requires reconciliation, not a silent retry', async () => {
    let conflict = false
    const { calls } = mount(`/notes/${id}`, 'authenticated', (method, path) => {
      if (method === 'PUT' && path.endsWith('/ai-access')) { conflict = true; return problem(412, 'stale_write') }
      if (conflict && method === 'GET' && path === `/api/notes/${id}`) return json({ ...initial, aiEnabled: true }, 200, { ETag: '"e2"' })
      return undefined
    })
    await screen.findByDisplayValue('Saved title')
    openTools()
    fireEvent.change(markdownField(), { target: { value: ' Exact draft\n ' } })
    fireEvent.click(await readyButton('Enable AI'))
    await screen.findByRole('region', { name: 'Save conflict' })
    expect((markdownField() as HTMLTextAreaElement).value).toBe(' Exact draft\n ')
    expect((screen.getByRole('button', { name: 'Save note' }) as HTMLButtonElement).disabled).toBe(true)
    expect(calls.filter(call => call.method === 'PUT')).toHaveLength(1)
    expect(calls.some(call => call.path === '/api/notes/ai-access-bulk')).toBe(false)
  })

  it('disabling AI displays authoritative OFF without implying encryption or saving', async () => {
    const { calls } = mount(`/notes/${id}`, 'authenticated', (method, path) => {
      if (method === 'GET' && path === `/api/notes/${id}`) return json({ ...initial, aiEnabled: true }, 200, { ETag: '"e1"' })
      if (method === 'PUT' && path.endsWith('/ai-access')) return json(initial, 200, { ETag: '"e2"' })
      return undefined
    })
    await screen.findByDisplayValue('Saved title')
    openTools()
    fireEvent.click(await readyButton('Disable AI'))
    await readyButton('Enable AI')
    expect(screen.getByText('AI access is OFF.')).toBeTruthy()
    expect(screen.getByText(/not encryption or a visibility change/)).toBeTruthy()
    expect(calls.filter(call => call.method === 'PUT')).toEqual([
      { method: 'PUT', path: `/api/notes/${id}/ai-access`, body: { aiEnabled: false }, ifMatch: '"e1"' },
    ])
  })

  it.each(['active', 'archived'] as const)('does not offer permanent deletion for %s notes', async lifecycle => {
    mount(`/notes/${id}`, 'authenticated', (method, path) => method === 'GET' && path === `/api/notes/${id}`
      ? json({ ...initial, lifecycle }, 200, { ETag: '"e1"' }) : undefined)
    await screen.findByDisplayValue('Saved title')
    openTools()
    expect(screen.queryByRole('button', { name: 'Permanent delete' })).toBeNull()
  })

  it('explicitly confirms abandoning a dirty draft and evicts all deleted private content on 204', async () => {
    const { calls, auth } = mount(`/notes/${id}`, 'authenticated', (method, path) => {
      if (method === 'GET' && path === `/api/notes/${id}`) return json({ ...initial, lifecycle: 'trashed' }, 200, { ETag: '"e1"' })
      if (method === 'DELETE') return new Response(null, { status: 204 })
      return undefined
    })
    await screen.findByDisplayValue('Saved title')
    openTools()
    const scope = auth.session.viewerScope
    for (const lifecycle of ['active', 'archived', 'trashed']) auth.queries.setQueryData(
      noteKeys.list(scope, { lifecycle, sort: 'updatedAtDesc' }),
      { pages: [{ items: [initial], nextCursor: null }], pageParams: [null] })
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: ' Exact unsaved title ' } })
    fireEvent.change(markdownField(), { target: { value: 'Exact\n**draft** ' } })
    fireEvent.click(await readyButton('Permanent delete'))
    expect(screen.getByText(/Unlike Trash, permanent deletion cannot be undone/)).toBeTruthy()
    expect(screen.getByText(/Your unsaved title and Markdown will be discarded, not saved/)).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Keep note' }))
    fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Permanently delete and discard draft' }))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Permanent delete' }))
    expect(calls.some(call => call.method === 'DELETE' || call.method === 'PUT')).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Permanent delete' }))
    fireEvent.click(screen.getByRole('button', { name: 'Permanently delete and discard draft' }))
    await screen.findByRole('heading', { name: 'Notes' })
    expect(screen.getByRole('button', { name: 'Trashed notes' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.queryByDisplayValue(' Exact unsaved title ')).toBeNull()
    expect(auth.queries.getQueryData(noteKeys.core(scope, id))).toBeUndefined()
    const lists = auth.queries.getQueriesData({ queryKey: noteKeys.lists(scope) })
    expect(JSON.stringify(lists)).not.toContain('Saved body')
    expect(calls.filter(call => call.method === 'DELETE')).toEqual([
      { method: 'DELETE', path: `/api/notes/${id}`, body: { confirmPermanentDelete: true }, ifMatch: '"e1"' },
    ])
    expect(calls.some(call => call.method === 'PUT')).toBe(false)
  })

  it('requires separate explicit unpublish confirmation for permanent deletion', async () => {
    const { calls } = mount(`/notes/${id}`, 'authenticated', (method, path, body) => {
      if (method === 'GET' && path === `/api/notes/${id}`) return json({ ...initial, lifecycle: 'trashed' }, 200, { ETag: '"e1"' })
      if (method === 'DELETE') return (body as { confirmPublicationUnpublish?: boolean })?.confirmPublicationUnpublish
        ? new Response(null, { status: 204 }) : problem(409, 'publication_consequence_required')
      return undefined
    })
    await screen.findByDisplayValue('Saved title')
    openTools()
    fireEvent.click(await readyButton('Permanent delete'))
    fireEvent.click(screen.getByRole('button', { name: 'Permanently delete' }))
    await screen.findByRole('dialog', { name: 'Unpublish and permanently delete?' })
    expect(calls.filter(call => call.method === 'DELETE')).toHaveLength(1)
    fireEvent.click(await readyButton('Unpublish and permanently delete'))
    await screen.findByRole('heading', { name: 'Notes' })
    expect(calls.filter(call => call.method === 'DELETE').map(call => call.body)).toEqual([
      { confirmPermanentDelete: true }, { confirmPermanentDelete: true, confirmPublicationUnpublish: true },
    ])
  })

  it('keeps a dirty draft until explicit reauth departure and never replays delete after reauthentication', async () => {
    let recent = false
    const { calls, auth } = mount(`/notes/${id}`, 'authenticated', (method, path) => {
      if (method === 'GET' && path === `/api/notes/${id}`) return json({ ...initial, lifecycle: 'trashed' }, 200, { ETag: '"e1"' })
      if (method === 'DELETE') return recent ? new Response(null, { status: 204 }) : problem(403, 'recent_authentication_required')
      if (path === '/api/me/security') return json({ email: 'synthetic@example.test', passwordConfigured: true, mfaState: 'disabled', oidcLinks: [] })
      if (path === '/api/auth/reauth/password') { recent = true; return new Response(null, { status: 204 }) }
      return undefined
    })
    await screen.findByDisplayValue('Saved title')
    openTools()
    fireEvent.change(markdownField(), { target: { value: 'Exact dirty draft' } })
    fireEvent.click(await readyButton('Permanent delete'))
    fireEvent.click(screen.getByRole('button', { name: 'Permanently delete and discard draft' }))
    await screen.findByRole('dialog', { name: 'Confirm your identity before deleting' })
    expect((markdownField() as HTMLTextAreaElement).value).toBe('Exact dirty draft')
    expect(auth.continuation.returnIntent).toBeNull()
    expect(window.location.pathname).toBe(`/notes/${id}`)
    fireEvent.click(await readyButton('Discard draft and confirm identity'))
    await screen.findByRole('heading', { name: 'Confirm your identity' })
    expect(auth.continuation.returnIntent).toBe(`/notes/${id}`)
    fireEvent.change(await screen.findByLabelText('Password'), { target: { value: 'Synthetic-password-123!' } })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm with password' }))
    await screen.findByDisplayValue('Saved title')
    openTools()
    expect(auth.continuation.returnIntent).toBeNull()
    expect(calls.filter(call => call.method === 'DELETE')).toHaveLength(1)
    expect(calls.some(call => call.method === 'PUT')).toBe(false)
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(await readyButton('Permanent delete'))
    expect(calls.filter(call => call.method === 'DELETE')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Permanently delete' }))
    await screen.findByRole('heading', { name: 'Notes' })
    expect(calls.filter(call => call.method === 'DELETE')).toHaveLength(2)
  })

  it.each([412, 503])('preserves the exact draft and private cache on failed permanent delete (%s)', async status => {
    const { calls, auth } = mount(`/notes/${id}`, 'authenticated', (method, path) => {
      if (method === 'GET' && path === `/api/notes/${id}`) return json({ ...initial, lifecycle: 'trashed' }, 200, { ETag: '"e1"' })
      if (method === 'DELETE') return problem(status, status === 412 ? 'stale_write' : 'service_unavailable')
      return undefined
    })
    await screen.findByDisplayValue('Saved title')
    openTools()
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: ' Exact unsaved title ' } })
    fireEvent.click(await readyButton('Permanent delete'))
    fireEvent.click(screen.getByRole('button', { name: 'Permanently delete and discard draft' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe(' Exact unsaved title ')
    expect(window.location.pathname).toBe(`/notes/${id}`)
    expect(auth.queries.getQueryData(noteKeys.core(auth.session.viewerScope, id))).toBeTruthy()
    expect(calls.filter(call => call.method === 'DELETE')).toHaveLength(1)
    expect(calls.some(call => call.method === 'PUT')).toBe(false)
  })

  it.each(['active', 'archived'] as const)('preserves exact dirty drafts through Trash and Restore to %s', async previous => {
    const { calls, auth } = mount(`/notes/${id}`, 'authenticated', (method, path) => {
      if (method === 'GET' && path === `/api/notes/${id}`) return json({ ...initial, lifecycle: previous }, 200, { ETag: '"e1"' })
      if (path.endsWith('/trash')) return json({ ...initial, lifecycle: 'trashed' }, 200, { ETag: '"e2"' })
      if (path.endsWith('/restore')) return json({ ...initial, lifecycle: previous }, 200, { ETag: '"e3"' })
      return undefined
    })
    await screen.findByDisplayValue('Saved title')
    openTools()
    for (const lifecycle of ['active', 'archived', 'trashed']) auth.queries.setQueryData(
      noteKeys.list(auth.session.viewerScope, { lifecycle, sort: 'updatedAtDesc' }),
      { pages: [{ items: [], nextCursor: null }], pageParams: [null] })
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: ' Exact title ' } })
    fireEvent.change(markdownField(), { target: { value: 'Exact\n**draft** ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Trash' }))
    const confirmation = screen.getByRole('button', { name: 'Trash and keep draft' })
    expect(document.activeElement).toBe(confirmation)
    fireEvent.keyDown(confirmation, { key: 'Tab' })
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Keep editing' }))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Trash' }))
    expect(calls.some(call => call.method === 'POST')).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Trash' }))
    fireEvent.click(screen.getByRole('button', { name: 'Trash and keep draft' }))
    await readyButton('Restore')
    expect(screen.getByRole('button', { name: 'Save note' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('button', { name: 'Edit tags' }).hasAttribute('disabled')).toBe(true)
    fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    expect(calls.some(call => call.method === 'PUT')).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }))
    await readyButton('Trash')
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe(' Exact title ')
    expect((markdownField() as HTMLTextAreaElement).value).toBe('Exact\n**draft** ')
    expect(screen.getByText('Unsaved changes')).toBeTruthy()
    expect(calls.filter(call => call.method === 'POST')).toEqual([
      { method: 'POST', path: `/api/notes/${id}/trash`, body: null, ifMatch: '"e1"' },
      { method: 'POST', path: `/api/notes/${id}/restore`, body: null, ifMatch: '"e2"' },
    ])
    expect(screen.getByRole('button', { name: 'Save note' }).hasAttribute('disabled')).toBe(previous === 'archived')
    for (const lifecycle of ['active', 'archived', 'trashed']) expect(auth.queries.getQueryState(
      noteKeys.list(auth.session.viewerScope, { lifecycle, sort: 'updatedAtDesc' }))?.isInvalidated).toBe(true)
  })

  it('requires a separate explicit public-copy confirmation, never inferred from dirty confirmation', async () => {
    let confirmed = false
    const { calls } = mount(`/notes/${id}`, 'authenticated', (_method, path, body) => {
      if (path.endsWith('/trash')) {
        confirmed = !!(body as { confirmPublicationUnpublish?: boolean } | null)?.confirmPublicationUnpublish
        return confirmed ? json({ ...initial, lifecycle: 'trashed' }, 200, { ETag: '"e2"' })
          : problem(409, 'publication_consequence_required')
      }
      return undefined
    })
    await screen.findByDisplayValue('Saved title')
    openTools()
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: ' Unsaved ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Trash' }))
    fireEvent.click(screen.getByRole('button', { name: 'Trash and keep draft' }))
    const publicConfirmation = await screen.findByRole('button', { name: 'Unpublish and trash' })
    await waitFor(() => expect(publicConfirmation.hasAttribute('disabled')).toBe(false))
    expect(document.activeElement).toBe(publicConfirmation)
    expect(screen.getByText('Continuing will unpublish the current public copy. Restore will not republish it.')).toBeTruthy()
    expect(confirmed).toBe(false)
    expect(calls.filter(call => call.method === 'POST')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    expect(calls.filter(call => call.method === 'POST')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Trash' }))
    fireEvent.click(screen.getByRole('button', { name: 'Trash and keep draft' }))
    fireEvent.click(await readyButton('Unpublish and trash'))
    await readyButton('Restore')
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe(' Unsaved ')
    expect(calls.filter(call => call.method === 'POST').map(call => [call.body, call.ifMatch])).toEqual([
      [null, '"e1"'], [null, '"e1"'], [{ confirmPublicationUnpublish: true }, '"e1"'],
    ])
  })

  it.each(['trash', 'restore'] as const)('preserves draft and validator on stale %s', async command => {
    const { calls } = mount(`/notes/${id}`, 'authenticated', (method, path) => {
      if (method === 'GET' && path === `/api/notes/${id}`) return json({ ...initial,
        lifecycle: command === 'restore' ? 'trashed' : 'active' }, 200, { ETag: '"e1"' })
      if (path.endsWith('/' + command)) return problem(412, 'stale_write')
      return undefined
    })
    await screen.findByDisplayValue('Saved title')
    openTools()
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Exact stale draft' } })
    fireEvent.click(screen.getByRole('button', { name: command === 'trash' ? 'Trash' : 'Restore' }))
    if (command === 'trash') fireEvent.click(screen.getByRole('button', { name: 'Trash and keep draft' }))
    await screen.findByRole('heading', { name: 'Another version was saved' })
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Exact stale draft')
    expect(calls.filter(call => call.method === 'POST')).toHaveLength(1)
    expect(calls.find(call => call.method === 'POST')?.ifMatch).toBe('"e1"')
  })

  it('loads the Trashed collection through the existing Notes list query family', async () => {
    const { calls } = mount('/notes', 'authenticated', (_method, path) => {
      if (path === '/api/notes?lifecycle=trashed') return json({ items: [{ ...initial, lifecycle: 'trashed' }], nextCursor: null })
      return undefined
    })
    await screen.findByText('No notes yet')
    fireEvent.click(screen.getByRole('button', { name: 'Trashed notes' }))
    await screen.findByRole('link', { name: /Saved title/ })
    expect(calls.some(call => call.path === '/api/notes?lifecycle=trashed')).toBe(true)
    expect(window.location.pathname).toBe('/notes')
  })

  it('pins and unpins with current validators without saving a dirty draft', async () => {
    const { calls, auth } = mount(`/notes/${id}`, 'authenticated', (method, path, body) => {
      if (path === `/api/notes/${id}/pin`) return json({ ...initial, pinned: method === 'PUT' },
        200, { ETag: method === 'PUT' ? '"e2"' : '"e3"' })
      if (method === 'PUT' && path === `/api/notes/${id}`) return json({ ...initial, ...body as object }, 200, { ETag: '"e4"' })
      return undefined
    })
    await screen.findByDisplayValue('Saved title', {}, { timeout: 5000 })
    openTools()
    for (const lifecycle of ['active', 'archived']) auth.queries.setQueryData(
      noteKeys.list(auth.session.viewerScope, { lifecycle, sort: 'updatedAtDesc' }),
      { pages: [{ items: [initial], nextCursor: null }], pageParams: [null] })
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: ' Exact title ' } })
    fireEvent.change(markdownField(), { target: { value: 'Exact\n**draft** ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Pin' }))
    fireEvent.click(await readyButton('Unpin'))
    await readyButton('Pin')
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe(' Exact title ')
    expect((markdownField() as HTMLTextAreaElement).value).toBe('Exact\n**draft** ')
    expect(screen.getByText('Unsaved changes')).toBeTruthy()
    expect(calls.filter(call => call.path.endsWith('/pin'))).toEqual([
      { method: 'PUT', path: `/api/notes/${id}/pin`, body: null, ifMatch: '"e1"' },
      { method: 'DELETE', path: `/api/notes/${id}/pin`, body: null, ifMatch: '"e2"' },
    ])
    for (const lifecycle of ['active', 'archived']) expect(auth.queries.getQueryState(
      noteKeys.list(auth.session.viewerScope, { lifecycle, sort: 'updatedAtDesc' }))?.isInvalidated).toBe(true)
    expect(calls.some(call => call.method === 'PUT' && call.path === `/api/notes/${id}`)).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Save note' }))
    await screen.findByText('Saved')
    expect(calls.find(call => call.method === 'PUT' && call.path === `/api/notes/${id}`)?.ifMatch).toBe('"e3"')
  })

  it('confirms dirty Archive, preserves the draft, and requires Return before Save', async () => {
    const { calls } = mount(`/notes/${id}`, 'authenticated', (method, path, body) => {
      if (method === 'POST' && path === `/api/notes/${id}/archive`) return json({ ...initial, lifecycle: 'archived' }, 200, { ETag: '"e2"' })
      if (method === 'POST' && path === `/api/notes/${id}/return-from-archive`) return json(initial, 200, { ETag: '"e3"' })
      if (method === 'PUT' && path === `/api/notes/${id}`) return json({ ...initial, ...body as object }, 200, { ETag: '"e4"' })
      return undefined
    })
    await screen.findByDisplayValue('Saved title', {}, { timeout: 5000 })
    openTools()
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: ' Unsaved title ' } })
    fireEvent.change(markdownField(), { target: { value: 'Unsaved\nbody ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
    const confirm = await screen.findByRole('button', { name: 'Archive and keep draft' })
    expect(document.activeElement).toBe(confirm)
    fireEvent.keyDown(confirm, { key: 'Tab' })
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Keep editing' }))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Archive' }))
    expect(calls.some(call => call.method === 'POST')).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
    fireEvent.click(screen.getByRole('button', { name: 'Archive and keep draft' }))
    await readyButton('Return from archive')
    expect(screen.getByRole('button', { name: 'Save note' }).hasAttribute('disabled')).toBe(true)
    fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    expect(calls.some(call => call.method === 'PUT' && call.path === `/api/notes/${id}`)).toBe(false)
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe(' Unsaved title ')
    expect((markdownField() as HTMLTextAreaElement).value).toBe('Unsaved\nbody ')
    fireEvent.click(screen.getByRole('button', { name: 'Return from archive' }))
    await readyButton('Archive')
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe(' Unsaved title ')
    expect((markdownField() as HTMLTextAreaElement).value).toBe('Unsaved\nbody ')
    fireEvent.click(screen.getByRole('button', { name: 'Save note' }))
    await screen.findByText('Saved')
    expect(calls.filter(call => call.method === 'POST').map(call => [call.path, call.ifMatch]))
      .toEqual([[`/api/notes/${id}/archive`, '"e1"'], [`/api/notes/${id}/return-from-archive`, '"e2"']])
    expect(calls.find(call => call.method === 'PUT' && call.path === `/api/notes/${id}`)?.ifMatch).toBe('"e3"')
  })

  it.each(['pin', 'archive', 'return-from-archive'])('keeps the exact draft and requires reconciliation after stale %s', async action => {
    const original = { ...initial, lifecycle: action === 'return-from-archive' ? 'archived' as const : 'active' as const }
    const { calls } = mount(`/notes/${id}`, 'authenticated', (method, path) => {
      if (method === 'GET' && path === `/api/notes/${id}`) return json(original, 200, { ETag: '"e1"' })
      if (path === `/api/notes/${id}/${action}`) return problem(412, 'stale_write')
      return undefined
    })
    await screen.findByDisplayValue('Saved title', {}, { timeout: 5000 })
    openTools()
    fireEvent.change(markdownField(), { target: { value: ' Exact\nlocal draft ' } })
    fireEvent.click(screen.getByRole('button', { name: action === 'pin' ? 'Pin' : action === 'archive' ? 'Archive' : 'Return from archive' }))
    if (action === 'archive') fireEvent.click(screen.getByRole('button', { name: 'Archive and keep draft' }))
    await screen.findByRole('heading', { name: 'Another version was saved' })
    expect((markdownField() as HTMLTextAreaElement).value).toBe(' Exact\nlocal draft ')
    expect(screen.getByRole('button', { name: 'Save note' }).hasAttribute('disabled')).toBe(true)
    expect(calls.filter(call => call.method !== 'GET' && call.path.startsWith(`/api/notes/${id}`))).toHaveLength(1)
  })

  it.each([409, 503])('keeps organization and draft unchanged after rejected command %s', async status => {
    const { calls } = mount(`/notes/${id}`, 'authenticated', (method, path) =>
      method === 'PUT' && path === `/api/notes/${id}/pin` ? problem(status, 'invalid_lifecycle_transition') : undefined)
    await screen.findByDisplayValue('Saved title', {}, { timeout: 5000 })
    openTools()
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: ' Exact draft ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Pin' }))
    await screen.findByRole('alert')
    expect(screen.getByText('Active · Not pinned')).toBeTruthy()
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe(' Exact draft ')
    expect(calls.filter(call => call.method === 'PUT')).toHaveLength(1)
  })

  it('moves clean notes between existing Active and Archived views after commands', async () => {
    let core = initial
    const { calls } = mount('/notes', 'authenticated', (method, path) => {
      if (method === 'GET' && path.startsWith('/api/notes?')) return json({ items: core.lifecycle === 'archived' ? [core] : [], nextCursor: null })
      if (method === 'GET' && path === '/api/notes') return json({ items: core.lifecycle === 'active' ? [core] : [], nextCursor: null })
      if (method === 'GET' && path === `/api/notes/${id}`) return json(core, 200, { ETag: '"current"' })
      if (method === 'POST') {
        core = { ...core, lifecycle: path.endsWith('/archive') ? 'archived' : 'active' }
        return json(core, 200, { ETag: path.endsWith('/archive') ? '"archived"' : '"active"' })
      }
      return undefined
    })
    await screen.findByText('Saved title')
    fireEvent.click(screen.getByRole('link', { name: /Saved title/ }))
    await screen.findByDisplayValue('Saved title', {}, { timeout: 5000 })
    openTools()
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
    await readyButton('Return from archive')
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByRole('link', { name: 'All notes' }))
    await screen.findByText('No notes yet')
    fireEvent.click(screen.getByRole('button', { name: 'Archived notes' }))
    await screen.findByText('Saved title')
    fireEvent.click(screen.getByRole('link', { name: /Saved title/ }))
    fireEvent.click(await readyButton('Return from archive'))
    await readyButton('Archive')
    fireEvent.click(screen.getByRole('link', { name: 'All notes' }))
    await screen.findByText('Saved title')
    fireEvent.click(screen.getByRole('button', { name: 'Archived notes' }))
    await screen.findByText('No archived notes')
    expect(calls.filter(call => call.method === 'POST')).toHaveLength(2)
  })

  it('applies tags independently, preserves the dirty editor and uses the returned ETag for Save', async () => {
    const tagged = { ...initial, tags: ['Films', 'Watch-later'] }
    const { calls, auth } = mount(`/notes/${id}`, 'authenticated', (method, path, body) => {
      if (method === 'PUT' && path === `/api/notes/${id}/tags`) return json(tagged, 200, { ETag: '"e2"' })
      if (method === 'PUT' && path === `/api/notes/${id}`) return json({ ...tagged, ...body as object }, 200, { ETag: '"e3"' })
      return undefined
    })
    await screen.findByDisplayValue('Saved title', {}, { timeout: 5000 })
    openTools()
    auth.queries.setQueryData(noteKeys.list(auth.session.viewerScope,
      { lifecycle: 'active', sort: 'updatedAtDesc' }), { pages: [{ items: [initial], nextCursor: null }], pageParams: [null] })
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: ' Exact title ' } })
    fireEvent.change(markdownField(), { target: { value: 'Exact\n**draft** ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Edit tags' }))
    fireEvent.change(screen.getByLabelText('Tags, one per line'), { target: { value: 'Films\nWatch-later' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply tags' }))
    await screen.findByText('Films')
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe(' Exact title ')
    expect((markdownField() as HTMLTextAreaElement).value).toBe('Exact\n**draft** ')
    expect(screen.getByText('Unsaved changes')).toBeTruthy()
    expect(screen.queryByText(/changed on the server/)).toBeNull()
    expect(calls.filter(call => call.method === 'PUT')).toEqual([
      { method: 'PUT', path: `/api/notes/${id}/tags`, body: { tags: ['Films', 'Watch-later'] }, ifMatch: '"e1"' },
    ])
    expect(auth.queries.getQueryData(noteKeys.core(auth.session.viewerScope, id)))
      .toEqual({ value: tagged, etag: '"e2"' })
    expect(auth.queries.getQueryState(noteKeys.list(auth.session.viewerScope,
      { lifecycle: 'active', sort: 'updatedAtDesc' }))?.isInvalidated).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Save note' }))
    await screen.findByText('Saved')
    expect(calls.find(call => call.method === 'PUT' && call.path === `/api/notes/${id}`)?.ifMatch).toBe('"e2"')
  })

  it.each([422, 503, 412])('preserves exact dirty draft after rejected tag command %s', async status => {
    const { calls } = mount(`/notes/${id}`, 'authenticated', (method, path) =>
      method === 'PUT' && path === `/api/notes/${id}/tags` ? problem(status, status === 412 ? 'stale_write' : 'invalid_input') : undefined)
    await screen.findByDisplayValue('Saved title', {}, { timeout: 5000 })
    openTools()
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: ' My title ' } })
    fireEvent.change(markdownField(), { target: { value: 'My\ndraft ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Edit tags' }))
    fireEvent.change(screen.getByLabelText('Tags, one per line'), { target: { value: 'Films' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply tags' }))
    if (status === 412) await screen.findByRole('heading', { name: 'Another version was saved' })
    else await screen.findByRole('alert')
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe(' My title ')
    expect((markdownField() as HTMLTextAreaElement).value).toBe('My\ndraft ')
    expect(screen.getByText('No tags')).toBeTruthy()
    expect(calls.filter(call => call.method === 'PUT')).toHaveLength(1)
  })

  it('never fetches private Notes for anonymous or pre-MFA visitors', async () => {
    for (const state of ['anonymous', 'mfaRequired'] as const) {
      const { calls } = mount('/notes', state)
      await screen.findByRole('heading', { name: state === 'anonymous' ? 'Welcome back' : 'Restart sign in' })
      expect(calls.some(call => call.path === '/api/notes')).toBe(false)
      cleanup()
    }
  })

  it('keeps new Note local until explicit Create and uses the chosen AI state', async () => {
    const { calls } = mount('/notes/new', 'authenticated', (method, path, body) =>
      method === 'POST' && path === '/api/notes'
        ? json({ ...initial, ...body as object }, 201,
          { ETag: '"e1"', Location: `/api/notes/${id}` }) : undefined)
    await screen.findByRole('heading', { name: 'New note' }, { timeout: 5000 })
    expect(screen.queryByRole('button', { name: 'Edit tags' })).toBeNull()
    expect(calls.filter(call => call.path === '/api/notes' && call.method === 'POST')).toHaveLength(0)
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Created' } })
    fireEvent.change(markdownField(), { target: { value: '**Content**' } })
    fireEvent.click(screen.getByLabelText('Use this note with AI'))
    expect(calls.filter(call => call.path === '/api/notes' && call.method === 'POST')).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: 'Create note' }))
    await waitFor(() => expect(window.location.pathname).toBe(`/notes/${id}`))
    expect(calls.find(call => call.path === '/api/notes' && call.method === 'POST')?.body)
      .toEqual({ title: 'Created', markdown: '**Content**', aiEnabled: true })
  })

  it('Ctrl+S saves explicitly and failure preserves the exact draft for retry', async () => {
    let saves = 0
    const { calls } = mount(`/notes/${id}`, 'authenticated', (method, path) => {
      if (method === 'PUT' && path === `/api/notes/${id}`) {
        saves++
        return saves === 1 ? problem(503, 'service_unavailable')
          : json({ ...initial, title: 'Local draft' }, 200, { ETag: '"e2"' })
      }
      return undefined
    })
    await screen.findByDisplayValue('Saved title', {}, { timeout: 5000 })
    openTools()
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Local draft' } })
    expect(screen.getByRole('status', { name: 'Save status' }).textContent).not.toBe('Saved')
    fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    await screen.findByRole('button', { name: 'Retry save' })
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Local draft')
    fireEvent.click(screen.getByRole('button', { name: 'Retry save' }))
    await waitFor(() => expect(screen.getByText('Saved')).toBeTruthy())
    expect(calls.filter(call => call.path === `/api/notes/${id}` && call.method === 'PUT')).toHaveLength(2)
  })

  it('guards in-app navigation and preserves draft on a stale-write conflict', async () => {
    mount(`/notes/${id}`, 'authenticated', (method, path) =>
      method === 'PUT' && path === `/api/notes/${id}` ? problem(412, 'stale_write')
        : undefined)
    await screen.findByDisplayValue('Saved title', {}, { timeout: 5000 })
    openTools()
    fireEvent.change(markdownField(), { target: { value: 'Unsaved local text' } })
    const unload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(unload)
    expect(unload.defaultPrevented).toBe(true)
    fireEvent.click(screen.getByRole('link', { name: 'All notes' }))
    await screen.findByRole('dialog', { name: 'Leave with unsaved changes?' })
    expect(window.location.pathname).toBe(`/notes/${id}`)
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    expect((markdownField() as HTMLTextAreaElement).value).toBe('Unsaved local text')
    fireEvent.click(screen.getByRole('button', { name: 'Save note' }))
    await screen.findByRole('heading', { name: 'Another version was saved' })
    expect((markdownField() as HTMLTextAreaElement).value).toBe('Unsaved local text')
  })

  it('keeps accumulated cursor pages in the one Query-owned Notes collection', async () => {
    const later = { ...initial, id: '01990a55-9e12-7ac4-8f5b-31aa4a91d402', title: 'Later note' }
    const { calls, auth } = mount('/notes', 'authenticated', (method, path) => {
      if (method !== 'GET') return undefined
      if (path === '/api/notes') return json({ items: [initial], nextCursor: 'next' })
      if (path === '/api/notes?cursor=next') return json({ items: [initial, later], nextCursor: null })
      return undefined
    })
    await screen.findByText('Saved title')
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await screen.findByText('Later note')
    expect(screen.getAllByText('Saved title')).toHaveLength(1)
    expect(calls.filter(call => call.path.startsWith('/api/notes') && call.method === 'GET'))
      .toHaveLength(2)
    const collection = auth.queries.getQueryData<{ pages: unknown[] }>(noteKeys.list(
      auth.session.viewerScope, { lifecycle: 'active', sort: 'updatedAtDesc' }))
    expect(collection?.pages).toHaveLength(2)
  })

  it('invalidates the Notes collection after Save and refetches its changed core', async () => {
    let listReads = 0
    const updated = { ...initial, title: 'Updated title' }
    const { auth } = mount('/notes', 'authenticated', (method, path) => {
      if (method === 'GET' && path === '/api/notes') {
        listReads++
        return json({ items: [listReads === 1 ? initial : updated], nextCursor: null })
      }
      if (method === 'PUT' && path === `/api/notes/${id}`) {
        return json(updated, 200, { ETag: '"e2"' })
      }
      return undefined
    })
    await screen.findByText('Saved title')
    fireEvent.click(screen.getByRole('link', { name: /Saved title/ }))
    await screen.findByDisplayValue('Saved title', {}, { timeout: 5000 })
    openTools()
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Updated title' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save note' }))
    await screen.findByText('Saved')
    await waitFor(() => expect(auth.queries.getQueryState(noteKeys.list(
      auth.session.viewerScope, { lifecycle: 'active', sort: 'updatedAtDesc' }))?.isInvalidated)
      .toBe(true))
    fireEvent.click(screen.getByRole('link', { name: 'All notes' }))
    await screen.findByText('Updated title')
    expect(listReads).toBe(2)
  })

  it('retries failed current-version GET after 412 without losing the draft or stale base', async () => {
    let reads = 0
    const { calls } = mount(`/notes/${id}`, 'authenticated', (method, path) => {
      if (method === 'GET' && path === `/api/notes/${id}`) {
        reads++
        if (reads === 2) return problem(503, 'service_unavailable')
        return reads === 1 ? json(initial, 200, { ETag: '"e1"' })
          : json({ ...initial, title: 'Server title' }, 200, { ETag: '"e2"' })
      }
      if (method === 'PUT' && path === `/api/notes/${id}`) return problem(412, 'stale_write')
      return undefined
    })
    await screen.findByDisplayValue('Saved title', {}, { timeout: 5000 })
    openTools()
    fireEvent.change(markdownField(), { target: { value: 'Exact local draft' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save note' }))
    await screen.findByText('The current saved version could not be loaded. Your draft is unchanged.')
    expect((markdownField() as HTMLTextAreaElement).value).toBe('Exact local draft')
    expect(screen.getByRole('button', { name: 'Save note' }).hasAttribute('disabled')).toBe(true)
    expect(screen.queryByRole('button', { name: /use current version as save base/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading saved version' }))
    await screen.findByText('Server title')
    expect((markdownField() as HTMLTextAreaElement).value).toBe('Exact local draft')
    expect(calls.filter(call => call.method === 'PUT' && call.path === `/api/notes/${id}`)).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Keep my draft and use current version as save base' }))
    expect(screen.getByRole('button', { name: 'Save note' }).hasAttribute('disabled')).toBe(false)
  })
  it('stages a dropped photo locally, creates a media-only Note explicitly, then uploads one file', async () => {
    const OriginalURL = URL, revoke = vi.fn()
    vi.stubGlobal('URL', Object.assign(class extends OriginalURL {}, { createObjectURL: () => 'blob:synthetic-preview', revokeObjectURL: revoke }))
    const uploads: AttachmentXhrDouble[] = []
    vi.stubGlobal('XMLHttpRequest', class extends AttachmentXhrDouble { constructor() { super(xhr => { uploads.push(xhr); void xhr.respond(json(syntheticAttachment, 201, { ETag: '"a1"', Location: `/api/notes/${id}/attachments/${syntheticAttachment.id}` })) }) } })
    let server = { ...initial, title: 'synthetic', markdown: '' }
    const { calls } = mount('/notes/new', 'authenticated', (method, path, body) => method === 'POST' && path === '/api/notes' ? json({ ...server, ...body as object }, 201, { ETag: '"e1"', Location: `/api/notes/${id}` }) : method === 'GET' && path === `/api/notes/${id}` ? json(server, 200, { ETag: '"e1"' }) : undefined)
    await screen.findByRole('dialog', { name: 'New note' })
    await waitFor(() => expect((screen.getByRole('checkbox', { name: 'Use this note with AI' }) as HTMLInputElement).disabled).toBe(false))
    fireEvent.drop(screen.getByRole('region', { name: 'New note file drop area' }), { dataTransfer: { types: ['Files'], files: [new File(['synthetic'], 'synthetic.png', { type: 'image/png' })] } })
    expect(screen.getByRole('list', { name: 'Files ready to upload' })).toBeTruthy()
    expect(uploads).toHaveLength(0); expect(calls.filter(c => c.method === 'POST' && c.path === '/api/notes')).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: /^Create note$/ }))
    await waitFor(() => expect(window.location.pathname).toBe(`/notes/${id}`))
    expect(calls.find(c => c.method === 'POST' && c.path === '/api/notes')?.body).toEqual({ title: 'synthetic', markdown: '', aiEnabled: false })
    expect(uploads).toHaveLength(1); expect(uploads[0].path).toBe(`/api/notes/${id}/attachments`)
    // This transport fixture contains text, not a decodable image. Never preview
    // unvalidated bytes as an image; valid thumbnail cleanup is tested separately.
    expect(revoke).not.toHaveBeenCalled()
  })
  it('shows attached media counts on library cards without requesting each Note or its bytes', async () => {
    const { calls } = mount('/notes', 'authenticated', (method, path) => method === 'GET' && path === '/api/notes' ? json({ items: [{ ...initial, attachmentSummary: { images: 2, video: 1, audio: 0, documents: 1 } }], nextCursor: null }) : undefined)
    expect((await screen.findByLabelText('Attached media')).textContent).toContain('2 photos')
    expect(screen.getByLabelText('Attached media').textContent).toContain('1 video')
    expect(calls.some(c => c.path.includes('/attachments') || c.path.endsWith('/content'))).toBe(false)
  })

  it('keeps the created Note identity after an upload failure and never repeats creation on upload retry', async () => {
    const OriginalURL = URL
    vi.stubGlobal('URL', Object.assign(class extends OriginalURL {}, { createObjectURL: () => 'blob:synthetic-retry', revokeObjectURL: vi.fn() }))
    const uploads: AttachmentXhrDouble[] = []
    vi.stubGlobal('XMLHttpRequest', class extends AttachmentXhrDouble { constructor() { super(xhr => { uploads.push(xhr); void xhr.respond(uploads.length === 1 ? problem(503, 'service_unavailable') : json(syntheticAttachment, 201, { ETag: '"a1"', Location: `/api/notes/${id}/attachments/${syntheticAttachment.id}` })) }) } })
    const { calls } = mount('/notes/new', 'authenticated', (method, path, body) => method === 'POST' && path === '/api/notes' ? json({ ...initial, ...body as object }, 201, { ETag: '"e1"', Location: `/api/notes/${id}` }) : undefined)
    await screen.findByRole('dialog', { name: 'New note' })
    await waitFor(() => expect((screen.getByRole('checkbox', { name: 'Use this note with AI' }) as HTMLInputElement).disabled).toBe(false))
    fireEvent.change(screen.getByLabelText('Choose files for new note'), { target: { files: [new File(['synthetic'], 'synthetic.png', { type: 'image/png' })] } })
    fireEvent.click(screen.getByRole('button', { name: /^Create note$/ }))
    await screen.findByText(/Note created. Files are temporarily unavailable/)
    expect(calls.filter(c => c.method === 'POST' && c.path === '/api/notes')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Retry remaining uploads' }))
    await waitFor(() => expect(window.location.pathname).toBe(`/notes/${id}`))
    expect(uploads).toHaveLength(2); expect(calls.filter(c => c.method === 'POST' && c.path === '/api/notes')).toHaveLength(1)
  })

  it.each([
    [413, 'That file is too large.'],
    [415, 'That file type isn’t supported.'],
    [422, 'This file could not pass media validation.'],
    [429, 'Too many uploads right now.'],
  ])('shows the upload failure reason after creating the Note (%s)', async (status, message) => {
    const uploads: AttachmentXhrDouble[] = []
    vi.stubGlobal('XMLHttpRequest', class extends AttachmentXhrDouble {
      constructor() { super(xhr => { uploads.push(xhr); void xhr.respond(problem(Number(status), 'synthetic_failure')) }) }
    })
    const { calls } = mount('/notes/new', 'authenticated', (method, path, body) => method === 'POST' && path === '/api/notes'
      ? json({ ...initial, ...body as object }, 201, { ETag: '"e1"', Location: `/api/notes/${id}` }) : undefined)
    await screen.findByRole('dialog', { name: 'New note' })
    await waitFor(() => expect((screen.getByRole('checkbox', { name: 'Use this note with AI' }) as HTMLInputElement).disabled).toBe(false))
    fireEvent.change(screen.getByLabelText('Choose files for new note'), { target: { files: [new File(['synthetic'], 'synthetic.mp4', { type: 'video/mp4' })] } })
    fireEvent.click(screen.getByRole('button', { name: /^Create note$/ }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain(`Note created. ${message}`))
    expect(screen.getByRole('alert').textContent).toContain('Check its files before retrying')
    expect(screen.getByRole('button', { name: 'Open note' })).toBeTruthy()
    expect(calls.filter(c => c.method === 'POST' && c.path === '/api/notes')).toHaveLength(1)
    expect(uploads).toHaveLength(1)
  })

  it('retries only the remaining file after an uncertain upload, preserving the saved Note', async () => {
    const uploads: AttachmentXhrDouble[] = []
    vi.stubGlobal('XMLHttpRequest', class extends AttachmentXhrDouble {
      constructor() { super(xhr => {
        uploads.push(xhr)
        if (uploads.length === 2) xhr.onerror?.(new ProgressEvent('error'))
        else void xhr.respond(json(syntheticAttachment, 201, { ETag: '"a1"', Location: `/api/notes/${id}/attachments/${syntheticAttachment.id}` }))
      }) }
    })
    const { calls } = mount('/notes/new', 'authenticated', (method, path, body) => method === 'POST' && path === '/api/notes'
      ? json({ ...initial, ...body as object }, 201, { ETag: '"e1"', Location: `/api/notes/${id}` }) : undefined)
    await screen.findByRole('dialog', { name: 'New note' })
    await waitFor(() => expect((screen.getByRole('checkbox', { name: 'Use this note with AI' }) as HTMLInputElement).disabled).toBe(false))
    const first = new File(['synthetic'], 'first.mp4', { type: 'video/mp4' }), second = new File(['synthetic'], 'second.mp4', { type: 'video/mp4' })
    fireEvent.change(screen.getByLabelText('Choose files for new note'), { target: { files: [first, second] } })
    fireEvent.click(screen.getByRole('button', { name: /^Create note$/ }))
    await screen.findByText(/Note created. Could not complete this file request/)
    expect(screen.getByRole('alert').textContent).toContain('Check its files before retrying')
    fireEvent.click(screen.getByRole('button', { name: 'Retry remaining uploads' }))
    await waitFor(() => expect(window.location.pathname).toBe(`/notes/${id}`))
    expect(uploads.map(xhr => (xhr.body?.get('file') as File).name)).toEqual(['first.mp4', 'second.mp4', 'second.mp4'])
    expect(calls.filter(c => c.method === 'POST' && c.path === '/api/notes')).toHaveLength(1)
  })

  it.each(['leave', 'complete'])('shows transfer and validation progress without trapping the user (%s)', async action => {
    const uploads: AttachmentXhrDouble[] = []
    vi.stubGlobal('XMLHttpRequest', class extends AttachmentXhrDouble { constructor() { super(xhr => { uploads.push(xhr) }) } })
    const { calls } = mount('/notes/new', 'authenticated', (method, path, body) => method === 'POST' && path === '/api/notes'
      ? json({ ...initial, ...body as object }, 201, { ETag: '"e1"', Location: `/api/notes/${id}` }) : undefined)
    await screen.findByRole('dialog', { name: 'New note' })
    await waitFor(() => expect((screen.getByRole('checkbox', { name: 'Use this note with AI' }) as HTMLInputElement).disabled).toBe(false))
    fireEvent.change(screen.getByLabelText('Choose files for new note'), { target: { files: [new File(['synthetic'], 'synthetic.mp4', { type: 'video/mp4' })] } })
    fireEvent.click(screen.getByRole('button', { name: /^Create note$/ }))
    await waitFor(() => expect(uploads).toHaveLength(1))
    expect(screen.getByRole('button', { name: 'Open note' }).hasAttribute('disabled')).toBe(false)
    act(() => uploads[0].progress(42, 100))
    expect(screen.getByRole('progressbar', { name: 'File upload' }).getAttribute('value')).toBe('42')
    act(() => uploads[0].uploaded())
    expect(screen.getByRole('progressbar', { name: 'Checking file' }).hasAttribute('value')).toBe(false)
    expect(window.location.pathname).toBe('/notes/new')
    if (action === 'leave') {
      fireEvent.click(screen.getByRole('button', { name: 'Open note' }))
      await screen.findByRole('dialog', { name: 'Stop waiting?' })
      fireEvent.click(screen.getByRole('button', { name: 'Keep waiting' }))
      expect(uploads[0].abort).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'Open note' }))
      fireEvent.click(await screen.findByRole('button', { name: 'Open saved note' }))
      await waitFor(() => expect(window.location.pathname).toBe(`/notes/${id}`))
      expect(uploads[0].abort).toHaveBeenCalledTimes(1)
    } else {
      await act(() => uploads[0].respond(json(syntheticAttachment, 201, { ETag: '"a1"', Location: `/api/notes/${id}/attachments/${syntheticAttachment.id}` })))
      await waitFor(() => expect(window.location.pathname).toBe(`/notes/${id}`))
      expect(uploads[0].abort).not.toHaveBeenCalled()
    }
    expect(calls.filter(c => c.method === 'POST' && c.path === '/api/notes')).toHaveLength(1)
    expect(uploads).toHaveLength(1)
  })

  it('allows leaving an unconfirmed save without claiming cancellation or issuing a second create', async () => {
    mount('/notes/new')
    await screen.findByRole('dialog', { name: 'New note' })
    await waitFor(() => expect((screen.getByRole('checkbox', { name: 'Use this note with AI' }) as HTMLInputElement).disabled).toBe(false))
    let finish!: (response: Awaited<ReturnType<typeof notesApi.create>>) => void, creates = 0
    vi.spyOn(notesApi, 'create').mockImplementation(() => { creates++; return new Promise(resolve => { finish = resolve }) })
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Synthetic pending save' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create note' }))
    await screen.findByRole('button', { name: 'Saving…' })
    fireEvent.click(screen.getByRole('button', { name: 'Leave' }))
    await screen.findByText(/Saving may still finish on the server/)
    fireEvent.click(screen.getByRole('button', { name: 'Keep waiting' }))
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Synthetic pending save')
    fireEvent.click(screen.getByRole('button', { name: 'Leave' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Leave and check Notes' }))
    await waitFor(() => expect(window.location.pathname).toBe('/notes'))
    await act(async () => { finish({ value: initial, etag: '"e1"' }) })
    expect(creates).toBe(1)
    expect(window.location.pathname).toBe('/notes')
  })

  it('opens the saved Note without waiting for a Notes-list refresh', async () => {
    const { auth, calls } = mount('/notes/new', 'authenticated', (method, path) => method === 'POST' && path === '/api/notes'
      ? json(initial, 201, { ETag: '"e1"', Location: `/api/notes/${id}` }) : undefined)
    await screen.findByRole('dialog', { name: 'New note' })
    await waitFor(() => expect((screen.getByRole('checkbox', { name: 'Use this note with AI' }) as HTMLInputElement).disabled).toBe(false))
    let finish!: () => void
    const refresh = vi.spyOn(auth.queries, 'invalidateQueries').mockImplementation(() => new Promise<void>(resolve => { finish = resolve }))
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Saved title' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create note' }))
    await waitFor(() => expect(window.location.pathname).toBe(`/notes/${id}`))
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(calls.filter(c => c.method === 'POST' && c.path === '/api/notes')).toHaveLength(1)
    finish()
  })

})
