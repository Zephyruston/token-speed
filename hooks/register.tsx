import type { Register } from 'claude-code'

// The engine loads only files inside the plugin, so these two are synced
// copies of the kernel in src/metrics.ts and src/format.ts.
import { formatMetricLine } from './format'
import {
  SessionMeter,
  StepMeter,
  TokenEstimator,
  type StepMetrics,
} from './metrics'

/** How often the line is redrawn while a step streams, ms. */
const UPDATE_INTERVAL_MS = 350

const estimator = new TokenEstimator()
let session = new SessionMeter()
let statusText = formatMetricLine({ ttftMs: null, avgTps: null, nowTps: null })

function outputTokensOf(usage: { output_tokens?: number } | null | undefined): number | null {
  const tokens = usage?.output_tokens
  return typeof tokens === 'number' && Number.isFinite(tokens) ? tokens : null
}

function lineFor(ttftMs: number | null, nowTps: number | null): string {
  return formatMetricLine({ ttftMs, avgTps: session.avgTps, nowTps })
}

export const register: Register = on => {
  on('turn.step', async function* ($, e, next) {
    // Subagents stream their own steps; the line follows the main conversation.
    // A step that no hook may shape (a delegated observation) is passed through.
    if (e.agentId !== undefined) {
      yield* next(e)
      return
    }

    const sentAt = performance.now()
    const step = new StepMeter(sentAt, estimator)
    let publishedAt = Number.NEGATIVE_INFINITY
    let settled: StepMetrics | null = null
    let ticker: { cancel: () => void } | null = null

    const stopTicker = (): void => {
      ticker?.cancel()
      ticker = null
    }

    // While the step streams, `首` counts up until the first token lands; on a
    // settled step it is the recorded TTFT, null when none ever arrived.
    const liveTtft = (at: number): number => {
      const first = step.firstTokenAt
      return Math.max(0, first === null ? at - sentAt : first - sentAt)
    }

    const publish = (ttftMs: number | null, at: number, nowTps: number | null): void => {
      publishedAt = at
      const nextLine = lineFor(ttftMs, nowTps)
      if (nextLine === statusText) return
      statusText = nextLine
      // Redraw the StatusLine site this plugin draws. `$.ui.status` would
      // prefix the plugin name (and mark it) on the engine's pinned line.
      $.ui.invalidate('ui.render')
    }

    const publishLive = (at: number): void => {
      publish(liveTtft(at), at, step.now(at))
    }

    const settle = (tokens: number | null, at: number): void => {
      if (settled !== null) return
      settled = step.finish(tokens, at)
      session.add(settled)
      stopTicker()
      publish(settled.ttftMs, at, settled.tps)
    }

    // The ticker keeps `首` counting before the first token and lets `now`
    // decay to zero between chunks; it stops at the stop frame or on abort.
    ticker = $.clock.every(UPDATE_INTERVAL_MS, () => {
      if (settled !== null) return
      publishLive(performance.now())
    })

    try {
      const stream = next(e)
      for (;;) {
        const item = await stream.next()
        if (item.done) {
          // A stop frame is the normal end; this covers a chain that dropped it.
          if (settled === null) {
            settle(outputTokensOf(item.value?.usage), performance.now())
          }
          return item.value
        }

        const chunk = item.value
        const at = performance.now()
        switch (chunk.kind) {
          case 'text':
            step.onChunk('text', chunk.text, at)
            break
          case 'thinking':
            step.onChunk('thinking', chunk.text, at)
            break
          case 'tool':
            // The tool name is the first content, as in dsh: the arguments
            // that follow may be empty.
            step.onChunk('input', '', at, chunk.name)
            break
          case 'input':
            step.onChunk('input', chunk.json, at)
            break
          case 'stop':
            settle(outputTokensOf(chunk.usage), at)
            break
          default:
            break
        }

        if (settled === null && at - publishedAt >= UPDATE_INTERVAL_MS) {
          publishLive(at)
        }
        yield chunk
      }
    } finally {
      stopTicker()
      // Interrupted or failed before a stop frame: keep what did arrive and
      // drop the live reading rather than showing a speed that stopped.
      if (settled === null) {
        const at = performance.now()
        publish(liveTtft(at), at, null)
      }
    }
  })

  on('session.start', ($, e, next) => {
    statusText = lineFor(null, null)
    $.ui.invalidate('ui.render')
    return next(e)
  })

  on('session.end', ($, e, next) => {
    // A clear, a resume, a restart or an unload all end this conversation's
    // readings; the next session starts a fresh average.
    session = new SessionMeter()
    statusText = lineFor(null, null)
    $.ui.invalidate('ui.render')
    return next(e)
  })

  // The dim hint line under the prompt takes a `tail` without touching the
// `StatusLine` site: that site cuts any plugin answer to five rows, which
// would take the person's own status line script down with it.
  on('ui.render', { component: 'PromptHint' }, ($, e, next) => {
    const existing = e.props.tail
    const tail = existing === undefined || existing === ''
      ? ` · ${statusText}`
      : `${existing} · ${statusText}`
    return next({ ...e, props: { ...e.props, tail } })
  })
}