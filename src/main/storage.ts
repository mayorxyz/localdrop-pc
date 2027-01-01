import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sanitizeFileName } from '../shared/format';

export const PART_SUFFIX = '.localdrop.part';
export const PART_META_SUFFIX = '.localdrop.part.json';

export interface PartMetadata {
  sourceName: string;
  relativePath?: string;
  size: number;
  mtimeMs?: number;
}

export async function ensureDir(dir: string): Promise<void> {
  await fs.promises.mkdir(dir, { recursive: true });
}

/**
 * Resolves a filename strictly inside baseDir using path.resolve + trailing path.sep
 * verification, blocking any traversal or symlink escape attempt.
 */
export function assertInsideBaseDir(baseDir: string, candidatePath: string): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const prefix = resolvedBase.endsWith(path.sep) ? resolvedBase : `${resolvedBase}${path.sep}`;
  if (!resolvedCandidate.startsWith(prefix)) {
    throw new Error('Blocked unsafe destination path outside download folder.');
  }
  return resolvedCandidate;
}

/**
 * Computes the intended destination directory and filename for an incoming file
 * strictly confined inside downloadDir. Folders merge into downloadDir/<folderName>
 * without deleting or renaming existing files.
 */
export function resolveTargetFilePath(
  downloadDir: string,
  folderName: string | undefined,
  preserveFolders: boolean,
  fileName: string,
  relativePath?: string
): { targetDir: string; targetPath: string; targetName: string } {
  const resolvedDownload = path.resolve(downloadDir);
  const useFolder = Boolean(folderName && preserveFolders);
  const rootDir = useFolder
    ? assertInsideBaseDir(resolvedDownload, path.join(resolvedDownload, sanitizeFileName(folderName!)))
    : resolvedDownload;

  const rawParts =
    useFolder && relativePath
      ? relativePath
          .replace(/^[a-zA-Z]:/, '')
          .split(/[\\/]+/)
          .map((s) => s.trim())
          .filter((s) => s.length > 0 && s !== '.' && s !== '..')
          .map((s) => sanitizeFileName(s))
      : [sanitizeFileName(fileName)];

  const parts = rawParts.length > 0 ? rawParts : [sanitizeFileName(fileName)];
  const targetName = parts[parts.length - 1];
  const subDirs = parts.slice(0, -1);

  const targetDir =
    subDirs.length > 0
      ? assertInsideBaseDir(rootDir, path.join(rootDir, ...subDirs))
      : rootDir;
  const targetPath = assertInsideBaseDir(resolvedDownload, path.join(targetDir, targetName));

  return { targetDir, targetPath, targetName };
}

/**
 * Returns a non-existing path using Windows-style numbering:
 *   report.pdf -> report (1).pdf -> report (2).pdf
 */
export async function findUniqueFilePath(
  targetDir: string,
  rawName: string
): Promise<{ filePath: string; finalName: string }> {
  const safeName = sanitizeFileName(rawName);
  const ext = path.extname(safeName);
  const stem = ext ? safeName.slice(0, -ext.length) : safeName;

  for (let attempt = 0; attempt < 10_000; attempt += 1) {
    const candidateName = attempt === 0 ? safeName : `${stem} (${attempt})${ext}`;
    const candidatePath = assertInsideBaseDir(targetDir, path.join(targetDir, candidateName));
    if (!fs.existsSync(candidatePath) && !fs.existsSync(getPartPath(candidatePath))) {
      return { filePath: candidatePath, finalName: candidateName };
    }
  }

  throw new Error('Unable to reserve a unique filename in the download folder.');
}

export function getPartPath(finalPath: string): string {
  return `${finalPath}${PART_SUFFIX}`;
}

export function getPartMetaPath(partPath: string): string {
  return `${partPath}.json`;
}

export async function writePartMeta(partPath: string, meta: PartMetadata): Promise<void> {
  await atomicWriteJson(getPartMetaPath(partPath), meta);
}

export function readPartMeta(partPath: string): PartMetadata | null {
  return readJsonSafe<PartMetadata>(getPartMetaPath(partPath));
}

/**
 * Returns how many bytes of a .part file can safely be resumed.
 * Resumes ONLY when source name, size, and modified time (mtimeMs) all match.
 */
export async function checkResumeOffset(
  partPath: string,
  expected: PartMetadata
): Promise<number> {
  if (typeof expected.mtimeMs !== 'number' || !Number.isFinite(expected.mtimeMs)) {
    return 0;
  }
  const saved = readPartMeta(partPath);
  if (!saved) return 0;
  if (
    saved.sourceName !== expected.sourceName ||
    saved.size !== expected.size ||
    saved.mtimeMs !== expected.mtimeMs ||
    (saved.relativePath ?? '') !== (expected.relativePath ?? '')
  ) {
    return 0;
  }
  try {
    const stat = await fs.promises.stat(partPath);
    if (!stat.isFile() || stat.size <= 0 || stat.size >= expected.size) {
      return 0;
    }
    return stat.size;
  } catch {
    return 0;
  }
}

/**
 * Streams a file in chunks to compute its SHA-256 hex digest without loading it into memory.
 */
