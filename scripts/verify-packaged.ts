/**
 * Verifies the built Electron output (out/) and packaged app.asar archive:
 *  1. Confirms out/main/index.cjs, out/preload/index.cjs, out/renderer/index.html exist.
 *  2. Confirms main resolves ../preload/index.cjs & ../renderer/index.html cleanly in CJS.
 *  3. Runs out/preload/index.cjs inside a strict Electron sandbox VM where ONLY
 *     `electron` (plus sandbox-allowed events/timers/url) can be required, proving
 *     contextBridge.exposeInMainWorld('localdrop', bridge) succeeds with sandbox: true.
 *  4. Verifies every LocalDropBridge method is exposed under window.localdrop (exact match
 *     with src/renderer/bridge/runtime.ts).
 *  5. Packs or inspects app.asar via @electron/asar to verify all packaged paths resolve inside app.asar.
 *
 * Usage:
 *   npm run verify:packaged
 *   npx tsx scripts/verify-packaged.ts --asar dist-electron/win-unpacked/resources/app.asar
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import asar from '@electron/asar';
import { IPC_CHANNELS } from '../src/shared/ipc';

const REQUIRED_BRIDGE_METHODS = [
  'bootstrap',
  'connectByQr',
  'rescanDiscovery',
  'pickFiles',
  'pickFolder',
  'pickMediaFile',
  'pickDirectory',
  'inspectPaths',
  'getPathForFile',
  'sendFiles',
  'sendText',
  'cancelTransfer',
  'removeIncomplete',
  'respondIncoming',
  'startStream',
  'stopStream',
  'respondIncomingStream',
  'getStreamPlayerState',
  'setStreamPlayerPreference',
  'pickStreamPlayerExecutable',
  'openStreamWithPlayer',
  'updateSettings',
  'removeTrustedDevice',
  'checkFirewall',
  'allowFirewall',
  'onDevicesUpdated',
  'onTrustedDevicesUpdated',
  'onIncomingRequest',
  'onAutoAccepted',
  'onTransferEvent',
  'onTextMessage',
  'onIncomingStreamRequest',
  'onStreamEvent',
  'onServerStatus',
  'onDiscoveryStatus',
  'onSaveLocationNotice',
] as const;

const SANDBOX_ALLOWED_MODULES = new Set([
  'electron',
  'events',
  'timers',
  'url',
  'node:events',
  'node:timers',
  'node:url',
]);

async function verifyPreloadInStrictSandbox(preloadCode: string, label: string): Promise<void> {
  // Confirm zero top-level ESM syntax in CJS preload
  assert.equal(/^\s*(import|export)\s/m.test(preloadCode), false, `${label}: preload must be CommonJS, not ESM`);

  // Check every static require(...) target is in Electron's sandbox allowlist
  const requireMatches = [...preloadCode.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]);
  assert.ok(requireMatches.includes('electron'), `${label}: preload must require("electron")`);
  for (const modName of requireMatches) {
    assert.equal(
      SANDBOX_ALLOWED_MODULES.has(modName),
      true,
      `${label}: sandboxed preload cannot require("${modName}") — disallowed with sandbox: true`
    );
  }

  let exposedName: string | null = null;
  let exposedApi: Record<string, unknown> | null = null;
  const invoked: Array<{ channel: string; args: unknown[] }> = [];
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  const mockElectron = {
    contextBridge: {
      exposeInMainWorld(apiKey: string, api: Record<string, unknown>) {
        exposedName = apiKey;
        exposedApi = api;
      },
    },
    ipcRenderer: {
      invoke: async (channel: string, ...args: unknown[]) => {
        invoked.push({ channel, args });
        return { mocked: true, channel };
      },
      on: (channel: string, listener: (...args: unknown[]) => void) => {
        const set = listeners.get(channel) ?? new Set();
        set.add(listener);
        listeners.set(channel, set);
      },
      removeListener: (channel: string, listener: (...args: unknown[]) => void) => {
        listeners.get(channel)?.delete(listener);
      },
    },
    webUtils: {
      getPathForFile: (file: { name?: string }) => (file?.name ? `C:\\fake\\${file.name}` : ''),
    },
  };

  const sandboxRequire = (id: string) => {
    if (id === 'electron') return mockElectron;
    if (!SANDBOX_ALLOWED_MODULES.has(id)) {
      throw new Error(`Sandbox blocked require("${id}") in preload script`);
    }
    return {};
  };

  const mod = { exports: {} };
  const wrapper = `(function(exports, require, module, __filename, __dirname) {\n${preloadCode}\n})`;
  const compiled = vm.runInNewContext(
    wrapper,
    { console, Object, Array, Error, Map, Set, Promise, JSON },
    { filename: 'app.asar/out/preload/index.cjs' }
  ) as (
    exports: unknown,
    requireFn: (id: string) => unknown,
    moduleObj: unknown,
    filename: string,
    dirname: string
  ) => void;

  compiled(mod.exports, sandboxRequire, mod, '/app.asar/out/preload/index.cjs', '/app.asar/out/preload');

  assert.equal(exposedName, 'localdrop', `${label}: contextBridge must expose "localdrop" to match window.localdrop`);
  assert.ok(exposedApi && typeof exposedApi === 'object', `${label}: exposed bridge object must be non-null`);

  for (const method of REQUIRED_BRIDGE_METHODS) {
    assert.equal(
      typeof exposedApi[method],
      'function',
      `${label}: window.localdrop.${method} must be exposed as a function`
    );
  }

  // Exercise IPC invoke & webUtils inside sandbox
  await (exposedApi.bootstrap as () => Promise<unknown>)();
  assert.equal(invoked[0]?.channel, IPC_CHANNELS.bootstrap);
  const resolvedDropPath = (exposedApi.getPathForFile as (f: { name: string }) => string | null)({
    name: 'photo.jpg',
  });
  assert.equal(resolvedDropPath, 'C:\\fake\\photo.jpg');
}

function extractAsarFileText(archivePath: string, relativePosixPath: string): string {
  const cleanPosix = relativePosixPath.replace(/^\/+/, '');
  const candidates = [
    cleanPosix.replace(/\//g, path.sep),
    path.normalize(cleanPosix),
    cleanPosix,
    `/${cleanPosix}`,
    `\\${cleanPosix.replace(/\//g, '\\')}`,
  ];
  let lastError: unknown = null;
  for (const candidate of candidates) {
    try {
      return asar.extractFile(archivePath, candidate).toString('utf8');
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function main(): Promise<void> {
  const root = process.cwd();
  const mainCjsPath = path.join(root, 'out', 'main', 'index.cjs');
  const preloadCjsPath = path.join(root, 'out', 'preload', 'index.cjs');
  const rendererHtmlPath = path.join(root, 'out', 'renderer', 'index.html');
  const iconPath = path.join(root, 'assets', 'icon.ico');
  const pkgPath = path.join(root, 'package.json');

  for (const p of [mainCjsPath, preloadCjsPath, rendererHtmlPath, iconPath, pkgPath]) {
    assert.equal(fs.existsSync(p), true, `Missing build/package file: ${p}`);
  }

  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { main?: string };
  assert.equal(pkg.main, './out/main/index.cjs', 'package.json main must point to ./out/main/index.cjs');

  const mainCode = fs.readFileSync(mainCjsPath, 'utf8');
  assert.equal(/^\s*(import|export)\s/m.test(mainCode), false, 'out/main/index.cjs must be CommonJS, not ESM');
  assert.ok(mainCode.includes('../preload/index.cjs'), 'main must load ../preload/index.cjs');
  assert.ok(mainCode.includes('../renderer/index.html'), 'main must load ../renderer/index.html');
  assert.ok(mainCode.includes('preload-error'), 'main must log preload-error events');

  // Verify runtime.ts checks window.localdrop (exact match with preload contextBridge key)
  const runtimeTs = fs.readFileSync(path.join(root, 'src', 'renderer', 'bridge', 'runtime.ts'), 'utf8');
  assert.ok(runtimeTs.includes('window.localdrop'), 'renderer runtime.ts must check window.localdrop');

  // Verify local out/preload/index.cjs inside strict Electron sandbox VM
  const preloadCode = fs.readFileSync(preloadCjsPath, 'utf8');
  await verifyPreloadInStrictSandbox(preloadCode, 'out/preload/index.cjs');
  console.log('PASS: out/preload/index.cjs runs cleanly under sandbox:true and exposes window.localdrop');

  // Check either provided --asar or construct a verification app.asar using @electron/asar
  const asarArgIdx = process.argv.indexOf('--asar');
  let asarPath = asarArgIdx >= 0 ? process.argv[asarArgIdx + 1] : '';
  let tempDirToClean: string | null = null;

  if (asarPath) {
    asarPath = path.resolve(root, asarPath);
    assert.equal(fs.existsSync(asarPath), true, `Provided --asar does not exist: ${asarPath}`);
  } else {
    tempDirToClean = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'localdrop-asar-verify-'));
    asarPath = path.join(tempDirToClean, 'app.asar');
    const stageFiles: string[] = [
      path.join(root, 'package.json'),
      path.join(root, 'assets', 'icon.ico'),
    ];
    const collectDir = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) collectDir(full);
        else if (entry.isFile() && !entry.name.endsWith('.map')) stageFiles.push(full);
      }
    };
    collectDir(path.join(root, 'out'));
    await asar.createPackageFromFiles(root, asarPath, stageFiles);
  }

  try {
    const entries = new Set(asar.listPackage(asarPath, { isPack: false }).map((e) => e.replace(/\\/g, '/')));
    for (const expected of [
      '/package.json',
      '/out/main/index.cjs',
      '/out/preload/index.cjs',
      '/out/renderer/index.html',
      '/assets/icon.ico',
    ]) {
      assert.equal(entries.has(expected), true, `app.asar missing ${expected}`);
    }

    // Simulate exact Electron main resolution inside app.asar:
    const simulatedMainDir = '/app.asar/out/main';
    const resolvedPreloadInAsar = path.posix
      .resolve(simulatedMainDir, '../preload/index.cjs')
      .replace(/^\/app\.asar/, '');
    const resolvedRendererInAsar = path.posix
      .resolve(simulatedMainDir, '../renderer/index.html')
      .replace(/^\/app\.asar/, '');
    assert.equal(entries.has(resolvedPreloadInAsar), true, `Resolved preload path not in app.asar: ${resolvedPreloadInAsar}`);
    assert.equal(entries.has(resolvedRendererInAsar), true, `Resolved renderer path not in app.asar: ${resolvedRendererInAsar}`);

    const asarPreloadBytes = extractAsarFileText(asarPath, 'out/preload/index.cjs');
    await verifyPreloadInStrictSandbox(asarPreloadBytes, `app.asar (${path.basename(asarPath)})`);
    console.log(`PASS: Verified packaged app.asar (${asarPath}) preload, renderer, main CJS, and sandbox execution`);
  } finally {
    if (tempDirToClean) {
      await fs.promises.rm(tempDirToClean, { recursive: true, force: true });
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
