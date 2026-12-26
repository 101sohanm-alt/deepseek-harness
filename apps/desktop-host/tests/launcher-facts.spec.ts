/** Package-manager launcher facts for Electron Node mode and native standalone Node. */

import { delimiter } from 'node:path'
import { expect, it } from 'vitest'
import { desktopPackageManager, hostPackageManager, isNativeHostArgs } from '../src/launcher-facts.ts'

const facts = {
  pnpm: '/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs',
  nodeBin: '/runtime/bin',
  execPath: '/runtime/primary-runtime/dependencies/node/bin/node',
  path: '/usr/local/bin:/usr/bin:/bin',
}

const command = {
  command: facts.execPath,
  args: ['--expose-internals', facts.pnpm],
}

it('launches bundled pnpm through Electron in Electron Node mode', () => {
  expect(desktopPackageManager('electron', facts)).toEqual({
    ...command,
    env: {
      ELECTRON_RUN_AS_NODE: '1',
      DSH_DESKTOP_NODE_EXECUTABLE: facts.execPath,
      PATH: `${facts.nodeBin}${delimiter}${facts.path}`,
    },
  })
})

it('launches bundled pnpm through standalone Node without the Electron-only selector in native mode', () => {
  const invocation = desktopPackageManager('native', facts)
  expect(invocation).toEqual({
    ...command,
    env: {
      DSH_DESKTOP_NODE_EXECUTABLE: facts.execPath,
      PATH: `${facts.nodeBin}${delimiter}${facts.path}`,
    },
  })
  expect(invocation.env).not.toHaveProperty('ELECTRON_RUN_AS_NODE')
})

it.each([
  { args: ['/runtime/pnpm.mjs', '/runtime/bin'], mode: 'electron' as const },
  { args: ['/runtime/pnpm.mjs', '/runtime/bin', '--native-channel'], mode: 'native' as const },
])('selects $mode package-manager facts for host argv $args', ({ args, mode }) => {
  expect(isNativeHostArgs(args)).toBe(mode === 'native')
  expect(hostPackageManager(args, facts)).toEqual(desktopPackageManager(mode, facts))
})

it('leaves the inherited PATH empty when PATH is absent', () => {
  expect(desktopPackageManager('native', { ...facts, path: undefined }).env.PATH).toBe(`${facts.nodeBin}${delimiter}`)
})