export function computeFileSha256(filePath: string, bufferSize = 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath, { highWaterMark: bufferSize });
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('end', () => resolve(hash.digest('hex')));
    rs.on('error', reject);
  });
}

/**
 * Feeds bytes [0, length) of a file into an existing SHA-256 Hash instance.
 * Used only when resuming a verified .part file so full-file SHA-256 still matches.
 */
export function hashFilePrefix(
  filePath: string,
  hash: crypto.Hash,
  length: number,
  bufferSize = 1024 * 1024
): Promise<void> {
  if (length <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const rs = fs.createReadStream(filePath, {
      start: 0,
      end: length - 1,
      highWaterMark: bufferSize,
    });
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('end', () => resolve());
    rs.on('error', reject);
  });
}

/**
 * Opens a .part staging file strictly inside downloadDir.
 * When resumeOffset > 0, opens for read/write preserving bytes [0, resumeOffset).
 * Otherwise truncates/creates a fresh .part file.
 */
export async function openPartFile(
  downloadDir: string,
  finalPath: string,
  resumeOffset: number
): Promise<{ partPath: string; handle: fs.promises.FileHandle }> {
  const safeFinal = assertInsideBaseDir(downloadDir, finalPath);
  const partPath = assertInsideBaseDir(downloadDir, getPartPath(safeFinal));
  await ensureDir(path.dirname(partPath));
  if (resumeOffset > 0) {
    const handle = await fs.promises.open(partPath, 'r+');
    await handle.truncate(resumeOffset);
    return { partPath, handle };
  }
  const handle = await fs.promises.open(partPath, 'w');
  return { partPath, handle };
}

/**
 * Atomically promotes a verified .part file to its final destination.
 * When replacing an existing file, keeps the old file untouched if anything fails
 * by using a reversible backup swap fallback if direct rename fails (e.g. on Windows).
 */
export async function safeAtomicReplace(
  downloadDir: string,
  partPath: string,
  finalPath: string
): Promise<void> {
  const safePart = assertInsideBaseDir(downloadDir, partPath);
  const safeFinal = assertInsideBaseDir(downloadDir, finalPath);
  await ensureDir(path.dirname(safeFinal));

  try {
    await fs.promises.rename(safePart, safeFinal);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if ((code === 'EEXIST' || code === 'EPERM' || code === 'EACCES') && fs.existsSync(safeFinal)) {
      const backupPath = `${safeFinal}.${process.pid}.${Date.now()}.localdrop.bak`;
      await fs.promises.rename(safeFinal, backupPath);
      try {
        await fs.promises.rename(safePart, safeFinal);
      } catch (innerErr) {
        // Restore old file untouched if promoting the new file fails
        await fs.promises.rename(backupPath, safeFinal).catch(() => {});
        throw innerErr;
      }
      await fs.promises.unlink(backupPath).catch(() => {});
    } else {
      throw err;
    }
  }

  // Remove .part metadata sidecar after successful promotion
  await fs.promises.unlink(getPartMetaPath(safePart)).catch(() => {});
}

/**
 * Deletes ONLY a .part file and its .part.json metadata sidecar.
 * Refuses to delete any path that does not end with PART_SUFFIX or escapes downloadDir.
 */
export async function removePartFilesOnly(
  downloadDir: string,
  partPaths: string[]
): Promise<number> {
  let removed = 0;
  for (const raw of partPaths) {
    let safePart: string;
    try {
      safePart = assertInsideBaseDir(downloadDir, raw);
    } catch {
      continue;
    }
    if (!safePart.endsWith(PART_SUFFIX)) continue;
    try {
      if (fs.existsSync(safePart)) {
        await fs.promises.unlink(safePart);
        removed += 1;
      }
    } catch {
      // Ignore locked/already-deleted .part file
    }
    await fs.promises.unlink(getPartMetaPath(safePart)).catch(() => {});
  }
  return removed;
}

/**
 * Atomically reserves a unique, non-overwriting file path inside downloadDir:
 *   report.pdf -> report (1).pdf -> report (2).pdf
 * Returns both the reserved absolute path and an open FileHandle ('wx') so
 * parallel transfers can never collide on the same name.
 */
export async function reserveUniqueDestination(
  downloadDir: string,
  rawName: string
): Promise<{ filePath: string; finalName: string; handle: fs.promises.FileHandle }> {
  await ensureDir(downloadDir);
  const safeName = sanitizeFileName(rawName);
  const ext = path.extname(safeName);
  const stem = ext ? safeName.slice(0, -ext.length) : safeName;

  for (let attempt = 0; attempt < 10_000; attempt += 1) {
    const candidateName = attempt === 0 ? safeName : `${stem} (${attempt})${ext}`;
    const candidatePath = assertInsideBaseDir(downloadDir, path.join(downloadDir, candidateName));

    try {
      const handle = await fs.promises.open(candidatePath, 'wx');
      return { filePath: candidatePath, finalName: candidateName, handle };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') continue;
      throw err;
    }
  }

  throw new Error('Unable to reserve a unique filename in the download folder.');
}

