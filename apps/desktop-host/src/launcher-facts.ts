/** Package-manager launcher facts shared by the Desktop Host entry and the installed CLI. */

import { delimiter } from 'node:path'
import type { ProfilePnpmInvocation } from '@deepseek-ai/dsh-app-boot'

/** Paths and process facts that the Desktop Host and CLI supply to package operations. */
export interface DesktopPackageManagerFacts {
  /** Bundled pnpm entry (`pnpm.mjs`) executed by the Node runtime. */
  readonly pnpm: string
  /** Directory containing the `node` launcher prepended to PATH for package scripts. */
  readonly nodeBin: string
  /** Running Node executable: Electron's binary in Node mode, otherwise standalone Node. */
  readonly execPath: string
  /** Inherited PATH value; the launcher directory is prepended to it. */
  readonly path: string | undefined
}

/**
 * Whether Host arguments select the native parent channel.
 * @param args - Host arguments after the fixed runtime positions, as passed to `parseArgs`.
 * @returns True when `--native-channel` is present; Electron never passes it.
 */
export function isNativeHostArgs(args: readonly string[]): boolean {
  return args.includes('--native-channel')
}

/**
 * Build the package-manager invocation for the Desktop profile or CLI.
 * Electron runs its executable in Node mode with `ELECTRON_RUN_AS_NODE`; a native launch runs standalone Node,
 * so package subprocesses receive no Electron-only environment.
 * @param mode - Electron Node mode or native standalone Node.
 * @param facts - Bundled paths and the running Node executable and PATH.
 * @returns The package-manager command, arguments, and package-operation environment.
 */
export function desktopPackageManager(mode: 'electron' | 'native', facts: DesktopPackageManagerFacts): ProfilePnpmInvocation {
  const { pnpm, nodeBin, execPath, path } = facts
  return {
    command: execPath,
    args: ['--expose-internals', pnpm],
    env: {
      ...(mode === 'electron' ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      DSH_DESKTOP_NODE_EXECUTABLE: execPath,
      PATH: `${nodeBin}${delimiter}${path ?? ''}`,
    },
  }
}

/**
 * Package-manager invocation selected by the Host launch arguments.
 * @param args - Host arguments after the fixed runtime positions.
 * @param facts - Bundled paths and the running Node executable and PATH.
 * @returns Electron facts without `--native-channel`, native facts with it.
 */
export function hostPackageManager(args: readonly string[], facts: DesktopPackageManagerFacts): ProfilePnpmInvocation {
  return desktopPackageManager(isNativeHostArgs(args) ? 'native' : 'electron', facts)
}
