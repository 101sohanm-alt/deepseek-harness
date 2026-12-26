# Host plugin manager in the Desktop profile

Status: host-side behavior verified 2026-12-24 with `apps/desktop-host/scripts/verify-desktop-plugin-manager.mjs` (23 checks). Scope: the Node Desktop host (`apps/desktop-host`, `packages/boot/plugin-manager`); the Rune app and packaging are owned elsewhere (see [Remaining Rune-side wiring](#remaining-rune-side-wiring)).

## Desktop profile bundles

`apps/desktop/src/project-manager.ts` defines `DESKTOP_BUNDLES = [...WEB_PROFILE.bundles, DESKTOP_HOST_PACKAGE]`, so an initialized Desktop profile lists `@deepseek-ai/dsh-base`, `@deepseek-ai/dsh-web-app`, and `@deepseek-ai/dsh-desktop-host` in `dsh.profile.bundles`. The host entry (`apps/desktop-host/src/index.ts`) loads the existing profile directory and passes it to `runProfile({ profile: 'desktop', resolvedProfile })`; it does not create a missing profile itself. A Rune dev launch must therefore point `DSH_DESKTOP_PROJECT_DIR` at a directory whose `package.json` carries that bundle list (or the app must initialize it, as Electron's `DesktopProjectManager` does).

## Plugin manager and market availability

`packages/bundle/base/cordis.patch.yml` mounts `plugin-manager` with `disabled: !!js "!ctx.get('profileContext')"`, so the Desktop profile (which always provides `profileContext`) enables it; neither `dsh-web-app` nor the `dsh-desktop-host` patch disables or overrides it. `listBundles()` in a booted Desktop profile lists the three startup bundles as enabled, plus the optional bundle `@deepseek-ai/dsh-experimental-plugin-market-bundle` with `availability: 'installation'`, `optional: true`, and `enabled: false`. Enabling that bundle through `setBundleEnabled` applies live and mounts the `pluginMarket` service; it is not selected by default in any shipped profile.

## Launcher facts

The native launch contract (`apps/desktop-rune/docs/phase0-host-launcher.md`) is `<node> <entry> <runtimeDir> <projectDir> <primaryRuntime> [pnpm] [nodeBin] --native-channel`. When the `pnpm` positional is present, the Host builds `runProfile`'s `packageManager` facts through `apps/desktop-host/src/launcher-facts.ts`: `command: process.execPath`, `args: ['--expose-internals', pnpm]`, and `env: { DSH_DESKTOP_NODE_EXECUTABLE: process.execPath, PATH: '<nodeBin>:<PATH>' }`, plus `ELECTRON_RUN_AS_NODE: '1'` only in Electron mode (no `--native-channel`; Electron's `process.execPath` is the Electron binary). A native launch (`--native-channel`, standalone Node) omits `ELECTRON_RUN_AS_NODE`; the command is the bundled Node executable and package scripts resolve `node` through the supplied `nodeBin` launcher (`runtime/bin/node` in Rune sets `DSH_DESKTOP_NODE_EXECUTABLE` itself). The installed CLI (`apps/desktop-host/src/cli.ts`) builds the same facts from `process.execPath`, the support runtime's `pnpm.mjs`, and `runtime/bin`; it selects Electron mode only when running in Electron (`process.versions.electron` or the launcher's `ELECTRON_RUN_AS_NODE=1`). `runProfile` puts the facts on `profileContext.packageManager`; `PluginManager` uses them ahead of its `pnpmCommand` config and applies the `env` only to package subprocesses (registry reads, `pnpm view`, add/remove). Electron's `runtimeResources()` supplies the packaged paths `runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs` and `runtime/bin` (development: `apps/desktop/node_modules/pnpm/bin/pnpm.mjs` and `apps/desktop/scripts/node-bin`). The Rune supervisor's `NativeLaunch.package_manager` already emits the same two positionals, but `apps/desktop-rune/apps/desktop/src/rune_ui/mod.rs:152` still passes `package_manager: None`, so without that Rune-side change a packaged launch falls back to `pnpm` on `PATH` or the `pnpmCommand` setting. The host deliberately does not infer bundled paths when the positionals are absent.

## Verification

Build artifacts are required because the profile loads bundles from package `lib/` outputs:

```
pnpm run build:lib:host
pnpm run build:lib:client
node apps/desktop-host/scripts/verify-desktop-plugin-manager.mjs
```

The script creates a temporary `DSH_HOME`, initializes the Desktop profile with the three bundles, starts a fake pnpm through the same launcher-fact `packageManager` wiring, and boots the real profile with `runProfile`. It asserts: Desktop rows enabled; market bundle offered and off; install `@dsh-fixture/sample-bundle@1.0.0` selected and active; bundle disable/enable; update to `2.0.0`; remove restores dependency and selection; incompatible install refused with `incompatible-version` and `engines.dsh`; exemption rejects without `acceptRisk`, grants with it, records the running DSH version, lets the exempted bundle install, and revokes cleanly; a slow install cancelled mid-run answers `cancelled` with install-state `installing`/`cancelling` and leaves files restored; enabling the plugin-market bundle mounts `pluginMarket`. It shuts the profile down and removes the temporary home.

Observed run (2026-12-24, Node v24.23.0, macOS 12.7.6): `PASS 23 checks`, exit 0, after a boot of about 10 s. The only unrelated noise is the existing `cua-macos` Swift 6.0 vs 5.7.1 warning on stderr; the profile still reaches ready. No network access is used.

## Remaining Rune-side wiring

Pass the bundled paths through `NativeLaunch.package_manager` in the Rune launcher (`apps/desktop-rune/apps/desktop/src/rune_ui/mod.rs`) for packaged and dev launches, and ensure the Rune app initializes `$DSH_HOME/profiles/desktop` with `@deepseek-ai/dsh-base`, `@deepseek-ai/dsh-web-app`, and `@deepseek-ai/dsh-desktop-host` before starting the host. The host-side launcher facts now support standalone Node (see [Launcher facts](#launcher-facts)); the Rune-side item remains open.
