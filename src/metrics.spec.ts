import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  RateWindow,
  SessionMeter,
  StepMeter,
  TokenEstimator,
  countChars,
  isContentChunk,
  type StepMetrics,
} from './metrics.ts'
import { formatMetricLine, formatTps, formatTtft } from './format.ts'

test('isContentChunk matches the dsh predicate', () => {
  assert.equal(isContentChunk('text', 'hello'), true)
  assert.equal(isContentChunk('thinking', 'hmm'), true)
  assert.equal(isContentChunk('input', '{"path":"a"}'), true)
  assert.equal(isContentChunk('input', '', 'bash'), true) // a name alone counts
  assert.equal(isContentChunk('text', ''), false)
  assert.equal(isContentChunk('input', ''), false)
  assert.equal(isContentChunk('engine', 'anything'), false)
  assert.equal(isContentChunk('stop', 'anything'), false)
  assert.equal(isContentChunk('text', undefined), false)
})

test('countChars splits CJK from Latin', () => {
  assert.deepEqual(countChars('你好abcd'), { cjk: 2, latin: 4, total: 6 })
})

test('ttft ends at the first content chunk, not an engine or stop frame', () => {
  const estimator = new TokenEstimator()
  const meter = new StepMeter(1_000, estimator)
  meter.onChunk('engine', 'noise', 1_100)
  meter.onChunk('text', '', 1_200)
  meter.onChunk('text', 'hello', 3_000)

  const result = meter.finish(200, 13_000)
  assert.equal(result.ttftMs, 2_000)
  assert.equal(result.decodeMs, 10_000)
  assert.equal(result.outputTokens, 200)
  assert.equal(result.tps, 20)
})

test('conformance: dsh step fixture (start 1000, first 1100, stop 1500, out 40)', () => {
  const meter = new StepMeter(1_000, new TokenEstimator())
  meter.onChunk('text', 'x', 1_100)
  const result = meter.finish(40, 1_500)
  assert.equal(result.ttftMs, 100)
  assert.equal(result.decodeMs, 400)
  assert.equal(result.outputTokens, 40)
  assert.ok(Math.abs((result.tps ?? 0) - 100) < 1e-9)
})

test('step with no content records no ttft or speed', () => {
  const meter = new StepMeter(0, new TokenEstimator())
  const result = meter.finish(100, 5_000)
  assert.deepEqual(result, {
    ttftMs: null,
    decodeMs: null,
    outputTokens: 100,
    tps: null,
  })
})

test('a name-bearing input chunk starts the clock without arguments', () => {
  const meter = new StepMeter(0, new TokenEstimator())
  meter.onChunk('input', '', 500, 'bash')
  const result = meter.finish(10, 1_500)
  assert.equal(result.ttftMs, 500)
  assert.equal(result.decodeMs, 1_000)
  assert.equal(result.tps, 10)
})

test('missing usage keeps ttft but contributes no decode window', () => {
  const meter = new StepMeter(0, new TokenEstimator())
  meter.onChunk('text', 'x', 1_000)
  const result = meter.finish(null, 2_000)
  assert.equal(result.ttftMs, 1_000)
  assert.equal(result.decodeMs, 1_000)
  assert.equal(result.outputTokens, null)
  assert.equal(result.tps, null)
})

test('zero output and zero decode record no speed', () => {
  const noOutput = new StepMeter(0, new TokenEstimator())
  noOutput.onChunk('text', 'x', 1_000)
  assert.equal(noOutput.finish(0, 2_000).tps, null)

  const noDecode = new StepMeter(0, new TokenEstimator())
  noDecode.onChunk('text', 'x', 1_000)
  const result = noDecode.finish(5, 1_000)
  assert.equal(result.ttftMs, 1_000)
  assert.equal(result.decodeMs, 0)
  assert.equal(result.tps, null)
})

test('avg is time-weighted, not the mean of per-step speeds', () => {
  const estimator = new TokenEstimator()
  const session = new SessionMeter()

  const slow = new StepMeter(0, estimator)
  slow.onChunk('text', 'x', 1_000)
  session.add(slow.finish(100, 11_000)) // 100 tok / 10 s = 10 tps

  const fast = new StepMeter(0, estimator)
  fast.onChunk('text', 'x', 1_000)
  session.add(fast.finish(400, 3_000)) // 400 tok / 2 s = 200 tps

  // (100 + 400) / (10 + 2) = 41.666…, not (10 + 200) / 2.
  assert.ok(Math.abs((session.avgTps ?? 0) - 500 / 12) < 1e-9)
  assert.equal(session.steps, 2)
  assert.equal(session.timedSteps, 2)
  assert.equal(session.avgTtftMs, 1_000)
})

test('session ignores steps without speed samples', () => {
  const session = new SessionMeter()
  session.add({ ttftMs: 500, decodeMs: null, outputTokens: null, tps: null })
  session.add({ ttftMs: null, decodeMs: null, outputTokens: 0, tps: null })
  assert.equal(session.avgTps, null)
  assert.equal(session.avgTtftMs, 500)
  assert.equal(session.steps, 2)
  assert.equal(session.timedSteps, 0)
})

