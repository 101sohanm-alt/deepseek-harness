/** Private NDJSON parent channel for a non-Electron Desktop launch. */

import { EventEmitter } from 'node:events'
import { writeSync } from 'node:fs'

/** Native launch protocol version carried by the `ready` frame. */
export const NATIVE_PROTOCOL_VERSION = 1

/** Longest unterminated stdout fragment held before it is flushed to the log stream. */
const MAX_UNTERMINATED_STDOUT_CHARS = 64 * 1024

/** Longest unterminated stdin fragment retained before it is discarded as malformed. */
const MAX_UNTERMINATED_STDIN_CHARS = 64 * 1024

/** Child stdin surface consumed by the native parent channel. */
export interface NativeChannelInput extends EventEmitter {
  /**
   * Decode incoming bytes as text.
   * @param encoding - text encoding for incoming chunks.
   * @returns the input stream for chaining.
   */
  setEncoding?(encoding: BufferEncoding): unknown
  /**
   * Start reading buffered input.
   * @returns the input stream for chaining.
   */
  resume?(): unknown
  /**
   * Pause reading while the channel detaches.
   * @returns the input stream for chaining.
   */
  pause?(): unknown
  /**
   * Release the event loop when the host exits.
   * @returns the input handle for chaining.
   */
  unref?(): unknown
  /**
   * Close the underlying stdin handle.
   * @returns the input stream for chaining.
   */
  destroy?(): unknown
}

/** Child stdout/stderr surface written by the native parent channel. */
export interface NativeChannelOutput extends EventEmitter {
  /**
   * Write one text chunk.
   * @param chunk - text to deliver.
   * @param callback - receives a transport error when the pipe is closed.
   * @returns false when the stream buffers the write.
   */
  write(chunk: string, callback?: (error?: Error | null) => void): boolean
}

/** Values and URL tokens removed from redirected stdout before it reaches the log stream. */
export class LogRedactor {
  readonly #values = new Set<string>()

  /**
   * Keep one exact secret value (the desktop credential or a tokenized entry URL) out of redirected logs.
   * @param value - secret text; shorter values are ignored so redaction cannot mask ordinary words.
   */
  protect(value: string): void {
    if (value.length >= 8) this.#values.add(value)
  }

  /**
   * Remove token query values and protected strings from one log fragment.
   * @param text - stdout text bound for stderr.
   * @returns the same text with credentials replaced by `[redacted]`.
   */
  redact(text: string): string {
    let result = text.replace(/([?&]token=)[A-Za-z0-9_-]+/gu, '$1[redacted]')
    for (const value of [...this.#values].sort((left, right) => right.length - left.length)) {
      result = result.replaceAll(value, '[redacted]')
    }
    return result
  }
}

/** One private NDJSON connection to a non-Electron desktop parent. */
export class NativeParentChannel extends EventEmitter {
  #connected = true
  #buffer = ''
  readonly #input: NativeChannelInput
  readonly #writeProtocol: (line: string, callback: (error?: Error | null) => void) => boolean
  readonly #redactor: LogRedactor

  readonly #onData = (chunk: unknown): void => {
    this.#buffer += decodeChunk(chunk)
    let newline = this.#buffer.indexOf('\n')
    while (newline !== -1) {
      const line = this.#buffer.slice(0, newline)
      this.#buffer = this.#buffer.slice(newline + 1)
      this.#receiveLine(line)
      newline = this.#buffer.indexOf('\n')
    }
    if (this.#buffer.length > MAX_UNTERMINATED_STDIN_CHARS) this.#buffer = ''
  }

  readonly #onEnd = (): void => { this.#disconnect() }
  readonly #onClose = (): void => { this.#disconnect() }
  readonly #onError = (): void => { this.#disconnect() }

