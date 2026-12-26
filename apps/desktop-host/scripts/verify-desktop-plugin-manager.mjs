#!/usr/bin/env node
/**
 * Verify the host plugin manager inside the real Desktop profile with bundled
 * package-manager launcher facts and a scripted pnpm.
 *
 * Requires built artifacts (`pnpm run build:lib:host` and `pnpm run build:lib:client`),
 * because the profile loads its bundles from their package `lib/` outputs. The
 * script creates a temporary DSH_HOME and profile, bootstraps the Desktop
 * bundle list, runs install -> toggle -> update -> remove, an incompatible
 * install with exemption grant/revoke, a cancelled install, and enabling the
 * optional plugin-market bundle, then shuts the profile down and deletes the
 * temporary files. Exits non-zero on the first failed expectation.
 */

import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getDshRuntimeVersion, initProfile, loadLayeredEnv, loadProfileDirectory } from '@deepseek-ai/dsh-app-boot'
import { runProfile } from '@deepseek-ai/dsh/profile-boot'

const DESKTOP_BUNDLES = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-desktop-host']
const MARKET_BUNDLE = '@deepseek-ai/dsh-experimental-plugin-market-bundle'
const SAMPLE = '@dsh-fixture/sample-bundle'
const INCOMPATIBLE = '@dsh-fixture/incompatible-bundle'
const SLOW = '@dsh-fixture/slow-bundle'

const FAKE_PNPM_SOURCE = `// Scripted pnpm for the desktop-profile plugin-manager verification.
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const [command, ...rest] = process.argv.slice(2)
const cwd = process.cwd()
const manifestPath = join(cwd, 'package.json')
const readManifest = () => JSON.parse(readFileSync(manifestPath, 'utf8'))
const writeManifest = (value) => writeFileSync(manifestPath, JSON.stringify(value, undefined, 2) + '\\n')

const catalog = {
  '${SAMPLE}': {
    '1.0.0': { name: '${SAMPLE}', version: '1.0.0', description: 'Fixture bundle', dsh: { bundle: { patch: './cordis.patch.yml' } } },
    '2.0.0': { name: '${SAMPLE}', version: '2.0.0', description: 'Fixture bundle v2', dsh: { bundle: { patch: './cordis.patch.yml' } } },
  },
  '${INCOMPATIBLE}': {
    '1.0.0': { name: '${INCOMPATIBLE}', version: '1.0.0', description: 'Needs a newer runtime',
      engines: { dsh: '>=99.0.0' }, dsh: { bundle: { patch: './cordis.patch.yml' } } },
  },
  '${SLOW}': {
    '1.0.0': { name: '${SLOW}', version: '1.0.0', description: 'Slow fixture bundle', dsh: { bundle: { patch: './cordis.patch.yml' } } },
  },
}

function parseSpec(spec) {
  const at = spec.lastIndexOf('@')
  return at > 0 ? { name: spec.slice(0, at), version: spec.slice(at + 1) } : { name: spec, version: undefined }
}

function latest(name) {
  const versions = catalog[name]
  return versions === undefined ? undefined : versions[Object.keys(versions).sort().at(-1)]
}

function writeBundle(manifest, directory) {
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'package.json'), JSON.stringify(manifest, undefined, 2) + '\\n')
  writeFileSync(join(directory, 'cordis.patch.yml'), JSON.stringify([{ insert: [{
    id: manifest.name.replaceAll('/', '-').replaceAll('@', ''), name: './plugin.mjs',
  }] }]) + '\\n')
  writeFileSync(join(directory, 'plugin.mjs'), 'export function apply(ctx) { ctx.provide("fixturePlugins", true) }\\n')
}

if (command === 'config' && rest[0] === 'get' && rest[1] === 'registry') {
  console.log('https://registry.npmjs.org/')
  process.exit(0)
}

if (command === 'view') {
  const spec = rest[0]
  const fields = rest.slice(1)
  const { name, version } = parseSpec(spec)
  if (fields.includes('versions')) {
    const versions = catalog[name]
    if (versions === undefined) { console.error('ERR_PNPM_FETCH_404', spec); process.exit(1) }
    const list = Object.keys(versions)
    console.log(JSON.stringify({ name, versions: list, 'dist-tags': { latest: list.at(-1) } }))
    process.exit(0)
  }
  const manifest = version === undefined ? latest(name) : catalog[name]?.[version]
  if (manifest === undefined) { console.error('ERR_PNPM_FETCH_404', spec); process.exit(1) }
  console.log(JSON.stringify(manifest))
  process.exit(0)
}

if (command === 'add') {
  const spec = rest.find(value => !value.startsWith('-'))
  if (spec === undefined) { console.error('no spec'); process.exit(1) }
  const { name, version } = parseSpec(spec)
  if (name === '${SLOW}') {
    appendFileSync(join(cwd, '.plugin-manager', 'started.log'), spec + '\\n')
    console.log('waiting for registry')
    await new Promise(resolve => setTimeout(resolve, 30000))
  }
  const manifest = version === undefined ? latest(name) : catalog[name]?.[version]
  if (manifest === undefined) { console.error('ERR_PNPM_FETCH_404', spec); process.exit(1) }
  writeBundle(manifest, join(cwd, 'node_modules', name))
  const profile = readManifest()
  profile.dependencies = { ...profile.dependencies, [name]: rest.includes('--save-exact') ? manifest.version : '^' + manifest.version }
  writeManifest(profile)
  console.log('+ ' + name + ' ' + manifest.version)
  process.exit(0)
}

if (command === 'remove') {
  const name = rest.find(value => !value.startsWith('-'))
  rmSync(join(cwd, 'node_modules', name), { recursive: true, force: true })
  const profile = readManifest()
  if (profile.dependencies !== undefined) delete profile.dependencies[name]
  writeManifest(profile)
  console.log('- ' + name)
  process.exit(0)
}

console.log('unsupported', process.argv.slice(2).join(' '))
process.exit(0)
`

