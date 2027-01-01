import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import type { StreamOpenResult, StreamPlayerOption, StreamPlayerPreference, StreamPlayerState } from '../shared/protocol';
import { sanitizeFileName } from '../shared/format';

const PLAYLIST_DIR_NAME = 'localdrop-streams';
const activePlaylistPaths = new Map<string, string>();

export const SYSTEM_PLAYER_ID = 'system';
export const CUSTOM_PLAYER_ID = 'custom';

export const NO_PLAYER_MESSAGE =
  'No media player on this device could open this stream. Try installing VLC media player and setting it as the default app for .m3u playlists.';

export const MISSING_PLAYER_MESSAGE =
  'The selected media player could not be found on this PC. Choose another player.';

interface StreamPlayerDefinition {
  id: string;
  name: string;
  executableNames: string[];
  relativeDirs: string[][];
}

export const STREAM_PLAYER_DEFINITIONS: readonly StreamPlayerDefinition[] = [
  {
    id: 'vlc',
    name: 'VLC media player',
    executableNames: ['vlc.exe'],
    relativeDirs: [['VideoLAN', 'VLC']],
  },
  {
    id: 'mpv',
    name: 'MPV',
    executableNames: ['mpv.exe'],
    relativeDirs: [['mpv'], ['MPV']],
  },
  {
    id: 'mpc-hc',
    name: 'MPC-HC',
    executableNames: ['mpc-hc64.exe', 'mpc-hc.exe', 'mpchc64.exe', 'mpchc_x64.exe', 'mpchc.exe'],
    relativeDirs: [['MPC-HC']],
  },
  {
    id: 'potplayer',
    name: 'PotPlayer',
    executableNames: ['PotPlayerMini64.exe', 'PotPlayerMini.exe', 'PotPlayer64.exe', 'PotPlayer.exe'],
    relativeDirs: [['DAUM', 'PotPlayer'], ['PotPlayer']],
  },
];

export interface DetectStreamPlayersOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  fileExists?: (filePath: string) => boolean;
}

export interface StreamPlayerPrefs {
  preference: StreamPlayerPreference;
  customPath?: string;
}

function getEnvValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (typeof env[name] === 'string') return env[name];
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower && typeof env[key] === 'string') return env[key];
  }
  return undefined;
}

function defaultFileExists(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Finds installed media players from standard Windows install locations and PATH.
 * Pure/parameterized so detection can be unit-tested without spawning anything.
 */
export function detectInstalledStreamPlayers(
  options: DetectStreamPlayersOptions = {}
): StreamPlayerOption[] {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return [];

  const env = options.env ?? process.env;
  const fileExists = options.fileExists ?? defaultFileExists;
  const join = path.win32.join;
  const found: StreamPlayerOption[] = [];

  const baseDirs: string[] = [];
  for (const envName of ['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']) {
    const value = getEnvValue(env, envName);
    if (value) baseDirs.push(value);
  }
  const localAppData = getEnvValue(env, 'LOCALAPPDATA');
  if (localAppData) baseDirs.push(join(localAppData, 'Programs'));

  const pathDirs = (getEnvValue(env, 'PATH') ?? '')
    .split(';')
    .map((dir) => dir.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);

  for (const definition of STREAM_PLAYER_DEFINITIONS) {
    let executablePath: string | undefined;
    for (const baseDir of baseDirs) {
      for (const relativeDir of definition.relativeDirs) {
        for (const executableName of definition.executableNames) {
          const candidate = join(baseDir, ...relativeDir, executableName);
          if (fileExists(candidate)) {
            executablePath = candidate;
            break;
          }
        }
        if (executablePath) break;
      }
      if (executablePath) break;
    }
    if (!executablePath) {
      for (const pathDir of pathDirs) {
        for (const executableName of definition.executableNames) {
          const candidate = join(pathDir, executableName);
          if (fileExists(candidate)) {
            executablePath = candidate;
            break;
          }
        }
        if (executablePath) break;
      }
    }
    if (executablePath) {
      found.push({
        id: definition.id,
        name: definition.name,
        kind: 'detected',
        path: executablePath,
        available: true,
      });
    }
  }

  return found;
}

export function isValidCustomPlayerPath(candidate: unknown): candidate is string {
  if (typeof candidate !== 'string') return false;
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.length > 1024 || trimmed.includes('\0')) return false;
  if (!path.isAbsolute(trimmed)) return false;
  if (process.platform === 'win32' && path.extname(trimmed).toLowerCase() !== '.exe') return false;
  try {
    return fs.statSync(trimmed).isFile();
  } catch {
    return false;
  }
}