  /**
   * @param input - parent stdin carrying NDJSON frames.
   * @param writeProtocol - stdout write reserved for protocol frames.
   * @param redactor - credential filter shared with the redirected log stream.
   */
  constructor(
    input: NativeChannelInput,
    writeProtocol: (line: string, callback: (error?: Error | null) => void) => boolean,
    redactor: LogRedactor,
  ) {
    super()
    this.#input = input
    this.#writeProtocol = writeProtocol
    this.#redactor = redactor
    input.setEncoding?.('utf8')
    input.on('data', this.#onData)
    input.on('end', this.#onEnd)
    input.on('close', this.#onClose)
    input.on('error', this.#onError)
    input.resume?.()
  }

  /**
   * Whether the parent side of the private channel is still open.
   * @returns true until the input ends or the channel is disposed.
   */
  get connected(): boolean { return this.#connected }

  /**
   * Keep one secret value out of redirected stdout logs.
   * @param value - desktop credential or tokenized entry URL.
   */
  protect(value: string): void { this.#redactor.protect(value) }

  /**
   * Write one NDJSON frame to stdout. A write on a closed channel is a no-op; transport failures end the channel.
   * @param message - JSON-serializable host event.
   * @returns completion after the frame is flushed to the pipe, or immediately when the parent is gone.
   */
  send(message: object): Promise<void> {
    if (!this.#connected) return Promise.resolve()
    const line = `${JSON.stringify(message)}\n`
    return new Promise<void>((resolve) => {
      let settled = false
      const finish = (error?: Error | null): void => {
        if (settled) return
        settled = true
        if (error !== undefined && error !== null) this.#disconnect()
        resolve()
      }
      try {
        this.#writeProtocol(line, finish)
      } catch (_writeFailure) {
        // A closed stdout pipe ends the parent relationship; callers keep their own shutdown bookkeeping.
        this.#disconnect()
        finish()
      }
    })
  }

  /** End the channel for output failures observed on the stream itself. */
  notifyOutputFailure(): void { this.#disconnect() }

  /** Detach input listeners, end pending receipt, and release stdin so a failed or stopped Host can exit. */
  dispose(): void {
    this.#disconnect()
    this.#input.pause?.()
    this.#input.unref?.()
    this.#input.destroy?.()
  }

  #receiveLine(raw: string): void {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (line.trim() === '') return
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (_malformedFrame) {
      // Non-JSON input is ignored like an unrecognized IPC message; the private channel is not a log stream.
      return
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
    this.emit('message', parsed)
  }

  #disconnect(): void {
    if (!this.#connected) return
    this.#connected = false
    this.#detachInput()
    this.emit('disconnect')
  }

  #detachInput(): void {
    this.#input.removeListener('data', this.#onData)
    this.#input.removeListener('end', this.#onEnd)
    this.#input.removeListener('close', this.#onClose)
    this.#input.removeListener('error', this.#onError)
  }
}

/**
 * Install the native stdout redirection: ordinary stdout text goes to the log stream with credentials redacted,
 * while the returned protocol writer keeps exclusive NDJSON framing.
 * @param redactor - credential filter for redirected text.
 * @param log - stream receiving redirected diagnostics.
 * @returns the write function reserved for protocol frames.
 */
function redirectStdout(redactor: LogRedactor, log: NativeChannelOutput): (
  line: string, callback?: (error?: Error | null) => void,
) => boolean {
  const stdout = process.stdout
  const protocolWrite = stdout.write.bind(stdout) as (
    line: string, callback?: (error?: Error | null) => void,
  ) => boolean
  let pending = ''
  const forward = (text: string): void => {
    try {
      log.write(redactor.redact(text))
    } catch (_logFailure) {
      // Log delivery failure must not break the Host protocol.
    }
  }
  const flush = (): void => {
    if (pending === '') return
    const text = redactor.redact(pending)
    pending = ''
    try { writeSync(2, text) } catch (_stderrFailure) {
      // Final diagnostics after the stderr pipe closed are lost; protocol frames are already flushed.
    }
  }
  const filtered = (
    chunk: string | Uint8Array,
    encoding?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void,
  ): boolean => {
    const done = typeof encoding === 'function' ? encoding : callback
    const decoded = typeof chunk === 'string'
      ? chunk
      : Buffer.from(chunk).toString(typeof encoding === 'string' ? encoding : 'utf8')
    pending += decoded
    let newline = pending.indexOf('\n')
    while (newline !== -1) {
      const line = pending.slice(0, newline + 1)
      pending = pending.slice(newline + 1)
      forward(line)
      newline = pending.indexOf('\n')
    }
    if (pending.length > MAX_UNTERMINATED_STDOUT_CHARS) {
      const text = redactor.redact(pending)
      pending = ''
      forward(text)
    }
    done?.()
    return true
  }
  void Reflect.set(stdout, 'write', filtered)
  process.on('exit', flush)
  return protocolWrite
}

/**
 * Create the native parent channel bound to the process stdio, redirecting all ordinary stdout to stderr first.
 * @param input - parent stdin; defaults to the process stdin.
 * @param output - protocol stdout; defaults to the process stdout.
 * @param log - log stream receiving redirected stdout; defaults to the process stderr.
 * @returns the connected native parent channel.
 */
export function createNativeParentChannel(
  input: NativeChannelInput = process.stdin,
  output: NativeChannelOutput = process.stdout,
  log: NativeChannelOutput = process.stderr,
): NativeParentChannel {
  const redactor = new LogRedactor()
  const protocolWrite = output === process.stdout
    ? redirectStdout(redactor, log)
    : output.write.bind(output) as (line: string, callback?: (error?: Error | null) => void) => boolean
  const channel = new NativeParentChannel(input, (line, callback) => protocolWrite(line, callback), redactor)
  output.on('error', () => { channel.notifyOutputFailure() })
  log.on('error', () => {
    // A closed parent log pipe does not end the protocol channel; stdin EOF owns parent-disconnect shutdown.
  })
  return channel
}

function decodeChunk(chunk: unknown): string {
  if (typeof chunk === 'string') return chunk
  if (chunk instanceof Uint8Array) return Buffer.from(chunk).toString('utf8')
  return ''
}