const home = mkdtempSync(join(tmpdir(), 'dsh-desktop-plugin-manager-'))
process.env.DSH_HOME = home
process.env.DSH_TELEMETRY_DISABLED = '1'
process.env.DSH_PERMISSION_MODE = 'danger-full-access'
process.env.DSH_CLIENT_VERSION = '0.0.0-verify'
process.env.DSH_DESKTOP_NODE_EXECUTABLE = process.execPath
process.env.ELECTRON_RUN_AS_NODE = '1'

let app
const passed = []
const check = (name, condition) => {
  assert.ok(condition, name)
  passed.push(name)
  console.log(`ok - ${name}`)
}
const step = async (name, fn) => {
  try {
    return await fn()
  } catch (error) {
    console.error(`not ok - ${name}`)
    throw error
  }
}

try {
  const dir = join(home, 'profiles', 'desktop')
  initProfile(dir, DESKTOP_BUNDLES)
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
  const installAnchor = join(repo, 'apps', 'cli', 'package.json')
  const profile = loadProfileDirectory('dsh', dir, installAnchor)
  const fakePnpm = join(home, 'fake-pnpm.mjs')
  writeFileSync(fakePnpm, FAKE_PNPM_SOURCE)
  mkdirSync(join(home, 'bin'), { recursive: true })
  const runtimeVersion = getDshRuntimeVersion()
  const manifest = () => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))

  app = await runProfile({
    environment: loadLayeredEnv('dsh'),
    profile: 'desktop',
    resolvedProfile: { profile, installAnchor },
    patchFiles: [],
    args: ['--no-open', '--host', '127.0.0.1', '--port', '0'],
    packageManager: {
      command: process.execPath,
      args: ['--expose-internals', fakePnpm],
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        DSH_DESKTOP_NODE_EXECUTABLE: process.execPath,
        PATH: `${join(home, 'bin')}:${process.env.PATH ?? ''}`,
      },
    },
  })
  const manager = app.ctx.get('pluginManager')
  check('desktop profile mounts plugin-manager', typeof manager === 'object')
  const row = async (name) => (await manager.listBundles({ names: [name] })).find(item => item.name === name)
  const desktopRows = await manager.listBundles()
  check('desktop bundle rows are enabled', DESKTOP_BUNDLES.every(name => desktopRows.find(item => item.name === name)?.enabled === true))
  const marketBefore = await row(MARKET_BUNDLE)
  check('plugin-market bundle is offered and off by default', marketBefore?.availability === 'installation' && marketBefore?.optional === true && marketBefore?.enabled === false)

  await step('install', async () => {
    const result = await manager.installBundle(`${SAMPLE}@1.0.0`)
    check('install applies the bundle', result.application === 'applied' && result.bundle === SAMPLE && result.version === '1.0.0')
    check('installed bundle is selected and active', manifest().dsh.profile.bundles.includes(SAMPLE) && (await row(SAMPLE))?.enabled === true && app.ctx.get('fixturePlugins') === true)
  })

  await step('enable', async () => {
    const disabled = await manager.setBundleEnabled(SAMPLE, false)
    check('bundle disable applies', disabled.changed === true && disabled.application === 'applied' && (await row(SAMPLE))?.enabled === false)
    const enabled = await manager.setBundleEnabled(SAMPLE, true)
    check('bundle enable applies', enabled.changed === true && enabled.application === 'applied' && (await row(SAMPLE))?.enabled === true)
  })

  await step('update', async () => {
    const result = await manager.updateBundle(SAMPLE, '2.0.0')
    check('update applies 2.0.0', result.from === '1.0.0' && result.to === '2.0.0' && result.step === 'install' && result.result?.application === 'applied' && result.result?.version === '2.0.0')
    check('updated bundle is installed at 2.0.0', manifest().dependencies[SAMPLE] === '2.0.0' && (await row(SAMPLE))?.version === '2.0.0')
  })

  await step('remove', async () => {
    const result = await manager.removeBundle(SAMPLE)
    check('remove applies', result.changed === true && result.application === 'applied')
    check('removed bundle leaves dependency and selection', manifest().dependencies?.[SAMPLE] === undefined && !manifest().dsh.profile.bundles.includes(SAMPLE))
  })

  await step('exemption', async () => {
    const refused = await manager.installBundle(INCOMPATIBLE)
    check('incompatible install is refused before pnpm', refused.changed === false && refused.application === 'failed' && refused.error?.code === 'incompatible-version' && refused.error?.incompatible?.[0]?.requirements?.['engines.dsh'] === '>=99.0.0')
    const noRisk = await manager.setVersionExemption(`${INCOMPATIBLE}@1.0.0`, runtimeVersion, true)
    check('exemption requires acceptRisk', noRisk.changed === false && noRisk.application === 'failed')
    const granted = await manager.setVersionExemption(`${INCOMPATIBLE}@1.0.0`, runtimeVersion, true, true)
    check('exemption grant applies', granted.changed === true && granted.application === 'applied')
    const listed = await manager.listVersionExemptions()
    check('exemption is recorded for this runtime version', listed.exemptions[`${INCOMPATIBLE}@1.0.0`]?.includes(runtimeVersion) === true)
    const installed = await manager.installBundle(INCOMPATIBLE)
    check('exempted incompatible bundle installs', installed.changed === true && installed.application === 'applied' && installed.bundle === INCOMPATIBLE)
    const revoked = await manager.setVersionExemption(`${INCOMPATIBLE}@1.0.0`, runtimeVersion, false)
    check('exemption revoke applies', revoked.changed === true && revoked.application === 'applied' && Object.keys((await manager.listVersionExemptions()).exemptions).length === 0)
  })

  await step('cancel', async () => {
    const phases = []
    const dispose = app.ctx.on('plugin-manager/install-state', frame => { phases.push(frame.phase) })
    const requestId = 'verify-cancel-1'
    const installing = manager.installBundle(SLOW, { requestId })
    const marker = join(dir, '.plugin-manager', 'started.log')
    const deadline = Date.now() + 15000
    while (!existsSync(marker) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100))
    check('scripted pnpm started the slow install', existsSync(marker))
    const cancelled = await manager.cancelInstall(requestId)
    const result = await installing
    dispose()
    check('cancelInstall answers cancelled and the install reports cancelled', cancelled.status === 'cancelled' && result.changed === false && result.application === 'cancelled')
    check('cancelled install leaves dependency and selection unchanged', manifest().dependencies?.[SLOW] === undefined && !manifest().dsh.profile.bundles.includes(SLOW))
    check('install-state announced installing and cancelling', phases.includes('installing') && phases.includes('cancelling'))
  })

  await step('plugin-market', async () => {
    const enabled = await manager.setBundleEnabled(MARKET_BUNDLE, true)
    check('plugin-market bundle enables in the desktop profile', enabled.changed === true && enabled.application === 'applied')
    check('plugin-market service mounts', typeof app.ctx.get('pluginMarket') === 'object')
  })

  console.log(`PASS ${passed.length} checks`)
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  if (app !== undefined) await app.shutdown.shutdown(0).catch(error => { console.error(error); process.exitCode = 1 })
  rmSync(home, { recursive: true, force: true })
}
