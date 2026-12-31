import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sanitizeFileName } from '../shared/format';

const PLAYLIST_DIR_NAME = 'localdrop-streams';
const activePlaylistPaths = new Map<string, string>();

export const NO_PLAYER_MESSAGE =
  'No media player on this device could open this stream. Try installing VLC media player and setting it as the default app for .m3u playlists.';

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
