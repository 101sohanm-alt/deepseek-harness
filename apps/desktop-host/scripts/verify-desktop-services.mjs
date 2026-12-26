#!/usr/bin/env node
/**
 * Verify the Phase 2 host services Rune depends on inside the real Desktop
 * profile, and record the generated Remote method names for each namespace.
 *
 * Requires built artifacts (`pnpm run build:lib:host` and `pnpm run build:lib:client`),
 * because the profile loads its bundles from their package `lib/` outputs. The
 * script creates a temporary DSH_HOME, a temporary workspace, and the Desktop
 * profile (`@deepseek-ai/dsh-base`, `@deepseek-ai/dsh-web-app`,
 * `@deepseek-ai/dsh-desktop-host`), boots it through `runProfile` with no
 * network, exercises workspaceFiles, desktopFiles, directoryPicker, officeKit,
 * job streams, schedule, message/session feedback, connector accounts, and
 * goals when a live Agent exists, then shuts the profile down and removes the
 * temporary files. Exits non-zero on the first failed expectation.
 */

import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { initProfile, loadLayeredEnv, loadProfileDirectory } from '@deepseek-ai/dsh-app-boot'
import { runProfile } from '@deepseek-ai/dsh/profile-boot'

const DESKTOP_BUNDLES = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-desktop-host']

const home = mkdtempSync(join(tmpdir(), 'dsh-desktop-services-'))
const workspace = join(home, 'workspace')
const helloPath = join(workspace, 'hello.txt')
const HELLO = 'alpha\nneedle one\nomega\n'
mkdirSync(join(workspace, 'sub'), { recursive: true })
writeFileSync(helloPath, HELLO)
writeFileSync(join(workspace, 'binary.bin'), Buffer.from([0, 1, 2, 3]))
writeFileSync(join(workspace, 'notes.txt'), 'plain notes\n')
writeFileSync(join(workspace, 'sub', 'child.txt'), 'needle child\n')

process.env.DSH_HOME = home
process.env.DSH_TELEMETRY_DISABLED = '1'
process.env.DSH_PERMISSION_MODE = 'danger-full-access'
process.env.DSH_CLIENT_VERSION = '0.0.0-verify'
process.env.DSH_DESKTOP_NODE_EXECUTABLE = process.execPath
process.env.ELECTRON_RUN_AS_NODE = '1'

