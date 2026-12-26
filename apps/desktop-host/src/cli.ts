/** Public dsh commands using the immutable runtime carried by the Desktop installation. */

import { basename, dirname, join, resolve } from 'node:path'
import { runCli } from '@deepseek-ai/dsh/lib/bin.js'
import { desktopPackageManager } from './launcher-facts.ts'

/**
 * Locate the archive containing a packaged runtime.
 * @param runtimeDir - Prepared or ASAR-contained runtime directory.
 * @returns Parent archive path, or undefined for a prepared directory.
 */
export function runtimeArchivePath(runtimeDir: string): string | undefined {
  const parent = dirname(runtimeDir)
  return basename(parent) === 'app.asar' ? parent : undefined
}

/**
 * Run the ordinary CLI with Desktop's bundled package manager and reserved-profile plugin access.
 * @param supportDir - Physical Desktop runtime directory containing the primary-runtime payload and Node launchers.
 * @returns Completion of the selected CLI command; profile plugins own their process lifetime.
 */
export async function runDesktopCli(supportDir: string): Promise<void> {
  // The Electron CLI launcher sets the selector; process.versions covers launches that enter Electron's Node mode directly.
  const electron = process.versions.electron !== undefined || process.env.ELECTRON_RUN_AS_NODE === '1'
  const mode = electron ? 'electron' : 'native'
  await runCli({
    manageDesktopProfile: true,
    packageManager: desktopPackageManager(mode, {
      pnpm: join(supportDir, 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs'),
      nodeBin: join(supportDir, 'bin'),
      execPath: process.execPath,
      path: process.env.PATH,
    }),
  })
}

if (import.meta.main) {
  if (process.platform === 'win32') {
    const { installWindowsCliSignals } = await import('./windows-cli-signals.ts')
    await installWindowsCliSignals()
  }
  const runtimeDir = resolve(import.meta.dirname, '../../../..')
  await runDesktopCli(join(dirname(runtimeArchivePath(runtimeDir) ?? runtimeDir), 'runtime'))
}
