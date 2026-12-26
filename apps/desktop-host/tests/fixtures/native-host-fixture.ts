/** Minimal source-plane Host exercising the native parent channel without workspace dependencies. */

import { NATIVE_PROTOCOL_VERSION, createNativeParentChannel } from '../../src/native-channel.ts'
import { DesktopAuthenticationEnd, receiveDesktopSecret } from '../../src/authentication.ts'

const mode = process.argv[2] ?? 'ready'
const channel = createNativeParentChannel()
const authentication = receiveDesktopSecret(channel)
let stopped = false
let ready = false

const stop = (): void => {
  if (stopped || !ready) return
  stopped = true
  void channel.send({ type: 'shutdown-complete' }).finally(() => { channel.dispose() })
}
channel.once('disconnect', () => {
  stopped = true
  channel.dispose()
})

void channel.send({ type: 'starting', runId: '00000000-0000-4000-8000-000000000001' })

try {
  const secret = await authentication.secret
  authentication.signal.throwIfAborted()
  channel.protect(secret)
  if (mode === 'noise') {
    console.log('dsh web: http://127.0.0.1:43210/?token=fixtureLaunchToken0123456789')
    console.log(`credential received: ${secret}`)
    console.log('loader banner: plugin mounted')
    process.stdout.write('partial stdout line without newline')
    process.stdout.write('\n')
  }
  if (mode === 'fatal-after-auth') throw new Error('fixture boot failure')
  if (mode === 'fatal') {
    console.log('dsh web: http://127.0.0.1:43210/?token=fatalLaunchToken0123456789')
    await channel.send({ type: 'fatal', message: 'fixture boot failure', diagnostic: 'Error: fixture boot failure' })
    channel.dispose()
    process.exitCode = 1
  } else {
    channel.on('message', (message: unknown) => {
      if (typeof message !== 'object' || message === null || !('type' in message)) return
      if (message.type === 'shutdown') stop()
    })
    ready = true
    const entryUrl = 'http://127.0.0.1:43210/?token=fixtureLaunchToken0123456789'
    channel.protect(entryUrl)
    await channel.send({
      type: 'ready',
      protocolVersion: NATIVE_PROTOCOL_VERSION,
      url: 'http://127.0.0.1:43210/',
      entryUrl,
      home: '/tmp/dsh-home',
      pid: process.pid,
      dshVersion: '0.0.0-fixture',
      injections: [],
    })
    if (mode === 'noise') console.log('post-ready log line')
  }
} catch (error) {
  if (error instanceof DesktopAuthenticationEnd) {
    if (error.kind === 'shutdown') await channel.send({ type: 'shutdown-complete' })
    channel.dispose()
  } else {
    await channel.send({
      type: 'fatal',
      message: error instanceof Error ? error.message : String(error),
      diagnostic: String(error),
    })
    channel.dispose()
    process.exitCode = 1
  }
}