function customPlayerName(customPath: string): string {
  return path.basename(customPath) || 'Custom program';
}

export function buildStreamPlayerState(
  prefs: StreamPlayerPrefs,
  options: DetectStreamPlayersOptions = {}
): StreamPlayerState {
  const detected = detectInstalledStreamPlayers(options);
  const players: StreamPlayerOption[] = [
    { id: SYSTEM_PLAYER_ID, name: 'System default', kind: 'system', available: true },
    ...detected,
  ];

  if (prefs.customPath) {
    players.push({
      id: CUSTOM_PLAYER_ID,
      name: customPlayerName(prefs.customPath),
      kind: 'custom',
      path: prefs.customPath,
      available: isValidCustomPlayerPath(prefs.customPath),
    });
  }

  const knownIds = new Set(players.map((player) => player.id));
  let preference: StreamPlayerPreference = prefs.preference || SYSTEM_PLAYER_ID;
  if (!knownIds.has(preference)) {
    if (preference === CUSTOM_PLAYER_ID) {
      players.push({
        id: CUSTOM_PLAYER_ID,
        name: 'Custom program (not found)',
        kind: 'custom',
        path: prefs.customPath,
        available: false,
      });
    } else {
      const definition = STREAM_PLAYER_DEFINITIONS.find((item) => item.id === preference);
      if (definition) {
        players.push({
          id: definition.id,
          name: `${definition.name} (not found)`,
          kind: 'detected',
          available: false,
        });
      } else {
        preference = SYSTEM_PLAYER_ID;
      }
    }
  }

  return { preference, players };
}

export interface ResolveStreamPlayerOptions extends DetectStreamPlayersOptions {
  isValidCustomPath?: (candidate: string) => boolean;
}

export interface ResolvedStreamPlayer {
  kind: 'system' | 'detected' | 'custom';
  path?: string;
  error?: string;
}

export function resolveStreamPlayer(
  preference: string,
  prefs: StreamPlayerPrefs,
  options: ResolveStreamPlayerOptions = {}
): ResolvedStreamPlayer {
  if (!preference || preference === SYSTEM_PLAYER_ID) {
    return { kind: 'system' };
  }

  if (preference === CUSTOM_PLAYER_ID) {
    const customPath = prefs.customPath;
    const validate = options.isValidCustomPath ?? isValidCustomPlayerPath;
    if (customPath && validate(customPath)) {
      return { kind: 'custom', path: customPath };
    }
    return { kind: 'custom', error: MISSING_PLAYER_MESSAGE };
  }

  const definition = STREAM_PLAYER_DEFINITIONS.find((item) => item.id === preference);
  if (!definition) {
    return { kind: 'detected', error: 'Unknown media player. Choose another player.' };
  }

  const detected = detectInstalledStreamPlayers(options);
  const match = detected.find((player) => player.id === preference);
  if (match?.path) return { kind: 'detected', path: match.path };

  return {
    kind: 'detected',
    error: `${definition.name} could not be found on this PC. Choose another player.`,
  };
}

/**
 * Validates that a URL is a localdrop LAN HTTP stream URL (never file:// or arbitrary hosts).
 */
export function isLocalDropStreamUrl(rawUrl: string, expectedStreamId?: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:') return false;
  const host = parsed.hostname;
  const isIpv4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(host);
  if (!isIpv4 && host !== 'localhost') return false;
  const pathMatch = /^\/stream\/([a-zA-Z0-9_-]+)\/([^/]+)$/.exec(parsed.pathname);
  if (!pathMatch) return false;
  if (expectedStreamId && pathMatch[1] !== expectedStreamId) return false;
  const key = parsed.searchParams.get('key');
  return Boolean(key && key.length >= 8 && key.length <= 256);
}

export type SpawnLike = typeof nodeSpawn;

export interface LaunchPlayerOptions {
  spawnImpl?: SpawnLike;
  startupTimeoutMs?: number;
  isValidPath?: (candidate: string) => boolean;
}