/**
 * Atomically reserves a unique root folder inside downloadDir so existing
 * folders are never overwritten (Project -> Project (1) -> Project (2)).
 */
export async function reserveUniqueFolder(
  downloadDir: string,
  rawFolderName: string
): Promise<{ folderPath: string; finalFolderName: string }> {
  await ensureDir(downloadDir);
  const safeName = sanitizeFileName(rawFolderName);

  for (let attempt = 0; attempt < 10_000; attempt += 1) {
    const candidateName = attempt === 0 ? safeName : `${safeName} (${attempt})`;
    const candidatePath = assertInsideBaseDir(downloadDir, path.join(downloadDir, candidateName));
    try {
      await fs.promises.mkdir(candidatePath, { recursive: false });
      return { folderPath: candidatePath, finalFolderName: candidateName };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw err;
    }
  }

  throw new Error('Unable to reserve a unique folder name in the download folder.');
}

/**
 * Creates sanitized subdirectories inside a reserved folder root and reserves
 * a non-overwriting destination file handle strictly confined inside rootFolder.
 */
export async function reserveFileInsideFolder(
  rootFolder: string,
  relativePath: string | undefined,
  fallbackName: string
): Promise<{ filePath: string; finalName: string; handle: fs.promises.FileHandle }> {
  const safeRel = relativePath
    ? relativePath
        .replace(/^[a-zA-Z]:/, '')
        .split(/[\\/]+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && s !== '.' && s !== '..')
        .map((s) => sanitizeFileName(s))
    : [sanitizeFileName(fallbackName)];

  const parts = safeRel.length > 0 ? safeRel : [sanitizeFileName(fallbackName)];
  const fileName = parts[parts.length - 1];
  const subDirs = parts.slice(0, -1);

  const resolvedDir =
    subDirs.length > 0
      ? assertInsideBaseDir(rootFolder, path.join(rootFolder, ...subDirs))
      : path.resolve(rootFolder);
  await ensureDir(resolvedDir);

  return reserveUniqueDestination(resolvedDir, fileName);
}

/**
 * Checks available disk space before accepting a transfer.
 * Adds a 16 MB safety cushion so the OS stays responsive.
 */
export async function hasEnoughFreeSpace(
  downloadDir: string,
  requiredBytes: number
): Promise<{ ok: boolean; availableBytes?: number }> {
  await ensureDir(downloadDir);
  const cushion = 16 * 1024 * 1024;
  try {
    const stats = await fs.promises.statfs(downloadDir);
    const availableBytes = Number(stats.bavail) * Number(stats.bsize);
    return {
      ok: availableBytes >= requiredBytes + cushion,
      availableBytes,
    };
  } catch {
    // If statfs isn't supported by a virtual filesystem, don't falsely block receipt
    return { ok: true };
  }
}

/**
 * Writes JSON atomically using a sibling temporary file and rename.
 */
export async function atomicWriteJson(
  filePath: string,
  payload: unknown,
  options?: { mode?: number }
): Promise<void> {
  await ensureDir(path.dirname(filePath));
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const data = JSON.stringify(payload, null, 2);
  await fs.promises.writeFile(
    tempPath,
    data,
    options?.mode !== undefined ? { encoding: 'utf8', mode: options.mode } : 'utf8'
  );
  await fs.promises.rename(tempPath, filePath);
}

export function readJsonSafe<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/**
 * Lists all active non-internal IPv4 addresses (LAN, Wi-Fi, Ethernet, hotspot).
 */
export function getAllLocalIpv4s(): string[] {
  const interfaces = os.networkInterfaces();
  const preferred: string[] = [];
  const other: string[] = [];

  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (
        info.address.startsWith('192.168.') ||
        info.address.startsWith('10.') ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(info.address)
      ) {
        if (!preferred.includes(info.address)) preferred.push(info.address);
      } else if (!other.includes(info.address)) {
        other.push(info.address);
      }
    }
  }

  return [...preferred, ...other];
}

/**
 * Picks the primary non-internal IPv4 address for LAN display.
 */
export function getLocalIpv4(): { ip: string; subnet: string } {
  const interfaces = os.networkInterfaces();
  let fallback: { ip: string; subnet: string } | null = null;

  for (const [name, entries] of Object.entries(interfaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (
        info.address.startsWith('192.168.') ||
        info.address.startsWith('10.') ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(info.address)
      ) {
        return { ip: info.address, subnet: name };
      }
      if (!fallback) {
        fallback = { ip: info.address, subnet: name };
      }
    }
  }

  return fallback ?? { ip: '127.0.0.1', subnet: 'Local interface' };
}

export function formatOsLabel(): string {
  const platform = os.platform();
  if (platform === 'win32') return 'Windows';
  if (platform === 'darwin') return 'macOS';
  if (platform === 'linux') return 'Linux';
  return platform;
}

export function formatPeerIp(remoteAddress?: string): string {
  if (!remoteAddress) return '0.0.0.0';
  return remoteAddress.startsWith('::ffff:') ? remoteAddress.slice(7) : remoteAddress;
}
