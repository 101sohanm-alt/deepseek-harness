/** Native parent NDJSON channel: framing, credential redaction, and parent-disconnect lifetime. */
import { EventEmitter } from 'node:events'
import { randomBytes } from 'node:crypto'
import { expect, it, onTestFinished } from 'vitest'
import { receiveDesktopSecret } from '../src/authentication.ts'
import {
  LogRedactor, NATIVE_PROTOCOL_VERSION, createNativeParentChannel, type NativeChannelInput, type NativeChannelOutput,
} from '../src/native-channel.ts'

class MemoryOutput extends EventEmitter implements NativeChannelOutput {
  readonly lines: string[] = []

  write(chunk: string, callback?: (error?: Error | null) => void): boolean {
    this.lines.push(chunk)
    callback?.()
    return true
  }
}

class MemoryInput extends EventEmitter implements NativeChannelInput {
  readonly calls: string[] = []
  paused = false

  pause(): void { this.paused = true; this.calls.push('pause') }
  unref(): void { this.calls.push('unref') }
  destroy(): void { this.calls.push('destroy') }
}

function memoryChannel(): { input: MemoryInput; output: MemoryOutput; channel: ReturnType<typeof createNativeParentChannel> } {
  const input = new MemoryInput()
  const output = new MemoryOutput()
  const channel = createNativeParentChannel(input, output, new MemoryOutput())
  onTestFinished(() => { channel.dispose() })
  return { input, output, channel }
}

it('exposes protocol version 1', () => {
  expect(NATIVE_PROTOCOL_VERSION).toBe(1)
})

it('parses complete NDJSON frames across chunk boundaries and ignores non-object noise', () => {
  const { input, channel } = memoryChannel()
  const messages: unknown[] = []
  channel.on('message', (message: unknown) => { messages.push(message) })
  input.emit('data', '{"type":"starting","runId":"r"}\n{"type":"ready"')
  input.emit('data', ',"url":"http://127.0.0.1:1/"}\nnot-json\n\n[1,2]\n')
  input.emit('data', '{"type":"shutdown"}\r\n')
  expect(messages).toEqual([
    { type: 'starting', runId: 'r' },
    { type: 'ready', url: 'http://127.0.0.1:1/' },
    { type: 'shutdown' },
  ])
})

it('writes one JSON object per line and resolves after the write callback', async () => {
  const { output, channel } = memoryChannel()
  await channel.send({ type: 'ready', protocolVersion: 1, url: 'http://127.0.0.1:1/' })
  expect(output.lines).toEqual(['{"type":"ready","protocolVersion":1,"url":"http://127.0.0.1:1/"}\n'])
  expect(output.lines[0]?.endsWith('\n')).toBe(true)
})

it('shares the desktop receiver: malformed and duplicate credentials are rejected through the native channel', async () => {
  const { input, channel } = memoryChannel()
  const malformed = receiveDesktopSecret(channel)
  input.emit('data', '{"type":"desktop-auth","secret":"bad-secret"}\n')
  await expect(malformed.secret).rejects.toThrow('Desktop authentication message is invalid')
  expect(String(malformed.signal.reason)).not.toContain('bad-secret')
  malformed.dispose()

  const duplicate = receiveDesktopSecret(channel)
  const value = randomBytes(32).toString('base64url')
  input.emit('data', `{"type":"desktop-auth","secret":"${value}"}\n{"type":"desktop-auth","secret":"${value}"}\n`)
  expect(await duplicate.secret).toBe(value)
  expect(() => { duplicate.signal.throwIfAborted() }).toThrow('Desktop authentication credential already received')
  expect(String(duplicate.signal.reason)).not.toContain(value)
  duplicate.dispose()
})

it('ends the channel once on stdin EOF and never writes after disconnect', async () => {
  const { input, output, channel } = memoryChannel()
  let disconnects = 0
  channel.on('disconnect', () => { disconnects++ })
  input.emit('data', '{"type":"shutdown"}\n')
  input.emit('end')
  input.emit('close')
  expect(channel.connected).toBe(false)
  expect(disconnects).toBe(1)
  await channel.send({ type: 'shutdown-complete' })
  expect(output.lines).toEqual([])
})

it('detaches stdin and releases it on dispose', () => {
  const { input, channel } = memoryChannel()
  const messages: unknown[] = []
  channel.on('message', (message: unknown) => { messages.push(message) })
  channel.dispose()
  expect(channel.connected).toBe(false)
  expect(input.paused).toBe(true)
  expect(input.calls).toEqual(['pause', 'unref', 'destroy'])
  input.emit('data', '{"type":"shutdown"}\n')
  expect(messages).toEqual([])
})

it('redacts token query values and protected credential values without echoing input', () => {
  const redactor = new LogRedactor()
  const secret = randomBytes(32).toString('base64url')
  redactor.protect(secret)
  redactor.protect('short')
  const url = 'http://127.0.0.1:43210/?token=fixtureLaunchToken0123456789&other=1'
  const redacted = redactor.redact(`entry ${url} credential ${secret} short`)
  expect(redacted).toBe('entry http://127.0.0.1:43210/?token=[redacted]&other=1 credential [redacted] short')
  expect(redacted).not.toContain('fixtureLaunchToken0123456789')
  expect(redacted).not.toContain(secret)
})