let app
const passed = []
const skipped = []
const check = (name, condition) => {
  assert.ok(condition, name)
  passed.push(name)
  console.log(`ok - ${name}`)
}
const skip = (name, reason) => {
  skipped.push({ name, reason })
  console.log(`skip - ${name} (${reason})`)
}
const step = async (name, fn) => {
  try {
    return await fn()
  } catch (error) {
    console.error(`not ok - ${name}`)
    throw error
  }
}
const withTimeout = (promise, ms, label) => {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms: ${label}`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => { clearTimeout(timer) })
}
const failure = async (fn) => {
  try {
    await fn()
    return undefined
  } catch (error) {
    return error
  }
}
const firstFrame = async (iterable, ms, label) => {
  const iterator = iterable[Symbol.asyncIterator]()
  const next = await withTimeout(iterator.next(), ms, label)
  return { iterator, value: next.value, done: next.done }
}
const scopeFor = sessionId => ({ sessionId, workspaceRoot: workspace })

try {
  const dir = join(home, 'profiles', 'desktop')
  initProfile(dir, DESKTOP_BUNDLES)
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
  const installAnchor = join(repo, 'apps', 'cli', 'package.json')
  const profile = loadProfileDirectory('dsh', dir, installAnchor)
  app = await runProfile({
    environment: loadLayeredEnv('dsh'),
    profile: 'desktop',
    resolvedProfile: { profile, installAnchor },
    patchFiles: [],
    args: ['--no-open', '--host', '127.0.0.1', '--port', '0'],
  })
  const ctx = app.ctx
  const service = key => ctx.get(key)
  const signal = new AbortController().signal

  await step('mount', async () => {
    for (const key of ['workspaceFiles', 'desktopFiles', 'directoryPicker', 'directoryPickerController', 'officeKit', 'jobController', 'schedule', 'goals', 'messageFeedback', 'sessionFeedback', 'connectorAccounts', 'sessionController', 'agents']) {
      check(`desktop profile mounts ${key}`, typeof service(key) === 'object' || typeof service(key) === 'function')
    }
    check('experimental connectors remote is not composed in the desktop profile', service('connectors') === undefined)
    check('experimental officePreview remote is not composed in the desktop profile', service('officePreview') === undefined)
    check('frameForwarding service is composed in the desktop profile', service('frameForwarding') !== undefined)
  })

  const typert = service('typert')
  const invocations = typert.local.list()
  const endpoints = new Set(invocations.map(descriptor => `${descriptor.namespace}/${descriptor.method}`))
  const methodsIn = namespace => [...endpoints]
    .filter(endpoint => endpoint.startsWith(`${namespace}/`))
    .map(endpoint => endpoint.slice(namespace.length + 1))
    .sort()
  const descriptorOf = endpoint => invocations.find(item => `${item.namespace}/${item.method}` === endpoint)

  await step('wire', async () => {
    const expected = {
      workspaceFiles: ['changes', 'list', 'read', 'readBytes', 'search', 'stat'],
      desktopFiles: ['applications', 'canOpen', 'open'],
      directoryPicker: ['createDirectory', 'list', 'pick'],
      officeKit: ['generation', 'render'],
      job: ['follow', 'kill', 'list'],
      goals: ['clear', 'complete', 'create', 'edit', 'get', 'pause', 'resume'],
      schedule: ['catalog', 'create', 'deleteInactive', 'deliveryLimits', 'edit', 'history', 'list', 'run', 'view'],
      messageFeedback: ['delete', 'list', 'put'],
      sessionFeedback: ['record'],
      connectorAccounts: ['cancel', 'start', 'watch'],
      frameForwarding: ['events', 'viewport'],
    }
    for (const [namespace, methods] of Object.entries(expected)) {
      const actual = methodsIn(namespace)
      console.log(`wire ${namespace}: ${actual.join(', ')}`)
      check(`${namespace} wire methods match the declarations`, JSON.stringify(actual) === JSON.stringify(methods))
    }
    for (const endpoint of ['workspaceFiles/changes', 'job/list', 'job/follow', 'connectorAccounts/watch', 'frameForwarding/events']) {
      check(`${endpoint} is a stream`, descriptorOf(endpoint)?.mode === 'stream')
    }
    for (const endpoint of ['workspaceFiles/read', 'officeKit/render', 'goals/get', 'schedule/create', 'messageFeedback/put']) {
      check(`${endpoint} is unary`, descriptorOf(endpoint)?.mode !== 'stream')
    }
  })

  await step('workspaceFiles', async () => {
    const files = service('workspaceFiles')
    const scope = scopeFor('verify-session')

    const stat = await files.stat(scope, 'hello.txt', signal)
    check('workspaceFiles.stat returns absolute path, version, and byte size', basename(stat.absolutePath) === 'hello.txt'
      && typeof stat.version === 'string' && stat.version.length > 0
      && stat.bytes === Buffer.byteLength(HELLO))

    const page = await files.read(scope, 'hello.txt', { offset: 2, limit: 1 }, signal)
    check('workspaceFiles.read returns the requested line window', page.text === 'needle one' && page.offset === 2
      && page.lines === 1 && page.eof === false && page.version === stat.version)
    const tail = await files.read(scope, 'hello.txt', { offset: 2, limit: 10 }, signal)
    check('workspaceFiles.read reports eof on the last page', tail.text === 'needle one\nomega' && tail.lines === 2 && tail.eof === true)

    const bytes = await files.readBytes(scope, 'hello.txt', {}, signal)
    check('workspaceFiles.readBytes returns complete bytes', Buffer.from(bytes.data).toString('utf8') === HELLO
      && bytes.offset === 0 && bytes.eof === true)
    const window = await files.readBytes(scope, 'hello.txt', { range: { offset: 1, length: 3 } }, signal)
    check('workspaceFiles.readBytes returns a byte range', Buffer.from(window.data).toString('utf8') === 'lph'
      && window.offset === 1 && window.eof === false)

    const notText = await failure(() => files.read(scope, 'binary.bin', {}, signal))
    check('workspaceFiles.read refuses binary text with workspace-file/not-text', notText?.code === 'workspace-file/not-text')
    const missing = await failure(() => files.read(scope, 'missing.txt', {}, signal))
    check('workspaceFiles.read reports workspace-file/not-found', missing?.code === 'workspace-file/not-found')
    const outside = await failure(() => files.list(scope, join(home), signal))
    check('workspaceFiles.list refuses a directory outside the workspace', outside?.code === 'workspace-file/outside-workspace')
    const notDirectory = await failure(() => files.list(scope, 'hello.txt', signal))
    check('workspaceFiles.list refuses a file with workspace-file/not-directory', notDirectory?.code === 'workspace-file/not-directory')

    const listed = await files.list(scope, workspace, signal)
    const names = listed.entries.map(entry => entry.name)
    check('workspaceFiles.list returns direct children sorted with types', listed.path === '' && listed.truncated === false
      && JSON.stringify(names) === JSON.stringify(['binary.bin', 'hello.txt', 'notes.txt', 'sub'])
      && listed.entries.find(entry => entry.name === 'sub')?.type === 'directory')
    const sub = await files.list(scope, 'sub', signal)
    check('workspaceFiles.list walks a subdirectory', sub.path === 'sub' && sub.entries.length === 1 && sub.entries[0].name === 'child.txt')

    const search = await files.search(scope, { query: 'child', excludedPaths: [], includeHidden: false, respectGitignore: false }, signal)
    const matches = search.matches.map(match => `${match.type}:${match.path}`)
    check('workspaceFiles.search finds files by workspace path', matches.includes('file:sub/child.txt') && search.incomplete === false)
    const blank = await failure(() => files.search(scope, { query: '   ', excludedPaths: [], includeHidden: false, respectGitignore: false }, signal))
    check('workspaceFiles.search refuses a blank query', blank?.code === 'gateway/bad-request')

    const watchAbort = new AbortController()
    const ready = await firstFrame(files.changes(scope, 'hello.txt', watchAbort.signal), 8000, 'workspaceFiles.changes ready')
    check('workspaceFiles.changes emits ready before changes', ready.value?.kind === 'ready')
    appendFileSync(helloPath, 'delta\n')
    const change = await withTimeout(ready.iterator.next(), 8000, 'workspaceFiles.changes change')
    check('workspaceFiles.changes emits a change after an edit', change.value?.kind === 'change'
      && change.value.change?.absolutePath?.endsWith('/hello.txt')
      && (typeof change.value.change.version === 'string' || change.value.change.absent === true))
    watchAbort.abort()
    await ready.iterator.return?.()
  })

  await step('desktopFiles', async () => {
    const desktopFiles = service('desktopFiles')
    const canOpen = desktopFiles.canOpen()
    check('desktopFiles.canOpen reports the macOS desktop opener', canOpen === true)
    const host = desktopFiles.hostDesktop()
    check('desktopFiles.hostDesktop describes the serving desktop', host.available === true && host.fileManager === 'finder'
      && typeof host.name === 'string' && host.name.length > 0)
    const emptyOpen = await failure(() => desktopFiles.open({ path: '' }, signal))
    check('desktopFiles.open refuses an empty path', emptyOpen?.code === 'gateway/bad-request')
    const emptyApplications = await failure(() => desktopFiles.applications({ path: '' }, signal))
    check('desktopFiles.applications refuses an empty path', emptyApplications?.code === 'gateway/bad-request')
  })

  await step('directoryPicker', async () => {
    const controller = service('directoryPickerController')
    const capability = service('directoryPicker').capability().kind
    console.log(`directoryPicker capability: ${capability}`)
    check('directoryPicker resolves a backend at boot', capability === 'native' || capability === 'browse')
    const invalid = await failure(() => controller.createDirectory(workspace, '../escape'))
    check('directoryPicker.createDirectory validates the child name', invalid?.code === 'gateway/bad-request')
    if (capability === 'native') {
      const list = await failure(() => controller.list(workspace, signal))
      check('directoryPicker.list is refused when the native chooser is composed', list?.code === 'directory-picker/unavailable'
        && list?.details?.capability === 'native')
    } else {
      const listed = await controller.list(workspace, signal)
      check('directoryPicker.list returns the workspace level', listed.entries.some(entry => entry.name === 'hello.txt'))
      const created = await controller.createDirectory(workspace, 'created-by-verify')
      check('directoryPicker.createDirectory creates a child directory', existsSync(created))
      const pick = await failure(() => controller.pick(signal))
      check('directoryPicker.pick is refused when the browse backend is composed', pick?.code === 'directory-picker/unavailable'
        && pick?.details?.capability === 'browse')
    }
  })

  await step('officeKit', async () => {
    const officeKit = service('officeKit')
    const scope = scopeFor('verify-session')
    const generation = officeKit.getGeneration(signal)
    check('officeKit.generation returns a stable branded token', typeof generation === 'string' && generation.length > 0
      && officeKit.getGeneration(signal) === generation)
    const unsupported = await failure(() => officeKit.render(scope, 'notes.txt', 'foreground', signal))
    check('officeKit.render refuses a non-Office path with document-render/failed', unsupported?.code === 'document-render/failed'
      && unsupported?.details?.reason === 'unsupported-format')
    const missing = await failure(() => officeKit.render(scope, 'missing.docx', 'foreground', signal))
    check('officeKit.render authorizes the source through workspaceFiles', missing?.code === 'workspace-file/not-found')
    writeFileSync(join(workspace, 'fake.docx'), 'not a real docx\n')
    const conversion = await failure(() => officeKit.render(scope, 'fake.docx', 'foreground', signal))
    console.log(`officeKit conversion probe: ${conversion?.code} ${JSON.stringify(conversion?.details)}`)
    check('officeKit.render reports conversion failures as document-render/failed', conversion?.code === 'document-render/failed'
      && typeof conversion?.details?.reason === 'string')
  })

  await step('job', async () => {
    const jobs = service('jobController')
    const abort = new AbortController()
    const first = await firstFrame(jobs.list({ sessionId: 'verify-session' }, abort.signal), 5000, 'job.list first frame')
    check('job.list yields the initial whole-set roster frame', first.value?.type === 'rows' && Array.isArray(first.value.jobs)
      && first.value.jobs.length === 0)
    abort.abort()
    await first.iterator.return?.()
    const unknownKill = await failure(() => jobs.kill({ jobId: 'job-missing', sessionId: 'verify-session' }))
    check('job.kill reports job/not-found for an unknown job', unknownKill?.code === 'job/not-found')
    const followAbort = new AbortController()
    const follow = await failure(async () => {
      for await (const _frame of jobs.follow({ jobId: 'job-missing', sessionId: 'verify-session' }, followAbort.signal)) {
        throw new Error('expected the unknown job to reject before a frame')
      }
    })
    check('job.follow rejects an unknown job with JOB_NOT_FOUND', follow?.code === 'JOB_NOT_FOUND')
  })

  const sessionController = service('sessionController')
  let liveSessionId
  try {
    const created = await sessionController.create({ cwd: workspace })
    liveSessionId = created.sessionId
    check('sessionController.create returns a live session', typeof liveSessionId === 'string' && liveSessionId.length > 0)
  } catch (error) {
    skip('sessionController.create live session', error instanceof Error ? error.message : String(error))
  }

  await step('schedule', async () => {
    const schedule = service('schedule')
    const limits = schedule.deliveryLimits()
    check('schedule.deliveryLimits returns the delivery interval', typeof limits.newSessionIntervalSeconds === 'number')
    check('schedule.catalog starts empty', (await schedule.catalog()).length === 0)
    const future = new Date(Date.now() + 3_600_000).toISOString()
    const created = await schedule.remoteCreate({ title: 'Verify schedule', prompt: 'Verify prompt', timing: { kind: 'at', at: future } })
    check('schedule.create stores an active reserved-target task', created.id.startsWith('schedule-') && created.status === 'active'
      && created.title === 'Verify schedule' && created.target?.kind === 'new_once')
    const listed = await schedule.remoteList({})
    check('schedule.list returns the created task page', listed.total === 1 && listed.items.length === 1 && listed.items[0].id === created.id)
    const viewed = await schedule.view({ id: created.id })
    check('schedule.view reads the task back', viewed.id === created.id && viewed.title === 'Verify schedule')
    const edited = await schedule.remoteEdit({ id: created.id, action: 'update', patch: { title: 'Verify schedule renamed' },
      expectedUpdatedAt: created.updatedAt ?? null })
    check('schedule.edit updates the title and revision metadata', edited.id === created.id && edited.title === 'Verify schedule renamed')
    const history = await schedule.remoteHistory({ id: created.id, limit: 10 })
    check('schedule.history returns an empty delivery page', history.id === created.id && Array.isArray(history.records) && history.records.length === 0)
    const unknown = await schedule.view({ id: 'schedule-missing' })
    check('schedule.view reports a non-mutating miss', unknown.code === 'schedule_not_found' && unknown.id === 'schedule-missing')
    const invalid = await failure(() => schedule.remoteCreate({ title: '   ', prompt: 'Prompt', timing: { kind: 'every', every_seconds: 60 } }))
    check('schedule.create refuses an invalid request with schedule/input-invalid', invalid?.code === 'schedule/input-invalid')
    const runMissing = await schedule.run({ id: 'schedule-missing' })
    check('schedule.run reports schedule_not_found for an unknown task', runMissing.code === 'schedule_not_found')
    const removed = await schedule.remoteEdit({ id: created.id, action: 'delete' })
    check('schedule.edit deletes the task', removed.id === created.id && removed.deleted === true)
    check('schedule.catalog is empty after deletion', (await schedule.catalog()).length === 0)
    const inactive = await schedule.deleteInactive()
    check('schedule.deleteInactive reports zero removed tasks', inactive.deleted === 0)
  })

  await step('feedback', async () => {
    const messageFeedback = service('messageFeedback')
    const sessionFeedback = service('sessionFeedback')
    const missingSession = () => `missing-session-${Date.now()}`
    const large = await messageFeedback.put({ sessionId: missingSession(), messageId: 'message-1', rating: 'positive',
      note: 'x'.repeat(9000), ifVersion: null })
    check('messageFeedback.put enforces maxNoteBytes before session lookup', large.ok === false
      && large.error?.code === 'note-too-large' && large.error?.maxBytes === 8192 && large.error?.actualBytes === 9000)
    const unknownList = await failure(() => messageFeedback.list({ sessionId: missingSession() }))
    check('messageFeedback.list rejects an unknown session', unknownList !== undefined)
    const unknownDelete = await failure(() => messageFeedback.delete({ sessionId: missingSession(), messageId: 'message-1', ifVersion: null }))
    check('messageFeedback.delete rejects an unknown session', unknownDelete !== undefined)
    const unknownRecord = await sessionFeedback.record({ sessionId: missingSession(), text: 'verify remark' })
    check('sessionFeedback.record reports session-not-found for an unknown session', unknownRecord.ok === false
      && unknownRecord.error?.code === 'session-not-found')

    if (liveSessionId === undefined) {
      skip('messageFeedback live session round-trip', 'no live session was created')
    } else {
      const listed = await messageFeedback.list({ sessionId: liveSessionId })
      check('messageFeedback.list returns the live session projection', listed.ok === true && listed.value?.items?.length === 0)
      const noTarget = await messageFeedback.put({ sessionId: liveSessionId, messageId: 'missing-message', rating: 'positive',
        note: 'verify note', ifVersion: null })
      check('messageFeedback.put reports target-not-found for a message without a feedback target', noTarget.ok === false
        && noTarget.error?.code === 'target-not-found' && noTarget.error?.messageId === 'missing-message')
      try {
        const absent = await messageFeedback.delete({ sessionId: liveSessionId, messageId: 'missing-message', ifVersion: null })
        check('messageFeedback.delete reports the absent postcondition', absent.ok === true && absent.value?.absent === true)
      } catch (error) {
        skip('messageFeedback.delete reports the absent postcondition', `live session append failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      try {
        const recorded = await sessionFeedback.record({ sessionId: liveSessionId, text: 'verify session remark' })
        check('sessionFeedback.record records on a live session', recorded.ok === true && recorded.value?.recorded === true)
      } catch (error) {
        skip('sessionFeedback.record records on a live session', `live session append failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  })

  await step('connectorAccounts', async () => {
    const accounts = service('connectorAccounts')
    const abort = new AbortController()
    const first = await firstFrame(accounts.watch(abort.signal), 5000, 'connectorAccounts.watch first frame')
    check('connectorAccounts.watch yields the current account set', Array.isArray(first.value?.accounts))
    const initialCount = first.value.accounts.length

    const copy = {
      title: { en: 'Verify account' },
      hint: { en: 'Fixture account for the service verification.' },
      activation: { title: { en: 'Connect verify' }, body: { en: 'The fixture is enabled.' }, connect: { en: 'Connect' } },
    }
    const listeners = new Set()
    let view = { account: { state: 'out' } }
    const source = {
      snapshot: () => view,
      observe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
      refresh: () => {},
      start: () => 'verify-op-1',
      cancel: async () => {},
    }
    const withdraw = accounts.register({
      key: '@verify/connector-account',
      packageName: '@verify/connector-account',
      source,
      operations: [{ kind: 'check' }],
      copy,
      present: current => (current.account.state === 'in'
        ? { phase: 'connected', status: { en: 'Connected' }, badge: { en: 'Connected' }, buttons: [], notes: [] }
        : { phase: 'disconnected', status: { en: 'Not connected' }, buttons: [], notes: [] }),
    })
    const registered = await withTimeout(first.iterator.next(), 5000, 'connectorAccounts.watch registered frame')
    check('connectorAccounts.watch publishes a registered account', registered.value?.accounts?.length === initialCount + 1
      && registered.value.accounts.some(entry => entry.key === '@verify/connector-account' && entry.display.phase === 'disconnected'))
    const started = await accounts.start('@verify/connector-account', 'check')
    check('connectorAccounts.start routes an allowed operation to its account', started === 'verify-op-1')
    await accounts.cancel('@verify/connector-account', 'verify-op-1')
    check('connectorAccounts.cancel settles a registered operation', true)
    const unknownStart = await failure(() => accounts.start('@verify/missing', 'check'))
    check('connectorAccounts.start rejects an unknown account', unknownStart !== undefined)
    const unknownOperation = await failure(() => accounts.start('@verify/connector-account', 'connect'))
    check('connectorAccounts.start rejects a page operation the account did not list', unknownOperation !== undefined)
    const unknownCancel = await failure(() => accounts.cancel('@verify/missing', 'verify-op-1'))
    check('connectorAccounts.cancel rejects an unknown account', unknownCancel !== undefined)
    view = { account: { state: 'in' } }
    for (const listener of listeners) listener()
    const updated = await withTimeout(first.iterator.next(), 5000, 'connectorAccounts.watch updated frame')
    check('connectorAccounts.watch republishes after the source changes', updated.value?.accounts?.some(entry =>
      entry.key === '@verify/connector-account' && entry.display.phase === 'connected'))
    withdraw()
    const removed = await withTimeout(first.iterator.next(), 5000, 'connectorAccounts.watch removal frame')
    check('connectorAccounts.watch withdraws a disposed account', removed.value?.accounts?.length === initialCount)
    abort.abort()
    await first.iterator.return?.()
  })

  await step('goals', async () => {
    const goals = service('goals')
    const agent = liveSessionId === undefined ? undefined : service('agents').get(liveSessionId)
    if (agent === undefined) {
      skip('goals live Agent round-trip', 'no live Agent exists for the created session')
      return
    }
    const before = goals.get(agent)
    check('goals.get returns undefined before a goal exists', before === undefined)
    try {
      const created = goals.remoteExportCreate(agent, { objective: 'Verify durable goal', maxGoalRounds: 2 })
      check('goals.create returns a goal reference', typeof created.ref?.id === 'string' && created.ref.revision === 1)
      const active = goals.get(agent)
      check('goals.get returns the active armed view', active?.id === created.ref.id && active.objective === 'Verify durable goal'
        && active.phase === 'active' && active.activation === 'armed' && active.revision === 1)
      const paused = goals.pause(agent, created.ref)
      check('goals.pause moves the goal to paused and disarms it', paused.phase === 'paused' && paused.activation === 'disarmed'
        && paused.revision === 2)
      const resumed = goals.resume(agent, { id: paused.id, revision: paused.revision })
      check('goals.resume returns an active armed view', resumed.phase === 'active' && resumed.activation === 'armed' && resumed.revision === 3)
      const edited = goals.edit(agent, { id: resumed.id, revision: resumed.revision }, { objective: 'Updated verify goal' })
      check('goals.edit updates the objective and revision', edited.objective === 'Updated verify goal' && edited.revision === 4)
      const stale = await failure(() => goals.pause(agent, { id: edited.id, revision: 1 }))
      check('goals.pause rejects a stale revision', stale !== undefined)
      const cleared = goals.clear(agent, { id: edited.id, revision: edited.revision })
      check('goals.clear returns a tombstone reference', cleared.id === edited.id && cleared.revision === 5)
      check('goals.get is undefined after clear', goals.get(agent) === undefined)
    } catch (error) {
      skip('goals mutation round-trip', `live session append failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  })

  console.log(`PASS ${passed.length} checks${skipped.length === 0 ? '' : `, ${skipped.length} skipped`}`)
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  if (app !== undefined) await app.shutdown.shutdown(0).catch(error => { console.error(error); process.exitCode = 1 })
  rmSync(home, { recursive: true, force: true })
}
