/**
 * Core token-rate math, ported from deepseek-harness.
 *
 * No Claude Code imports live here: the mod's `turn.step` hook
 * (`plugin/hooks/register.ts`) feeds this module chunk kinds, content, and
 * timestamps, and renders the returned readings. All times are monotonic
 * milliseconds from one clock (`performance.now()` inside the mod).
 *
 * Definitions, matching dsh:
 *   ttft   = first content chunk - step start
 *   decode = stop - first content chunk
 *   tps    = output tokens / decode seconds
 *   avg    = Σ output / Σ decode (time-weighted, decode-only)
 *   now    = estimated tokens over a trailing window while streaming
 */

/** Character split used by the streaming estimate. */
export interface CharCounts {
  /** Code points at or above U+2E80, counted one token per character. */
  cjk: number
  /** Other code units, divided by the Latin chars-per-token constant. */
  latin: number
  /** Total code units seen. */
  total: number
}

/** Per-step readings. Null marks a value the step did not record. */
export interface StepMetrics {
  /** Step start -> first content chunk, ms. */
  ttftMs: number | null
  /** First content chunk -> stop, ms. */
  decodeMs: number | null
  /** Provider-reported output tokens. */
  outputTokens: number | null
  /** Decode-only output speed, tokens/second. */
  tps: number | null
}

const DEFAULT_LATIN_CHARS_PER_TOKEN = 4
const MIN_SCALE = 0.5
const MAX_SCALE = 2
const CALIBRATION_ALPHA = 0.3
const MIN_RATE_SPAN_MS = 200
const DEFAULT_RATE_WINDOW_MS = 1_000
const MAX_RATE_SAMPLES = 240

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** Split text into the CJK/Latin buckets the estimator divides. */
export function countChars(text: string): CharCounts {
  let cjk = 0
  let latin = 0
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0
    if (codePoint > 0x2e80) cjk += 1
    else latin += character.length
  }
  return { cjk, latin, total: cjk + latin }
}

/**
 * Whether a chunk is the first real model output.
 * Mirrors dsh: non-empty text or reasoning, or a tool-call delta carrying
 * arguments *or just a name*; `engine` and `stop` frames never count.
 * Whitespace-only text still counts, as in dsh.
 *
 * @param kind - mod chunk kind (`text` / `thinking` / `input` / ...).
 * @param content - chunk text or tool-call JSON.
 * @param name - tool name on an `input` chunk; a name alone starts the clock.
 */
export function isContentChunk(
  kind: string,
  content: string | null | undefined,
  name?: string | undefined,
): boolean {
  if (kind === 'text' || kind === 'thinking') {
    return typeof content === 'string' && content !== ''
  }
  if (kind === 'input') {
    return (typeof content === 'string' && content !== '') || name !== undefined
  }
  return false
}

/**
 * Streaming token estimate from characters, calibrated against the last
 * completed response. The base split is one token per CJK character and one
 * token per four Latin characters; `observe` scales that raw estimate so the
 * next response tracks the provider's own tokenizer more closely.
 */
export class TokenEstimator {
  private scale = 1

  /** Estimate tokens for an already-split character count. */
  estimate(counts: CharCounts): number {
    const raw = counts.cjk + counts.latin / DEFAULT_LATIN_CHARS_PER_TOKEN
    return raw * this.scale
  }

  /** Estimate tokens for a string. */
  estimateText(text: string): number {
    return this.estimate(countChars(text))
  }

  /** Learn from one completed step's actual character count and output tokens. */
  observe(counts: CharCounts, outputTokens: number): void {
    const raw = counts.cjk + counts.latin / DEFAULT_LATIN_CHARS_PER_TOKEN
    if (raw <= 0 || !Number.isFinite(outputTokens) || outputTokens <= 0) return
    const observed = outputTokens / raw
    if (!Number.isFinite(observed) || observed < MIN_SCALE || observed > MAX_SCALE) return
    this.scale = clamp(this.scale + (observed - this.scale) * CALIBRATION_ALPHA, MIN_SCALE, MAX_SCALE)
  }

  /** Convenience wrapper around {@link observe}. */
  observeText(text: string, outputTokens: number): void {
    this.observe(countChars(text), outputTokens)
  }

  /** Current calibration multiplier, for diagnostics. */
  get scaleFactor(): number {
    return this.scale
  }
}

interface RateSample {
  at: number
  tokens: number
}

/**
 * Trailing-window token rate over cumulative estimated tokens. A sample is
 * pushed on every content chunk; `rate` can be queried between chunks (the UI
 * tick), and the reading decays toward zero when no new content arrives.
 */
export class RateWindow {
  private readonly samples: RateSample[] = []
  private readonly windowMs: number
  private readonly maxSamples: number

  constructor(windowMs: number = DEFAULT_RATE_WINDOW_MS, maxSamples: number = MAX_RATE_SAMPLES) {
    this.windowMs = windowMs
    this.maxSamples = maxSamples
  }

  /** Record one cumulative reading. Same-timestamp samples replace each other. */
  push(at: number, tokens: number): void {
    const last = this.samples[this.samples.length - 1]
    if (last !== undefined && at <= last.at) {
      if (at === last.at) last.tokens = tokens
      return
    }
    this.samples.push({ at, tokens })
    if (this.samples.length > this.maxSamples) {
      this.samples.splice(0, this.samples.length - this.maxSamples)
    }
  }

  /** Drop every sample, e.g. when a stream restarts on retry. */
  clear(): void {
    this.samples.length = 0
  }

