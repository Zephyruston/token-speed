import type { On, RenderElement } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

const USAGE = {
  input_tokens: 10,
  output_tokens: 20,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
  model: 'test-model',
}

const RESULT = {
  turnId: 'turn-1',
  index: 0,
  answer: 'hello world',
  toolUses: [],
  stopReason: 'end_turn' as const,
  usage: USAGE,
}

const HINT_PROPS = {
  hint: 'auto mode on (shift+tab to cycle)',
  isDraft: false,
  isWorking: false,
} as const

/**
 * Stand below the plugin at the PromptHint site and record the `props.tail`
 * it rewrites. A test's hooks are registered before the first `$` call, so
 * this runs at the start of each test.
 */
function observePromptHint(on: On): () => string | undefined {
  let seen: string | undefined
  on('ui.render', { component: 'PromptHint' }, (_, e) => {
    seen = e.props.tail
    const tree: RenderElement = { type: 'Text', children: [e.props.tail ?? ''] }
    return tree
  })
  return () => seen
}

/** Draw the plugin's PromptHint on the terminal and read its tail. */
async function readTail($: Engine, seen: () => string | undefined): Promise<string | undefined> {
  const ui = await $.ui.mount({
    plugin: 'token-speed',
    surface: 'terminal',
    component: 'PromptHint',
    props: HINT_PROPS,
  })
  expect(await ui.find({ type: 'Text', text: /首/ })).toBeDefined()
  await ui.unmount()
  return seen()
}

async function drain(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const _chunk of stream) {
    // The plugin reads the same chunks.
  }
}

test('a streamed step draws a settled tail from the provider tokens', async ($, on) => {
  mock.clock(on)
  const seen = observePromptHint(on)
  on('turn.step', async function* () {
    yield { kind: 'text', index: 0, text: 'hello' }
    yield { kind: 'text', index: 0, text: ' world' }
    yield { kind: 'stop', stopReason: 'end_turn', usage: USAGE }
    return RESULT
  })

  await drain($.turn.step({ turnId: 'turn-1', index: 0, model: 'test-model', messageCount: 1 }))

  expect(await readTail($, seen)).toMatch(/^ · 首 \d+(ms|s?\.?\d*s?) · avg \d+(\.\d)? · now \d+(\.\d)?$/)
})

test('a step with no content draws dashes', async ($, on) => {
  mock.clock(on)
  const seen = observePromptHint(on)
  on('turn.step', async function* () {
    yield { kind: 'stop', stopReason: null, usage: null }
    return { ...RESULT, turnId: 'turn-2', answer: '', usage: null, stopReason: null }
  })

  await drain($.turn.step({ turnId: 'turn-2', index: 0, model: 'test-model', messageCount: 1 }))

  expect(await readTail($, seen)).toBe(' · 首 — · avg — · now —')
})

test('an existing tail stays before the metrics', async ($, on) => {
  const seen = observePromptHint(on)
  const ui = await $.ui.mount({
    plugin: 'token-speed',
    surface: 'terminal',
    component: 'PromptHint',
    props: { ...HINT_PROPS, tail: 'other' },
  })
  expect(seen()).toMatch(/^other · 首 .+ · avg .+ · now .+$/)
  await ui.unmount()
})

test('a tool name alone starts the clock', async ($, on) => {
  mock.clock(on)
  const seen = observePromptHint(on)
  on('turn.step', async function* () {
    yield { kind: 'tool', index: 0, id: 'tool-1', name: 'Bash' }
    yield { kind: 'input', index: 0, json: '{"command":"ls"}' }
    yield { kind: 'stop', stopReason: 'tool_use', usage: USAGE }
    return {
      ...RESULT,
      turnId: 'turn-3',
      answer: '',
      toolUses: [{ name: 'Bash', input: { command: 'ls' } }],
      stopReason: 'tool_use',
    }
  })

  await drain($.turn.step({ turnId: 'turn-3', index: 0, model: 'test-model', messageCount: 1 }))

  expect(await readTail($, seen)).toMatch(/^ · 首 \d+(ms|s?\.?\d*s?) · avg \d+(\.\d)? · now \d+(\.\d)?$/)
})