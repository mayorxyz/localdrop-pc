import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  InfoResponseSchema,
  Ipv4Schema,
  LARGE_FILE_THRESHOLD_BYTES,
  MAX_CONCURRENT_FILES,
  PreflightResponseSchema,
  PROGRESS_EMIT_INTERVAL_MS,
  PROTOCOL_VERSION,
  STREAM_BUFFER_BYTES,
  TransferAcceptResponseSchema,
  type FileMeta,
  type LocalDeviceIdentity,
  type PeerDevice,
  type PickedFolderResult,
  type PickedLocalFile,
  type SendFilesRequest,
  type TransferProgressEvent,
} from '../shared/protocol';
import {
  inferCategory,
  inferMimeFromName,
  sanitizeFileName,
  sanitizeRelativePath,
} from '../shared/format';
import { computeFileSha256, hashFilePrefix } from './storage';

interface ActiveSendSession {
  sessionId: string;
  ip: string;
  port: number;
  token: string;
  cancelled: boolean;
  requests: Set<http.ClientRequest>;
}

function httpGetJson(
  url: string,
  options: { timeoutMs?: number; agent?: http.Agent } = {}
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      url,
      { timeout: options.timeoutMs ?? 4000, agent: options.agent },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > 256 * 1024) {
            req.destroy();
            reject(new Error('Device info response was too large.'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if ((res.statusCode ?? 500) >= 400) {
            reject(new Error(`Peer responded with status ${res.statusCode}.`));
            return;
          }
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            reject(new Error('Invalid JSON from peer device.'));
          }
        });
      }
    );

    req.setNoDelay(true);
    req.on('timeout', () => {
      req.destroy(new Error('Connection timed out. Check the IP address and firewall.'));
    });
    req.on('error', reject);
  });
}