  /**
   * Tokens/second over the trailing window ending at `at`.
   * Uses the newest sample at or before the window start as the baseline, so
   * the span may exceed the window when chunks are sparse.
   */
  rate(at: number, tokens: number): number | null {
    const first = this.samples[0]
    if (first === undefined || at < first.at) return null
    const cutoff = at - this.windowMs
    let baseline = first
    for (const sample of this.samples) {
      if (sample.at <= cutoff) baseline = sample
      else break
    }
    const span = at - baseline.at
    if (span < MIN_RATE_SPAN_MS) return null
    const delta = tokens - baseline.tokens
    if (delta < 0) return null
    return delta / (span / 1_000)
  }
}

/**
 * One in-flight model step. Owns its render-free state: character counts,
 * first-token time, and the trailing rate window.
 */
export class StepMeter {
  /** Step start, from the same monotonic clock as every `at`. */
  readonly sentAt: number
  private readonly estimator: TokenEstimator
  private readonly window: RateWindow
  private counts: CharCounts = { cjk: 0, latin: 0, total: 0 }
  private firstAt: number | null = null
  private lastEstimate = 0

  constructor(
    sentAt: number,
    estimator: TokenEstimator,
    windowMs: number = DEFAULT_RATE_WINDOW_MS,
  ) {
    this.sentAt = sentAt
    this.estimator = estimator
    this.window = new RateWindow(windowMs)
  }

  /**
   * Feed one chunk. Non-content chunks are ignored.
   * @param name - tool name for `input` chunks; a name-bearing delta counts
   *   even when its arguments are empty, matching dsh.
   */
  onChunk(
    kind: string,
    content: string | null | undefined,
    at: number,
    name?: string | undefined,
  ): void {
    if (!isContentChunk(kind, content, name)) return
    if (this.firstAt === null) this.firstAt = at
    const text = typeof content === 'string' && content !== ''
      ? content
      : (typeof name === 'string' ? name : '')
    if (text !== '') {
      const next = countChars(text)
      this.counts = {
        cjk: this.counts.cjk + next.cjk,
        latin: this.counts.latin + next.latin,
        total: this.counts.total + next.total,
      }
    }
    this.lastEstimate = this.estimator.estimate(this.counts)
    this.window.push(at, this.lastEstimate)
  }

  /**
   * Reset the streaming estimate after the step's stream restarts (an in-step
   * retry). `firstAt` survives, matching dsh: TTFT stays measured from the
   * original start, while the retried attempt's characters replace the
   * abandoned attempt's.
   */
  onRetry(): void {
    this.counts = { cjk: 0, latin: 0, total: 0 }
    this.lastEstimate = 0
    this.window.clear()
  }

  /** Current estimated speed, or null before the first token / too early to span. */
  now(at: number): number | null {
    if (this.firstAt === null) return null
    return this.window.rate(at, this.lastEstimate)
  }

  /**
   * Settle the step with provider-reported output tokens.
   * Pass `null` when the stop frame carried no usage at all: dsh then records
   * TTFT but no decode time. A numeric `0` is a real zero-output step and does
   * contribute its decode window.
   * Calibrates the estimator for later steps when this step has content.
   */
  finish(outputTokens: number | null, at: number): StepMetrics {
    const tokens = typeof outputTokens === 'number' && Number.isFinite(outputTokens) && outputTokens >= 0
      ? outputTokens
      : null
    if (this.firstAt === null) {
      return { ttftMs: null, decodeMs: null, outputTokens: tokens, tps: null }
    }
    const ttftMs = Math.max(0, this.firstAt - this.sentAt)
    const decodeMs = Math.max(0, at - this.firstAt)
    const tps = tokens !== null && tokens > 0 && decodeMs > 0
      ? tokens / (decodeMs / 1_000)
      : null
    if (tokens !== null && tokens > 0 && this.counts.total > 0) {
      this.estimator.observe(this.counts, tokens)
    }
    return { ttftMs, decodeMs, outputTokens: tokens, tps }
  }

  /** First content chunk time, or null when the step never produced one. */
  get firstTokenAt(): number | null {
    return this.firstAt
  }

  /** Characters seen so far, for diagnostics. */
  get charsSeen(): CharCounts {
    return this.counts
  }
}

/**
 * Whole-session accumulator. `avgTps` is time-weighted over decode windows
 * (dsh's `Σoutput / Σdecode`), never an arithmetic mean of per-step speeds.
 * A step with no first token enters no average. A step whose usage is missing
 * (`outputTokens === null`) contributes TTFT only; an explicit zero output
 * contributes its decode window, matching dsh's `sessionStats` projection.
 */
export class SessionMeter {
  private totalOutputTokens = 0
  private totalDecodeMs = 0
  private totalTtftMs = 0
  private ttftSamples = 0
  private stepCount = 0
  private speedSamples = 0

  /** Fold one settled step. */
  add(step: StepMetrics): void {
    this.stepCount += 1
    if (step.ttftMs !== null) {
      this.totalTtftMs += step.ttftMs
      this.ttftSamples += 1
    }
    if (step.decodeMs !== null && step.outputTokens !== null) {
      this.totalDecodeMs += step.decodeMs
      this.totalOutputTokens += step.outputTokens
      if (step.decodeMs > 0) this.speedSamples += 1
    }
  }

  /** Σ output / Σ decode seconds, or null when no step reported a decode window. */
  get avgTps(): number | null {
    return this.totalDecodeMs > 0
      ? this.totalOutputTokens / (this.totalDecodeMs / 1_000)
      : null
  }

  /** Arithmetic mean TTFT, matching dsh's statistics dialog. */
  get avgTtftMs(): number | null {
    return this.ttftSamples > 0 ? this.totalTtftMs / this.ttftSamples : null
  }

  /** Steps added, including ones that contributed no speed sample. */
  get steps(): number {
    return this.stepCount
  }

  /** Steps that contributed to `avgTps`. */
  get timedSteps(): number {
    return this.speedSamples
  }
}
