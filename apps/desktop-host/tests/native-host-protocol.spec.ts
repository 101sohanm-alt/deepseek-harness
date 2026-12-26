/** End-to-end native protocol over real pipes: stdout is NDJSON-only across ready, fatal, and shutdown. */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'

const fixture = fileURLToPath(new URL('./fixtures/native-host-fixture.ts', import.meta.url))
const secret = (): string => randomBytes(32).toString('base64url')

interface FixtureRun {
  readonly child: ChildProcessWithoutNullStreams
  readonly stdoutLines: string[]
  readonly stderrText: () => string
  readonly exit: Promise<number | null>
  readonly waitFor: (type: string) => Promise<Record<string, unknown>>
}

function startFixture(mode: string): FixtureRun {
  const child = spawn(process.execPath, [fixture, mode], { stdio: 'pipe' })
  const stdoutLines: string[] = []
  const frames: Record<string, unknown>[] = []
  const waiters: Array<{ type: string; resolve: (frame: Record<string, unknown>) => void }> = []
  let stdoutPending = ''
  let stderr = ''
  const dispatch = (frame: Record<string, unknown>): void => {
    frames.push(frame)
    const index = waiters.findIndex(waiter => waiter.type === frame.type)
    if (index === -1) return
    const [waiter] = waiters.splice(index, 1)
    waiter?.resolve(frame)
  }
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    stdoutPending += chunk
    let newline = stdoutPending.indexOf('\n')
    while (newline !== -1) {
      const line = stdoutPending.slice(0, newline)
      stdoutPending = stdoutPending.slice(newline + 1)
      stdoutLines.push(line)
      let parsed: unknown
      try { parsed = JSON.parse(line) } catch (_nonJsonStdout) {
        // The line stays in stdoutLines so the protocol assertions report a corrupted stdout stream.
        newline = stdoutPending.indexOf('\n')
        continue
      }
      if (typeof parsed === 'object' && parsed !== null) dispatch(parsed as Record<string, unknown>)
      newline = stdoutPending.indexOf('\n')
    }
  })
  child.stderr.on('data', (chunk: string) => { stderr += chunk })
  const exit = new Promise<number | null>((resolve) => { child.once('close', (code) => { resolve(code) }) })
  onTestFinished(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') })
  const waitFor = (type: string): Promise<Record<string, unknown>> => {
    const existing = frames.find(frame => frame.type === type)
    if (existing !== undefined) return Promise.resolve(existing)
    return new Promise((resolve) => { waiters.push({ type, resolve }) })
  }
  return { child, stdoutLines, stderrText: () => stderr, exit, waitFor }
}

function frameTypes(run: FixtureRun): string[] {
  return run.stdoutLines.map(line => (JSON.parse(line) as { type: string }).type)
}

it('keeps stdout NDJSON-only across startup, ready, redirected noise, and shutdown', async () => {
  const run = startFixture('noise')
  const starting = await run.waitFor('starting')
  expect(starting).toMatchObject({ type: 'starting', runId: expect.any(String) })
  const value = secret()
  run.child.stdin.write(`${JSON.stringify({ type: 'desktop-auth', secret: value })}\n`)
  const ready = await run.waitFor('ready')
  expect(ready).toMatchObject({
    type: 'ready',
    protocolVersion: 1,
    url: 'http://127.0.0.1:43210/',
    entryUrl: 'http://127.0.0.1:43210/?token=fixtureLaunchToken0123456789',
    home: '/tmp/dsh-home',
    dshVersion: '0.0.0-fixture',
    injections: [],
  })
  expect(typeof ready.pid).toBe('number')
  run.child.stdin.write('{"type":"shutdown"}\n')
  expect(await run.waitFor('shutdown-complete')).toEqual({ type: 'shutdown-complete' })
  expect(await run.exit).toBe(0)
  expect(frameTypes(run)).toEqual(['starting', 'ready', 'shutdown-complete'])
  expect(run.stderrText()).toContain('loader banner: plugin mounted')
  expect(run.stderrText()).toContain('post-ready log line')
  expect(run.stderrText()).toContain('dsh web: http://127.0.0.1:43210/?token=[redacted]')
  expect(run.stderrText()).toContain('credential received: [redacted]')
  expect(run.stderrText()).not.toContain('fixtureLaunchToken0123456789')
  expect(run.stderrText()).not.toContain(value)
})

it('reports a malformed credential as one fatal frame and exits 1 without echoing it', async () => {
  const run = startFixture('ready')
  await run.waitFor('starting')
  run.child.stdin.write('{"type":"desktop-auth","secret":"bad-secret"}\n')
  const fatal = await run.waitFor('fatal')
  expect(fatal.type).toBe('fatal')
  expect(fatal.message).toBe('Desktop authentication message is invalid')
  expect(JSON.stringify(fatal)).not.toContain('bad-secret')
  expect(await run.exit).toBe(1)
  expect(frameTypes(run)).toEqual(['starting', 'fatal'])
})

it('publishes a fatal startup failure after credentials and exits 1', async () => {
  const run = startFixture('fatal')
  await run.waitFor('starting')
  run.child.stdin.write(`${JSON.stringify({ type: 'desktop-auth', secret: secret() })}\n`)
  const fatal = await run.waitFor('fatal')
  expect(fatal).toMatchObject({ type: 'fatal', message: 'fixture boot failure' })
  expect(await run.exit).toBe(1)
  expect(frameTypes(run)).toEqual(['starting', 'fatal'])
  expect(run.stderrText()).toContain('token=[redacted]')
  expect(run.stderrText()).not.toContain('fatalLaunchToken0123456789')
})

it('acknowledges shutdown before credentials without booting', async () => {
  const run = startFixture('ready')
  await run.waitFor('starting')
  run.child.stdin.write('{"type":"shutdown"}\n')
  expect(await run.waitFor('shutdown-complete')).toEqual({ type: 'shutdown-complete' })
  expect(await run.exit).toBe(0)
  expect(frameTypes(run)).toEqual(['starting', 'shutdown-complete'])
})

it('shuts down on stdin EOF without extra frames', async () => {
  const run = startFixture('ready')
  await run.waitFor('starting')
  run.child.stdin.write(`${JSON.stringify({ type: 'desktop-auth', secret: secret() })}\n`)
  await run.waitFor('ready')
  run.child.stdin.end()
  expect(await run.exit).toBe(0)
  expect(frameTypes(run)).toEqual(['starting', 'ready'])
})

it('exits silently when the parent disconnects before credentials', async () => {
  const run = startFixture('ready')
  await run.waitFor('starting')
  run.child.stdin.end()
  expect(await run.exit).toBe(0)
  expect(frameTypes(run)).toEqual(['starting'])
})