function httpPostJson(
  url: string,
  payload: unknown,
  options: { timeoutMs?: number; bearerToken?: string; agent?: http.Agent } = {}
): Promise<{ statusCode: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(payload);
    const parsedUrl = new URL(url);
    const headers: http.OutgoingHttpHeaders = {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(data),
      Connection: 'keep-alive',
    };
    if (options.bearerToken) {
      headers.Authorization = `Bearer ${options.bearerToken}`;
    }

    const req = http.request(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port,
        path: parsedUrl.pathname,
        method: 'POST',
        agent: options.agent,
        headers,
        timeout: options.timeoutMs ?? 65_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > 256 * 1024) {
            req.destroy();
            reject(new Error('Peer response exceeded allowed size.'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          let body: unknown = null;
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            body = null;
          }
          resolve({ statusCode: res.statusCode ?? 500, body });
        });
      }
    );

    req.setNoDelay(true);
    req.on('timeout', () => {
      req.destroy(new Error('Timed out waiting for recipient response.'));
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

export class LocalDropClient {
  private readonly activeSessions = new Map<string, ActiveSendSession>();
  // Reuse persistent TCP connections across requests and file uploads
  private readonly httpAgent = new http.Agent({
    keepAlive: true,
    keepAliveMsecs: 15_000,
    maxSockets: MAX_CONCURRENT_FILES,
    maxFreeSockets: MAX_CONCURRENT_FILES,
    scheduling: 'lifo',
  });

  close(): void {
    this.httpAgent.destroy();
  }

  async probeDevice(ip: string, port: number): Promise<PeerDevice> {
    const safeIp = Ipv4Schema.parse(ip);
    const raw = await httpGetJson(`http://${safeIp}:${port}/info`, {
      agent: this.httpAgent,
    });
    const info = InfoResponseSchema.parse(raw);

    return {
      id: info.id,
      name: info.name,
      type: info.type,
      os: info.os,
      ip: safeIp,
      port: info.port,
      online: true,
      lastSeenMs: 0,
      source: 'manual',
      version: PROTOCOL_VERSION,
    };
  }

  /**
   * Reads file metadata via fs.stat only (never loads file contents into memory).
   */
  async inspectLocalPaths(filePaths: string[], rootFolder?: string): Promise<PickedLocalFile[]> {
    const picked: PickedLocalFile[] = [];
    const resolvedRoot = rootFolder ? path.resolve(rootFolder) : null;

    for (let i = 0; i < filePaths.length; i += 1) {
      const resolved = path.resolve(filePaths[i]);
      const stat = await fs.promises.stat(resolved);
      if (!stat.isFile()) continue;
      const baseName = sanitizeFileName(path.basename(resolved));
      const mime = inferMimeFromName(baseName);
      let relativePath: string | undefined;
      if (resolvedRoot) {
        const rel = path.relative(resolvedRoot, resolved);
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
          relativePath = sanitizeRelativePath(rel);
        }
      }
      picked.push({
        id: `f-${crypto.randomBytes(5).toString('hex')}`,
        name: baseName,
        size: stat.size,
        mime,
        category: inferCategory(baseName, mime),
        relativePath,
        mtimeMs: Math.floor(stat.mtimeMs),
        localPath: resolved,
      });
    }
    return picked;
  }

  /**
   * Recursively collects metadata for every file inside a folder without
   * loading any file bytes into memory.
   */
  async inspectFolderPath(folderPath: string): Promise<PickedFolderResult> {
    const resolvedRoot = path.resolve(folderPath);
    const rootStat = await fs.promises.stat(resolvedRoot);
    if (!rootStat.isDirectory()) {
      throw new Error('Selected path is not a folder.');
    }

    const folderName = sanitizeFileName(path.basename(resolvedRoot));
    const discoveredPaths: string[] = [];

    const walk = async (dir: string) => {
      const entries = await fs.promises.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile()) {
          discoveredPaths.push(full);
        }
      }
    };

    await walk(resolvedRoot);
    if (discoveredPaths.length === 0) {
      throw new Error('The selected folder contains no files.');
    }

    const files = await this.inspectLocalPaths(discoveredPaths, resolvedRoot);
    const totalBytes = files.reduce((sum, f) => sum + f.size, 0);

    return {
      folderName,
      folderPath: resolvedRoot,
      files,
      totalBytes,
    };
  }

  async cancelSession(sessionId: string): Promise<boolean> {
    const session = this.activeSessions.get(sessionId);
    if (!session) return false;
    session.cancelled = true;
    for (const req of session.requests) {
      req.destroy(new Error('Transfer cancelled.'));
    }
    session.requests.clear();
    try {
      await httpPostJson(
        `http://${session.ip}:${session.port}/transfer/${encodeURIComponent(session.sessionId)}/cancel`,
        {},
        { timeoutMs: 3000, bearerToken: session.token, agent: this.httpAgent }
      );
    } catch {
      // Peer may already be offline
    }
    this.activeSessions.delete(sessionId);
    return true;
  }

  async sendFiles(params: {
    input: SendFilesRequest;
    localDevice: LocalDeviceIdentity;
    maxConcurrentFiles: number;
    verifySha256: boolean;
    onEvent: (event: TransferProgressEvent) => void;
  }): Promise<{ sessionId: string }> {
    const { input, localDevice, verifySha256, onEvent } = params;
    const safeIp = Ipv4Schema.parse(input.ip);
    const pickedFiles = input.folderPath
      ? (await this.inspectFolderPath(input.folderPath)).files
      : await this.inspectLocalPaths(input.filePaths);

    if (pickedFiles.length === 0) {
      throw new Error('No readable files were selected.');
    }

    const folderName = input.folderName ? sanitizeFileName(input.folderName) : undefined;
    const filesMeta: FileMeta[] = pickedFiles.map(({ localPath: _localPath, ...meta }) => meta);
    const totalBytes = filesMeta.reduce((sum, f) => sum + f.size, 0);

    // Optional backward-compatible preflight: hash ONLY files whose name and size match
    // an existing file on the receiver so identical files are detected before starting.
    try {
      const preflightRes = await httpPostJson(
        `http://${safeIp}:${input.port}/transfer/preflight`,
        {
          folderName,
          files: filesMeta.map((f) => ({
            id: f.id,
            name: f.name,
            size: f.size,
            relativePath: f.relativePath,
          })),
        },
        { timeoutMs: 10_000, agent: this.httpAgent }
      );
      if (preflightRes.statusCode === 200) {
        const parsedPre = PreflightResponseSchema.safeParse(preflightRes.body);
        if (parsedPre.success && parsedPre.data.matchingFileIds.length > 0) {
          const matchSet = new Set(parsedPre.data.matchingFileIds);
          for (let i = 0; i < pickedFiles.length; i += 1) {
            if (matchSet.has(pickedFiles[i].id)) {
              const digest = await computeFileSha256(pickedFiles[i].localPath);
              filesMeta[i].sha256 = digest;
              pickedFiles[i].sha256 = digest;
            }
          }
        }
      }
    } catch {
      // Older peers without /transfer/preflight proceed normally
    }

    const requestRes = await httpPostJson(
      `http://${safeIp}:${input.port}/transfer/request`,
      {
        senderId: localDevice.id,
        senderName: localDevice.name,
        senderType: localDevice.type,
        folderName,
        files: filesMeta,
        totalBytes,
      },
      { agent: this.httpAgent }
    );

    if (requestRes.statusCode !== 200) {
      const reason =
        requestRes.body &&
        typeof requestRes.body === 'object' &&
        'reason' in requestRes.body &&
        typeof (requestRes.body as { reason?: unknown }).reason === 'string'
          ? (requestRes.body as { reason: string }).reason
          : requestRes.statusCode === 403
            ? 'Transfer declined by recipient.'
            : `Peer rejected transfer (status ${requestRes.statusCode}).`;
      throw new Error(reason);
    }

    const accepted = TransferAcceptResponseSchema.parse(requestRes.body);
    const acceptedSet = new Set(accepted.acceptedFileIds);
    const skippedFileIds = accepted.skippedFileIds ?? [];
    const alreadyExistsFileIds = accepted.alreadyExistsFileIds ?? [];
    const resumeOffsets = accepted.resumeOffsets ?? {};

    const session: ActiveSendSession = {
      sessionId: accepted.sessionId,
      ip: safeIp,
      port: input.port,
      token: accepted.token,
      cancelled: false,
      requests: new Set(),
    };
    this.activeSessions.set(accepted.sessionId, session);

    const smallConcurrency = Math.max(1, Math.min(MAX_CONCURRENT_FILES, params.maxConcurrentFiles));
    const startedAtMs = Date.now();
    const sentByFile = new Map<string, number>();
    for (const [fid, offset] of Object.entries(resumeOffsets)) {
      if (acceptedSet.has(fid) && offset > 0) {
        sentByFile.set(fid, offset);
      }
    }
    let lastEmitMs = 0;

    const sumSent = () => {
      let total = 0;
      for (const n of sentByFile.values()) total += n;
      return total;
    };

    const emit = (
      type: TransferProgressEvent['type'],
      fileIndex: number,
      fileSha256?: { fileId: string; sha256: string },
      errorMessage?: string,
      statusNote?: string
    ) => {
      const bytesTransferred = sumSent();
      const elapsedSec = Math.max(0.05, (Date.now() - startedAtMs) / 1000);
      const speedMbps =
        type === 'completed' || type === 'incomplete' || type === 'failed' || type === 'cancelled'
          ? 0
          : Number((bytesTransferred / (1024 * 1024) / elapsedSec).toFixed(1));
      const remaining = Math.max(0, totalBytes - bytesTransferred);
      const etaSeconds = speedMbps > 0 ? remaining / (speedMbps * 1024 * 1024) : 0;

      onEvent({
        type,
        sessionId: session.sessionId,
        direction: 'sending',
        peerId: input.peerId,
        peerName: input.peerName,
        peerType: input.peerType,
        peerIp: safeIp,
        peerPort: input.port,
        folderName,
        files: filesMeta,
        currentFileIndex: fileIndex,
        totalBytes,
        bytesTransferred,
        speedMbps,
        etaSeconds,
        timestampIso: new Date().toISOString(),
        errorMessage,
        statusNote,
        skippedCount: skippedFileIds.length,
        alreadyExistsCount: alreadyExistsFileIds.length,
        fileSha256,
      });
    };

    const emitThrottled = (
      type: 'progress' | 'file-complete',
      fileIndex: number,
      fileSha256?: { fileId: string; sha256: string }
    ) => {
      const now = Date.now();
      if (now - lastEmitMs >= PROGRESS_EMIT_INTERVAL_MS) {
        lastEmitMs = now;
        emit(type, fileIndex, fileSha256);
      }
    };

    // If every file was skipped (e.g. identical duplicates), finish cleanly with zero bytes sent
    if (accepted.acceptedFileIds.length === 0) {
      const note =
        alreadyExistsFileIds.length === filesMeta.length
          ? 'Already exists'
          : skippedFileIds.length > 0
            ? 'Skipped existing files'
            : undefined;
      this.activeSessions.delete(session.sessionId);
      emit('completed', 0, undefined, undefined, note);
      return { sessionId: accepted.sessionId };
    }

    lastEmitMs = Date.now();
    emit('started', 0);

    void (async () => {
      try {
        const allJobs = pickedFiles
          .map((file, index) => ({ file, index }))
          .filter((j) => acceptedSet.has(j.file.id));
        // Send small files in parallel (3–6 by default); send large files strictly one at a time
        const smallJobs = allJobs.filter((j) => j.file.size < LARGE_FILE_THRESHOLD_BYTES);
        const largeJobs = allJobs.filter((j) => j.file.size >= LARGE_FILE_THRESHOLD_BYTES);

        const runQueue = async (
          queue: Array<{ file: PickedLocalFile; index: number }>,
          maxWorkers: number
        ) => {
          if (queue.length === 0) return;
          const workerCount = Math.min(maxWorkers, queue.length);

          const runWorker = async () => {
            while (queue.length > 0 && !session.cancelled) {
              const job = queue.shift();
              if (!job) break;
              const rawOffset = resumeOffsets[job.file.id] ?? 0;
              const resumeOffset =
                rawOffset > 0 && rawOffset < job.file.size ? rawOffset : 0;

              await this.streamSingleFile({
                session,
                file: job.file,
                fileIndex: job.index,
                resumeOffset,
                verifySha256,
                onChunk: (bytesWritten) => {
                  sentByFile.set(job.file.id, bytesWritten);
                  emitThrottled('progress', job.index);
                },
                onComplete: (digest) => {
                  sentByFile.set(job.file.id, job.file.size);
                  if (digest) {
                    const meta = filesMeta[job.index];
                    if (meta) meta.sha256 = digest;
                  }
                  emitThrottled(
                    'file-complete',
                    job.index,
                    digest ? { fileId: job.file.id, sha256: digest } : undefined
                  );
                },
              });
            }
          };

          await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
        };

        await runQueue(smallJobs, smallConcurrency);
        await runQueue(largeJobs, 1);

        if (session.cancelled) {
          emit('cancelled', 0, undefined, 'Transfer cancelled.');
        } else {
          const note =
            alreadyExistsFileIds.length > 0
              ? `${alreadyExistsFileIds.length} already existed`
              : skippedFileIds.length > 0
                ? `${skippedFileIds.length} skipped`
                : undefined;
          emit('completed', filesMeta.length - 1, undefined, undefined, note);
        }
      } catch (err) {
        if (session.cancelled) {
          emit('cancelled', 0, undefined, 'Transfer cancelled.');
        } else {
          const message = err instanceof Error ? err.message : 'File send failed.';
          emit('failed', 0, undefined, message);
        }
      } finally {
        this.activeSessions.delete(session.sessionId);
      }
    })();

    return { sessionId: accepted.sessionId };
  }

  private async streamSingleFile(params: {
    session: ActiveSendSession;
    file: PickedLocalFile;
    fileIndex: number;
    resumeOffset: number;
    verifySha256: boolean;
    onChunk: (bytesWritten: number) => void;
    onComplete: (sha256?: string) => void;
  }): Promise<void> {
    const { session, file, resumeOffset, verifySha256, onChunk, onComplete } = params;
    const bufferSize =
      file.size > 0 && file.size < STREAM_BUFFER_BYTES
        ? Math.max(64 * 1024, file.size)
        : STREAM_BUFFER_BYTES;

    const hasher = verifySha256 || Boolean(file.sha256) ? crypto.createHash('sha256') : null;
    if (hasher && resumeOffset > 0) {
      await hashFilePrefix(file.localPath, hasher, resumeOffset, bufferSize);
    }

    const bytesToSend = Math.max(0, file.size - resumeOffset);
    const headers: http.OutgoingHttpHeaders = {
      Authorization: `Bearer ${session.token}`,
      'Content-Type': file.mime || 'application/octet-stream',
      'Content-Length': bytesToSend,
      'Content-Encoding': 'identity', // Never compress before sending
      'X-LocalDrop-Defer-Commit': '1', // Receiver verifies size & SHA-256 before renaming .part
      Connection: 'keep-alive',
    };
    if (resumeOffset > 0) {
      headers['Content-Range'] = `bytes ${resumeOffset}-${file.size - 1}/${file.size}`;
    }

    const { finalDigest, pendingCommit } = await new Promise<{
      finalDigest?: string;
      pendingCommit: boolean;
    }>((resolve, reject) => {
      const req = http.request(
        {
          hostname: session.ip,
          port: session.port,
          path: `/transfer/${encodeURIComponent(session.sessionId)}/${encodeURIComponent(file.id)}`,
          method: 'PUT',
          agent: this.httpAgent,
          headers,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            session.requests.delete(req);
            if ((res.statusCode ?? 500) >= 400) {
              reject(new Error(`Upload failed for ${file.name} (status ${res.statusCode}).`));
              return;
            }
            let wantsCommit = false;
            try {
              const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
                pendingCommit?: boolean;
              };
              wantsCommit = Boolean(body?.pendingCommit);
            } catch {
              wantsCommit = false;
            }
            resolve({ finalDigest: digestResult, pendingCommit: wantsCommit });
          });
        }
      );

      req.setNoDelay(true);
      session.requests.add(req);
      let digestResult: string | undefined;
      let bytesSent = resumeOffset;

      // Single-pass inline hashing and progress metering with matching backpressure buffer
      const meter = new Transform({
        highWaterMark: bufferSize,
        transform(chunk: Buffer, _encoding, callback) {
          if (session.cancelled) {
            callback(new Error('Transfer cancelled.'));
            return;
          }
          bytesSent += chunk.length;
          hasher?.update(chunk);
          onChunk(bytesSent);
          callback(null, chunk);
        },
        flush(callback) {
          if (hasher) {
            digestResult = hasher.digest('hex');
          }
          callback();
        },
      });

      const readStream = fs.createReadStream(file.localPath, {
        start: resumeOffset > 0 ? resumeOffset : undefined,
        highWaterMark: bufferSize,
      });

      req.on('error', (err) => {
        session.requests.delete(req);
        readStream.destroy();
        reject(err);
      });

      void pipeline(readStream, meter, req).catch((err) => {
        session.requests.delete(req);
        reject(err);
      });
    });

    if (pendingCommit && !session.cancelled) {
      const commitRes = await httpPostJson(
        `http://${session.ip}:${session.port}/transfer/${encodeURIComponent(session.sessionId)}/${encodeURIComponent(file.id)}/commit`,
        { sha256: finalDigest ?? file.sha256 },
        { timeoutMs: 30_000, bearerToken: session.token, agent: this.httpAgent }
      );
      if (commitRes.statusCode !== 200) {
        const reason =
          commitRes.body &&
          typeof commitRes.body === 'object' &&
          'error' in commitRes.body &&
          typeof (commitRes.body as { error?: unknown }).error === 'string'
            ? (commitRes.body as { error: string }).error
            : `Failed to verify ${file.name} (status ${commitRes.statusCode}).`;
        throw new Error(reason);
      }
    }

    onComplete(finalDigest ?? file.sha256);
  }
}