function describeSpawnError(playerPath: string, err: unknown): string {
  const name = customPlayerName(playerPath);
  const detail = err instanceof Error ? err.message : String(err ?? '');
  return detail
    ? `${name} failed to launch (${detail}). Choose another player.`
    : `${name} failed to launch. Choose another player.`;
}

/**
 * Launches a chosen player executable with the stream URL as a separate argument.
 * Uses spawn with shell: false so the URL can never be interpreted by a command shell.
 */
export async function launchPlayerWithUrl(
  executablePath: string,
  streamUrl: string,
  options: LaunchPlayerOptions = {}
): Promise<StreamOpenResult> {
  const validate = options.isValidPath ?? isValidCustomPlayerPath;
  if (!validate(executablePath)) {
    return { opened: false, error: MISSING_PLAYER_MESSAGE };
  }

  let parsed: URL;
  try {
    parsed = new URL(streamUrl);
  } catch {
    return { opened: false, error: 'Invalid stream URL.' };
  }
  if (parsed.protocol !== 'http:' || /[\r\n]/.test(streamUrl)) {
    return { opened: false, error: 'Invalid stream URL.' };
  }

  const spawnImpl = options.spawnImpl ?? nodeSpawn;
  const startupTimeoutMs = options.startupTimeoutMs ?? 450;

  let child: ReturnType<SpawnLike>;
  try {
    child = spawnImpl(executablePath, [streamUrl], {
      shell: false,
      stdio: 'ignore',
      windowsHide: false,
    });
  } catch (err) {
    return { opened: false, error: describeSpawnError(executablePath, err) };
  }

  return new Promise<StreamOpenResult>((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (result: StreamOpenResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    child.once('error', (err) => {
      finish({ opened: false, error: describeSpawnError(executablePath, err) });
    });

    child.once('spawn', () => {
      timer = setTimeout(() => {
        try {
          child.unref?.();
        } catch {
          // Ignore unref failures on mocks
        }
        finish({ opened: true });
      }, startupTimeoutMs);
      timer.unref?.();

      child.once('exit', (code) => {
        if (code === 0 || code === null) {
          finish({ opened: true });
        } else {
          finish({
            opened: false,
            error: `${customPlayerName(executablePath)} exited with code ${code}. Choose another player.`,
          });
        }
      });
    });
  });
}

/**
 * Formats a minimal M3U playlist containing a single LAN HTTP stream URL.
 */
export function buildM3uContent(streamUrl: string, fileName: string): string {
  const safeTitle = fileName.replace(/[\r\n]+/g, ' ').trim() || 'LocalDrop Stream';
  return `#EXTM3U\n#EXTINF:-1,${safeTitle}\n${streamUrl}\n`;
}

/**
 * Writes a temporary .m3u file pointing at the sender's LAN stream URL.
 * Pure Node helper (no Electron dependency) so it can be unit-tested directly.
 */
export async function createTempM3uPlaylist(
  streamUrl: string,
  fileName: string,
  streamId: string,
  baseTempDir = os.tmpdir()
): Promise<string> {
  let parsed: URL;
  try {
    parsed = new URL(streamUrl);
  } catch {
    throw new Error('Invalid stream URL.');
  }
  if (parsed.protocol !== 'http:') {
    throw new Error('Stream URL must use HTTP.');
  }

  const safeId = sanitizeFileName(streamId);
  const dir = path.join(baseTempDir, PLAYLIST_DIR_NAME);
  await fs.promises.mkdir(dir, { recursive: true });
  const m3uPath = path.join(dir, `${safeId}.m3u`);
  await fs.promises.writeFile(m3uPath, buildM3uContent(streamUrl, fileName), 'utf8');
  activePlaylistPaths.set(streamId, m3uPath);
  return m3uPath;
}

/**
 * Removes the temporary .m3u file associated with a stream.
 */
export async function cleanupStreamPlaylist(streamId: string): Promise<void> {
  const filePath = activePlaylistPaths.get(streamId);
  if (!filePath) return;
  activePlaylistPaths.delete(streamId);
  await fs.promises.unlink(filePath).catch(() => {});
}

/**
 * Removes all temporary .m3u files created during this app session.
 */
export async function cleanupAllStreamPlaylists(): Promise<void> {
  const entries = Array.from(activePlaylistPaths.keys());
  await Promise.all(entries.map((id) => cleanupStreamPlaylist(id)));
}