test('an explicit zero output contributes decode time, matching dsh', () => {
  const session = new SessionMeter()
  session.add({ ttftMs: 1_000, decodeMs: 4_000, outputTokens: 0, tps: null })
  assert.equal(session.avgTps, 0)
  assert.equal(session.timedSteps, 1)
})

test('conformance: usage-less step adds ttft but not decode (dsh fixture)', () => {
  const session = new SessionMeter()
  // dsh: sampled 40 tok over 3 s; ttft-only 2 s with no usage.
  session.add({ ttftMs: 800, decodeMs: 3_000, outputTokens: 40, tps: null })
  session.add({ ttftMs: 400, decodeMs: 2_000, outputTokens: null, tps: null })
  assert.equal(session.avgTtftMs, 600) // (800 + 400) / 2
  assert.ok(Math.abs((session.avgTps ?? 0) - 40 / 3) < 1e-9)
  assert.equal(session.timedSteps, 1)
})

test('avg matches a direct dsh-style fold over random steps', () => {
  let seed = 123_456_789
  const random = (): number => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
    return seed / 2_147_483_648
  }

  const session = new SessionMeter()
  let expectedDecodeMs = 0
  let expectedTokens = 0
  for (let index = 0; index < 200; index += 1) {
    const hasFirst = random() > 0.2
    const hasUsage = random() > 0.2
    const step: StepMetrics = {
      ttftMs: hasFirst ? Math.floor(random() * 5_000) : null,
      decodeMs: hasFirst ? Math.floor(random() * 10_000) : null,
      outputTokens: hasUsage ? Math.floor(random() * 1_000) : null,
      tps: null,
    }
    session.add(step)
    if (step.decodeMs !== null && step.outputTokens !== null) {
      expectedDecodeMs += step.decodeMs
      expectedTokens += step.outputTokens
    }
  }

  const expected = expectedDecodeMs > 0
    ? expectedTokens / (expectedDecodeMs / 1_000)
    : null
  assert.equal(session.avgTps, expected)
})

test('now uses a trailing one-second window and decays while idle', () => {
  const meter = new StepMeter(0, new TokenEstimator())
  meter.onChunk('text', 'aaaa', 100) // 1 estimated token
  meter.onChunk('text', 'aaaa', 600) // cumulative 2
  meter.onChunk('text', 'aaaa', 1_100) // cumulative 3

  assert.equal(meter.now(1_100), 2) // baseline at 100 ms: 2 tokens / 1 s
  assert.equal(meter.now(1_600), 1) // baseline at 600 ms: 1 token / 1 s
  assert.equal(meter.now(3_000), 0) // no new tokens in the window
  assert.equal(meter.now(250), null) // too short a span
})

test('now is null before the first content chunk', () => {
  const meter = new StepMeter(0, new TokenEstimator())
  meter.onChunk('engine', 'noise', 100)
  assert.equal(meter.now(500), null)
})

test('retry keeps ttft but resets the streaming estimate', () => {
  const meter = new StepMeter(0, new TokenEstimator())
  meter.onChunk('text', 'aaaa', 100) // first attempt's one token
  meter.onRetry()
  assert.equal(meter.now(1_100), null) // old samples are gone
  meter.onChunk('text', 'aaaaaaaa', 1_100) // retry's two tokens
  const result = meter.finish(100, 2_100)
  assert.equal(result.ttftMs, 100) // first token of the original attempt
  assert.equal(result.decodeMs, 2_000)
})

test('estimator calibrates toward provider token counts', () => {
  const estimator = new TokenEstimator()
  assert.equal(estimator.estimateText('a'.repeat(400)), 100)

  estimator.observeText('a'.repeat(400), 200) // observed 2x
  assert.ok(Math.abs(estimator.estimateText('a'.repeat(400)) - 130) < 1e-9)

  const before = estimator.scaleFactor
  estimator.observeText('a'.repeat(4), 1_000) // absurd ratio ignored
  assert.equal(estimator.scaleFactor, before)
})

test('formatting matches the footer style', () => {
  assert.equal(formatTtft(7_000), '7s')
  assert.equal(formatTtft(4_200), '4.2s')
  assert.equal(formatTtft(700), '700ms')
  assert.equal(formatTtft(null), '—')
  assert.equal(formatTps(124.4), '124')
  assert.equal(formatTps(4.26), '4.3')
  assert.equal(formatTps(null), '—')
  assert.equal(
    formatMetricLine({ ttftMs: 7_000, avgTps: 124, nowTps: 431 }),
    '首 7s · avg 124 · now 431',
  )
})

test('rate window ignores out-of-order pushes', () => {
  const window = new RateWindow(1_000)
  window.push(1_000, 10)
  window.push(500, 1)
  assert.equal(window.rate(1_000, 12), null)
})
