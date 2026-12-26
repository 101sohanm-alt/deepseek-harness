/** Launch the Desktop profile through the Web application and report its URL to the parent process. */

import { isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'
import { randomUUID } from 'node:crypto'
import type { PluginOperationRunId } from '@deepseek-ai/dsh-plugin-manager/diagnostic'
import { formatFatalDiagnostic, formatFatalMessage } from './fatal-diagnostic.ts'
import { credentialsDocumentFailureOf } from '@deepseek-ai/dsh-credentials-local/document-recovery'
import { loadLayeredEnv, loadProfileDirectory, reportSkippedBundles } from '@deepseek-ai/dsh-app-boot'
import { runProfile } from '@deepseek-ai/dsh/profile-boot'
import type {} from '@deepseek-ai/dsh-client-connection'
import type { WebEntryUrl } from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-deepseek-account'
import { localDragResource } from './file-drag.ts'
import * as sharedTexture from './shared-texture.ts'

import { installDesktopUpdateTaskControl } from './update-tasks.ts'
import { installDesktopQuitInspection } from './quit-inspection.ts'
import { installPlatformSessionPublisher } from './platform-session.ts'
import { installOperationDiagnostics } from './operation-diagnostics.ts'
import { DesktopAuthenticationEnd, receiveDesktopSecret } from './authentication.ts'
import { createNativeParentChannel, NATIVE_PROTOCOL_VERSION, type NativeParentChannel } from './native-channel.ts'
import { hostPackageManager, isNativeHostArgs } from './launcher-facts.ts'
import * as DesktopAuthentication from '@deepseek-ai/dsh-host-authentication-desktop'

let activeNativeChannel: NativeParentChannel | undefined

/**
 * Publish a fatal startup failure on whichever private parent channel is active.
 * @param error - Failure received by the Host entry point.
 */
function reportFatal(error: unknown): void {
  const message = formatFatalMessage(error)
  // The parent receives the complete inspected error here, not through stderr:
  // stderr bytes and this message race, and the parent reports the first failure it sees.
  const diagnostic = formatFatalDiagnostic(error)
  // The credential store is a required startup entry, so its rejection of the document arrives here
  // inside the startup failure; the parent offers its specific recovery only when the Host names the document.
  const credentialsDocument = credentialsDocumentFailureOf(error)
  const event = { type: 'fatal', message, diagnostic, ...credentialsDocument === undefined ? {} : { credentialsDocument } }
  if (activeNativeChannel !== undefined) {
    const channel = activeNativeChannel
    void channel.send(event).finally(() => { channel.dispose() })
  } else if (process.connected) {
    process.send?.(event, (sendError) => { if (sendError !== null) console.error(sendError) })
  }
  console.error(error)
  process.exitCode = 1
  if (activeNativeChannel === undefined && process.connected) process.disconnect()
}

async function main(): Promise<void> {
  const runId = randomUUID() as PluginOperationRunId
  const launchArgs = process.argv.slice(5)
  // The flag selects the native channel instead of Node IPC; Electron never passes it, keeping its handshake unchanged.
  const nativeChannel = isNativeHostArgs(launchArgs) ? createNativeParentChannel() : undefined
  activeNativeChannel = nativeChannel
  const authentication = receiveDesktopSecret(nativeChannel ?? process)
  const isConnected = (): boolean => nativeChannel === undefined ? process.connected : nativeChannel.connected
  const send = (message: object): Promise<void> => {
    if (nativeChannel !== undefined) return nativeChannel.send(message)
    return new Promise((resolve, reject) => {
      if (!process.connected || process.send === undefined) { resolve(); return }
      process.send(message, (error) => { if (error === null) resolve(); else reject(error) })
    })
  }
  const disconnectParent = (): void => {
    if (nativeChannel !== undefined) { nativeChannel.dispose(); return }
    if (process.connected) process.disconnect()
  }
  if (isConnected()) {
    void send({ type: 'starting', runId }).catch((error: unknown) => {
      authentication.dispose()
      console.error(error)
    })
  }
  let secret: string
  try {
    secret = await authentication.secret
    authentication.signal.throwIfAborted()
  } catch (error) {
    if (!(error instanceof DesktopAuthenticationEnd)) throw error
    if (error.kind === 'shutdown') await send({ type: 'shutdown-complete' })
    disconnectParent()
    return
  }
  nativeChannel?.protect(secret)
  const runtimeDir = process.argv[2] as string
  const projectDir = process.argv[3] as string
  const { values, positionals: [pnpm, nodeBin] } = parseArgs({
    args: launchArgs,
    allowPositionals: true,
    options: {
      'frame-receiver-path': { type: 'string' },
      'native-channel': { type: 'boolean' },
    },
  })
  const receiverPath = values['frame-receiver-path']
  if (receiverPath !== undefined && !isAbsolute(receiverPath)) throw new Error('--frame-receiver-path must be absolute')
  // Set before the launch-environment snapshot and profile evaluation; empty means the payload sits beside the runtime directory.
  process.env.DSH_PRIMARY_RUNTIME = process.argv[4] || join(runtimeDir, '..', 'runtime', 'primary-runtime')
  const installAnchor = join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
  const profile = loadProfileDirectory('dsh', projectDir, installAnchor)
  reportSkippedBundles('dsh', profile)
  const application = runProfile({
    environment: loadLayeredEnv('dsh'),
    profile: 'desktop',
    resolvedProfile: { profile, installAnchor },
    patchFiles: [],
    args: ['--no-open', '--host', '127.0.0.1', '--port', '0'],
    ...(pnpm === undefined ? {} : {
      packageManager: hostPackageManager(launchArgs, {
        pnpm,
        nodeBin: nodeBin ?? '',
        execPath: process.execPath,
        path: process.env.PATH,
      }),
    }),
  })
  let stopping: Promise<void> | undefined
  const dragReads = new Map<number, AbortController>()
  const dragTasks = new Set<Promise<void>>()
  const control: {
    updateTasks?: ReturnType<typeof installDesktopUpdateTaskControl>
    quitInspection?: ReturnType<typeof installDesktopQuitInspection>
  } = {}
  const stop = (): Promise<void> => stopping ??= (async () => {
    for (const abort of dragReads.values()) abort.abort()
    await Promise.allSettled(dragTasks)
    // Startup failure is reported by main; shutdown only owns a tree that booted.
    const running = await application.catch(() => undefined)
    await running?.shutdown.shutdown(0)
    await send({ type: 'shutdown-complete' })
    disconnectParent()
    // A handle a disposed plugin left open would otherwise keep the Host alive past the shell's graceful
    // deadline; a startup failure keeps its own diagnostic exit.
    if (running !== undefined) process.exit()
  })()
  const listenParentMessage = (listener: (message: unknown) => void): void => {
    if (nativeChannel === undefined) process.on('message', listener)
    else nativeChannel.on('message', listener)
  }
  listenParentMessage((message: unknown) => {
    if (typeof message !== 'object' || message === null || !('type' in message)) return
    if (message.type === 'shutdown') { void stop(); return }
    if (message.type === 'file-drag-cancel') {
      if ('requestId' in message && typeof message.requestId === 'number') dragReads.get(message.requestId)?.abort()
      return
    }
    if (message.type === 'file-drag-resource') {
      if (!('requestId' in message) || typeof message.requestId !== 'number' || !Number.isSafeInteger(message.requestId)
        || !('address' in message) || typeof message.address !== 'string') return
      const { requestId, address } = message
      const abort = new AbortController()
      dragReads.set(requestId, abort)
      const task = (async () => {
        try {
          if (stopping !== undefined) throw new Error('Host stopping')
          const { ctx } = await application
          const resource = await localDragResource(ctx, address, abort.signal)
          await send({ type: 'file-drag-resource', requestId, resource })
        } catch (error) {
          if (!abort.signal.aborted) console.error(error)
          await send({ type: 'file-drag-resource', requestId, resource: null, error: 'File drag resource unavailable' })
        } finally { dragReads.delete(requestId) }
      })().catch((error: unknown) => { console.error(error) })
      dragTasks.add(task)
      void task.finally(() => { dragTasks.delete(task) })
      return
    }
    if (message.type === 'quit-inspection') {
      if (!('requestId' in message) || !Number.isSafeInteger(message.requestId)) return
      const requestId = message.requestId
      void (async () => {
        try {
          if (stopping !== undefined || control.quitInspection === undefined) throw new Error('desktop quit: Host is unavailable')
          const inspection = await control.quitInspection()
          await send({ type: 'quit-inspection', requestId, ...inspection })
        } catch (error) {
          // The shell treats an unknown state as interruptible work and asks before quitting.
          await send({ type: 'quit-inspection', requestId, activeTasks: true, scheduledTasks: false,
            error: error instanceof Error ? error.message : String(error) })
        }
      })().catch((error: unknown) => { console.error(error) })
      return
    }
    if (message.type !== 'update-tasks' || !('requestId' in message) || !Number.isSafeInteger(message.requestId)
      || !('action' in message) || !['inspect', 'lock', 'unlock'].includes(String(message.action))) return
    void (async () => {
      try {
        if (stopping !== undefined || control.updateTasks === undefined) throw new Error('desktop update: Host is unavailable')
        const work = await control.updateTasks(message.action as 'inspect' | 'lock' | 'unlock')
        await send({ type: 'update-tasks', requestId: message.requestId, work })
      } catch (error) {
        await send({ type: 'update-tasks', requestId: message.requestId, work: null,
          error: error instanceof Error ? error.message : String(error) })
      }
    })().catch((error: unknown) => { console.error(error) })
  })
  const onAuthenticationEnd = (): void => { void stop() }
  authentication.signal.addEventListener('abort', onAuthenticationEnd, { once: true })
  if (authentication.signal.aborted) onAuthenticationEnd()
  if (nativeChannel === undefined) process.once('disconnect', () => { void stop() })
  else nativeChannel.once('disconnect', () => { void stop() })
  const { ctx } = await application
  const canPublish = (): boolean => stopping === undefined && isConnected() && !authentication.signal.aborted
  if (!canPublish()) return
  ctx.effect(() => () => {
    authentication.signal.removeEventListener('abort', onAuthenticationEnd)
    authentication.dispose()
  }, 'desktop-host: authentication channel')
  installOperationDiagnostics(ctx, record => send({ type: 'plugin-operation', record }), 32, runId)
  control.updateTasks = installDesktopUpdateTaskControl(ctx)
  control.quitInspection = installDesktopQuitInspection(ctx)
  if (receiverPath !== undefined) ctx.provide('desktopFrameReceiver', { path: receiverPath })
  // Shared textures belong to Electron's Chromium presentation host; the native channel has no Node IPC or frame receiver.
  if (nativeChannel === undefined) await ctx.plugin(sharedTexture)
  installPlatformSessionPublisher(ctx, (session) => {
    if (nativeChannel !== undefined) {
      if (nativeChannel.connected) void nativeChannel.send({ type: 'platform-session', session })
    } else if (process.connected) process.send?.({ type: 'platform-session', session })
  })
  await ctx.plugin(DesktopAuthentication, { readSecret: () => secret }).await()
  if (!canPublish()) return
  const admission = ctx.connection.authentication.authenticate({
    headers: { cookie: `dsh-desktop-session=${secret}` },
  })
  if ('rejection' in admission) throw new Error('Desktop authentication provider did not accept its startup credential')
  const url = `${ctx.webServer.protocol}//127.0.0.1:${String(ctx.webServer.port)}/`
  const injections = ctx.webServer.collectIndexInjections(admission.peer)
  if (!canPublish()) return
  if (nativeChannel === undefined) {
    process.send?.({ type: 'ready', url, injections }, (error) => { if (error !== null) console.error(error) })
    return
  }
  const entries: WebEntryUrl[] = []
  ctx.emit(ctx.webServer, 'webserver/entry-url', url, entries)
  const entryUrl = entries.find(entry => entry.open)?.url ?? entries[0]?.url ?? url
  nativeChannel.protect(entryUrl)
  await nativeChannel.send({
    type: 'ready',
    protocolVersion: NATIVE_PROTOCOL_VERSION,
    url,
    entryUrl,
    home: ctx.profileContext.home,
    pid: process.pid,
    dshVersion: ctx.profileContext.runtimeVersion ?? '',
    injections,
  })
}

if (import.meta.main) {
  main().catch((error: unknown) => { reportFatal(error) })
}
