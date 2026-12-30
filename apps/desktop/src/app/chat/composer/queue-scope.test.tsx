import { AssistantRuntimeProvider, type ThreadMessageLike, useExternalStoreRuntime } from '@assistant-ui/react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'

import { $widthClass } from '@/app/redesign/breakpoints'
import type { ClientSessionState } from '@/app/types'
import type { HermesConnection } from '@/global'
import { I18nProvider } from '@/i18n/context'
import { en } from '@/i18n/en'
import { mainComposerScope } from '@/store/composer'
import { $queuedPromptsBySession, enqueueQueuedPrompt } from '@/store/composer-queue'
import { $connection } from '@/store/session'
import { $sessionStates } from '@/store/session-states'
import { $shellChoice } from '@/store/shell-variant'

import { composerPlainText, RICH_INPUT_SLOT } from './rich-editor'
import type { ChatBarProps, ChatBarState } from './types'

import { ChatBar } from './index'

afterEach(() => {
  cleanup()
  $queuedPromptsBySession.set({})
  $sessionStates.set({})
  $shellChoice.set(null)
  $widthClass.set('wide')
  mainComposerScope.clear()
  localStorage.clear()
})

const chatBarState: ChatBarState = {
  model: { canSwitch: false, model: '', provider: '' },
  tools: { enabled: false, label: '' },
  voice: { enabled: false, active: false }
}

function Harness({
  onSubmit = async () => true,
  queueSessionKey
}: {
  onSubmit?: ChatBarProps['onSubmit']
  queueSessionKey: null | string
}) {
  const runtime = useExternalStoreRuntime({
    convertMessage: (message: ThreadMessageLike) => message,
    isRunning: true,
    messages: [] as ThreadMessageLike[],
    onNew: async () => {}
  })

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <MemoryRouter>
        <I18nProvider configClient={null} initialLocale="en">
          <ChatBar
            busy
            disabled={false}
            freshDraftKey="__new__:fresh"
            gateway={null}
            onCancel={vi.fn()}
            onSubmit={onSubmit}
            queueSessionKey={queueSessionKey}
            // The runtime of the chat just left is still active for a frame after the switch.
            sessionId="session-a"
            state={chatBarState}
          />
        </I18nProvider>
      </MemoryRouter>
    </AssistantRuntimeProvider>
  )
}

it('a new chat does not show the queue of the session just left (#139190)', async () => {
  $sessionStates.set({ 'session-a': { storedSessionId: 'session-a' } as ClientSessionState })
  enqueueQueuedPrompt('session-a', { attachments: [], text: 'for A' })

  const view = render(<Harness queueSessionKey="session-a" />)
  expect(await screen.findByText(en.composer.queued(1))).toBeTruthy()

  view.rerender(<Harness queueSessionKey={null} />)
  expect(screen.queryByText(en.composer.queued(1))).toBeNull()
})

it('previews the first visible user prompt behind an automatic wake in the compact composer', async () => {
  $shellChoice.set(true)
  $widthClass.set('compact')
  const wake = { attachments: [], automatic: true, id: 'wake', queuedAt: 1, text: '[kanban] Card blocked' }
  const mine = { attachments: [], id: 'mine', queuedAt: 2, text: 'Check the draft' }
  const later = { ...mine, id: 'later', queuedAt: 3, text: 'Write a summary' }
  $queuedPromptsBySession.set({ 'session-a': [wake, mine, later] })

  const { container } = render(<Harness queueSessionKey="session-a" />)
  const preview = () => container.querySelector('[data-slot="portal-composer-queued"]')

  expect(preview()?.textContent).toContain(mine.text)
  expect(preview()?.textContent).not.toContain(wake.text)
  expect($queuedPromptsBySession.get()['session-a']?.map(entry => entry.id)).toEqual(['wake', 'mine', 'later'])

  await act(() => $queuedPromptsBySession.set({ 'session-a': [wake] }))
  expect(preview()).toBeNull()

  await act(() => $queuedPromptsBySession.set({ 'session-a': [wake, { ...mine, displayKind: 'hidden' }] }))
  expect(preview()).toBeNull()

  const held = { ...mine, detachedHold: { deadline: 1001, duration: 1000, firstDetectedAt: 1 } }
  await act(() => $queuedPromptsBySession.set({ 'session-a': [wake, held, later] }))
  expect(preview()?.textContent).toContain(later.text)
})

it.each([
  ['new input', ['second message'], undefined, true, 'second message'],
  ['active composition', [], 'active', true, 'first message'],
  ['composition commits the same text', [], 'committed', true, 'first message'],
  ['cancelled composition', [], 'cancelled', true, ''],
  ['retyped identical draft', ['', 'first message'], undefined, true, 'first message'],
  ['unchanged draft', [], undefined, true, ''],
  ['rejected queue', [], undefined, false, 'first message']
] as const)('settles a server queue receipt with %s', async (_case, edits, composition, accepted, expected) => {
  const previousConnection = $connection.get()
  $connection.set({ mode: 'local', wsUrl: 'ws://localhost/api/ws?native_dial=unminted' } as HermesConnection)

  try {
    const ack = Promise.withResolvers<boolean>()
    const onSubmit = vi.fn<ChatBarProps['onSubmit']>(() => ack.promise)
    const { container } = render(<Harness onSubmit={onSubmit} queueSessionKey="session-a" />)
    const editor = container.querySelector<HTMLElement>(`[data-slot="${RICH_INPUT_SLOT}"]`)!
    // Hold the input flush: the gateway may answer between a DOM edit and its next frame.
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 1)
    await act(async () => {
      editor.textContent = 'first message'
      fireEvent.input(editor)
      fireEvent.keyDown(editor, { ctrlKey: true, key: 'Enter' })
    })
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith('first message', expect.objectContaining({ fromQueue: true }))

    if (composition) {
      fireEvent.compositionStart(editor)
      if (composition !== 'active') {
        fireEvent.compositionEnd(editor, { data: composition === 'committed' ? 'first message' : '' })
      }
    }

    for (const text of edits) {
      editor.textContent = text
      fireEvent.input(editor)
    }

    await act(async () => {
      ack.resolve(accepted)
    })

    expect(composerPlainText(editor)).toBe(expected)
    expect(onSubmit).toHaveBeenCalledTimes(1)
  } finally {
    cleanup()
    vi.restoreAllMocks()
    $connection.set(previousConnection)
  }
})
