import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  APP_ID,
  DISCONNECT_TOKEN_TTL_MS,
  DiscoveryPacketSchema,
  Ipv4Schema,
  LARGE_FILE_THRESHOLD_BYTES,
  MAX_CONCURRENT_FILES,
  MAX_TEXT_MESSAGE_BYTES,
  PreflightResponseSchema,
  PROGRESS_EMIT_INTERVAL_MS,
  PROTOCOL_VERSION,
  QrPayloadSchema,
  STREAM_BUFFER_BYTES,
  TEXT_MESSAGE_FILE_NAME,
  TransferAcceptResponseSchema,
  UploadStatusResponseSchema,
  fromWireDeviceType,
  toWireDeviceType,
  type DiscoveryPacket,
  type FileMeta,
  type LocalDeviceIdentity,
  type PeerDevice,
  type PickedFolderResult,
  type PickedLocalFile,
  type SendFilesRequest,
  type SendTextRequest,
  type TextMessage,
  type TransferFileState,
  type TransferProgressEvent,
  type TransferStatus,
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
  peerId: string;
  peerName: string;
  peerType: PeerDevice['type'];
  ip: string;
  port: number;
  token: string;
  folderName?: string;
  pickedFiles: PickedLocalFile[];
  filesMeta: FileMeta[];
  totalBytes: number;
  acceptedSet: Set<string>;
  completedFiles: Set<string>;
  cancelledFiles: Set<string>;
  failedFiles: Map<string, string>;
  inFlightFiles: Set<string>;
  fileSpeedMbps: Map<string, number>;
  sentByFile: Map<string, number>;
  skippedFileIds: string[];
  alreadyExistsFileIds: string[];
  smallConcurrency: number;
  verifySha256: boolean;
  startedAtMs: number;
  lastEmitMs: number;
  onEvent: (event: TransferProgressEvent) => void;
  paused: boolean;
  resuming: boolean;
  expired: boolean;
  cancelled: boolean;
  disconnectTimer: NodeJS.Timeout | null;
  requests: Set<http.ClientRequest>;
  requestsByFile: Map<string, http.ClientRequest>;
}

function isNetworkDropError(err: unknown): boolean {
  if (!err) return false;
  const code =
    typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : '';
  if (
    code === 'ECONNRESET' ||
    code === 'ECONNREFUSED' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENETUNREACH' ||
    code === 'ETIMEDOUT' ||
    code === 'EPIPE' ||
    code === 'EAI_AGAIN' ||
    code === 'ECONNABORTED' ||
    code === 'ERR_STREAM_PREMATURE_CLOSE'
  ) {
    return true;
  }

  const msg = err instanceof Error ? err.message : String(err);
  if (/Transfer cancelled|status 401|status 403|status 404|status 409|status 422/i.test(msg)) {
    return false;
  }
  return (
    /status 499|status 502|status 503|status 504/i.test(msg) ||
    /socket hang up|aborted|premature close|timed out|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EPIPE|ETIMEDOUT|Connection lost/i.test(
      msg
    )
  );
}

function httpGetJsonWithStatus(
  url: string,
  options: { timeoutMs?: number; agent?: http.Agent } = {}
): Promise<{ statusCode: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      url,
      { timeout: options.timeoutMs ?? 3500, agent: options.agent },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > 256 * 1024) {
            req.destroy();
            reject(new Error('Peer response was too large.'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          let body: unknown = null;
          try {
            body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
          } catch {
            body = null;
          }
          resolve({ statusCode: res.statusCode ?? 500, body });
        });
      }
    );

    req.setNoDelay(true);
    req.on('timeout', () => {
      req.destroy(new Error('Connection timed out.'));
    });
    req.on('error', reject);
  });
}

function httpGetJson(
  url: string,
  options: { timeoutMs?: number; agent?: http.Agent } = {}
): Promise<unknown> {
  return httpGetJsonWithStatus(url, options).then(({ statusCode, body }) => {
    if (statusCode >= 400) {
      throw new Error(`Peer responded with status ${statusCode}.`);
    }
    if (body === null) {
      throw new Error('Invalid JSON from peer device.');
    }
    return body;
  });
}

function httpPostJson(
  url: string,
  payload: unknown,
  options: { timeoutMs?: number; agent?: http.Agent } = {}
): Promise<{ statusCode: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(payload);
    const parsedUrl = new URL(url);
    const headers: http.OutgoingHttpHeaders = {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(data),
      Connection: 'keep-alive',
    };

    const req = http.request(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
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
  private readonly httpAgent = new http.Agent({
    keepAlive: true,
    keepAliveMsecs: 15_000,
    maxSockets: MAX_CONCURRENT_FILES,
    maxFreeSockets: MAX_CONCURRENT_FILES,
    scheduling: 'lifo',
  });

  constructor(private readonly options?: { disconnectTokenTtlMs?: number }) {}

  close(): void {
    for (const session of this.activeSessions.values()) {
      this.clearDisconnectTimer(session);
      for (const req of session.requests) {
        req.destroy(new Error('Client closed.'));
      }
      session.requests.clear();
    }
    this.activeSessions.clear();
    this.httpAgent.destroy();
  }

  /**
   * Called whenever a peer is seen via UDP discovery, unicast reply, POST /hello,
   * or QR scan. Matches paused sessions by peer device ID (even if the peer's IP
   * changed after reconnecting) and triggers auto-resume via GET /upload-status.
   */
  handlePeerSeen(peer: PeerDevice): void {
    for (const session of this.activeSessions.values()) {
      if (
        session.peerId === peer.id &&
        session.paused &&
        !session.cancelled &&
        !session.expired &&
        !session.resuming
      ) {
        session.ip = peer.ip;
        session.port = peer.port;
        void this.resumePausedSession(session);
      }
    }
  }

  /**
   * Sends POST /stream-request { id, name, streamId, fileName, size, mime, url }
   * to the receiver. Resolves with accepted status or throws clear reason.
   */
  async sendStreamRequest(params: {
    ip: string;
    port: number;
    payload: {
      id: string;
      name: string;
      streamId: string;
      fileName: string;
      size: number;
      mime: string;
      url: string;
    };
    timeoutMs?: number;
  }): Promise<{ accepted: boolean; statusCode: number; reason?: string }> {
    const safeIp = Ipv4Schema.parse(params.ip);
    const res = await httpPostJson(
      `http://${safeIp}:${params.port}/stream-request`,
      params.payload,
      { timeoutMs: params.timeoutMs ?? 35_000, agent: this.httpAgent }
    );
    if (res.statusCode === 200) {
      return { accepted: true, statusCode: 200 };
    }
    const reason =
      res.body &&
      typeof res.body === 'object' &&
      'reason' in res.body &&
      typeof (res.body as { reason?: unknown }).reason === 'string'
        ? (res.body as { reason: string }).reason
        : res.statusCode === 403
          ? 'Stream declined by recipient.'
          : res.statusCode === 408
            ? 'Stream request expired after 30s.'
            : `Stream request rejected (status ${res.statusCode}).`;
    return { accepted: false, statusCode: res.statusCode, reason };
  }

  /**
   * Sends POST /stream-stop { streamId } to notify the other device.
   */
  async sendStreamStop(ip: string, port: number, streamId: string): Promise<void> {
    const safeIp = Ipv4Schema.parse(ip);
    try {
      await httpPostJson(
        `http://${safeIp}:${port}/stream-stop`,
        { streamId },
        { timeoutMs: 4_000, agent: this.httpAgent }
      );
    } catch {
      // Peer may already be offline or unreachable
    }
  }

  /**
   * QR fallback connect flow:
   *  1. Parse {"app":"droplink","ips":[...],"port":45455,"id":"...","name":"..."}
   *  2. Try each IP via GET /info (returns discovery JSON)
   *  3. Send POST /hello with our own discovery JSON so both sides list each other
   */
  async connectByQr(rawQrText: string, localDevice: LocalDeviceIdentity): Promise<PeerDevice> {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawQrText);
    } catch {
      throw new Error('QR code does not contain valid localdrop pairing JSON.');
    }

    const qrParsed = QrPayloadSchema.safeParse(parsedJson);
    if (!qrParsed.success) {
      throw new Error('This QR code is not a valid localdrop device code.');
    }

    const payload = qrParsed.data;
    if (payload.id === localDevice.id) {
      throw new Error('That QR code belongs to this device.');
    }

    const ourInfo: DiscoveryPacket = {
      app: APP_ID,
      v: PROTOCOL_VERSION,
      id: localDevice.id,
      name: localDevice.name,
      type: toWireDeviceType(localDevice.type),
      port: localDevice.port,
    };

    let lastErr: Error | null = null;
    for (const ip of payload.ips) {
      try {
        const raw = await httpGetJson(`http://${ip}:${payload.port}/info`, {
          timeoutMs: 3000,
          agent: this.httpAgent,
        });
        const info = DiscoveryPacketSchema.parse(raw);
        if (info.id === localDevice.id) {
          throw new Error('That QR code belongs to this device.');
        }

        // Notify the scanned peer so both sides list each other immediately
        await httpPostJson(`http://${ip}:${info.port}/hello`, ourInfo, {
          timeoutMs: 4000,
          agent: this.httpAgent,
        }).catch(() => {
          // Still return the connected device if peer is an older minimal receiver
        });

        return {
          id: info.id,
          name: info.name,
          type: fromWireDeviceType(info.type),
          os: info.type === 'mobile' ? 'Mobile' : 'PC',
          ip,
          port: info.port,
          online: true,
          lastSeenMs: 0,
          source: 'qr',
          version: info.v,
        };
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error('Unable to reach peer.');
      }
    }

    throw new Error(
      `Could not reach ${payload.name} on any IP in the QR code (${payload.ips.join(', ')}). ` +
        `Check that both devices are on the same Wi-Fi or hotspot. ${lastErr ? lastErr.message : ''}`.trim()
    );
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

  private isSessionResolved(session: ActiveSendSession): boolean {
    return session.filesMeta.every(
      (f) =>
        session.completedFiles.has(f.id) ||
        session.cancelledFiles.has(f.id) ||
        session.failedFiles.has(f.id)
    );
  }

  private emitFinalSessionOutcome(session: ActiveSendSession): void {
    this.clearDisconnectTimer(session);
    this.activeSessions.delete(session.sessionId);
    const lastIdx = Math.max(0, session.filesMeta.length - 1);
    if (session.failedFiles.size > 0) {
      const firstErr = Array.from(session.failedFiles.values())[0] ?? 'File send failed.';
      this.emitSessionEvent(session, 'failed', lastIdx, undefined, firstErr);
      return;
    }
    if (session.completedFiles.size === 0 && (session.cancelled || session.cancelledFiles.size > 0)) {
      this.emitSessionEvent(session, 'cancelled', lastIdx, undefined, 'Transfer cancelled.');
      return;
    }
    const note =
      session.alreadyExistsFileIds.length > 0
        ? `${session.alreadyExistsFileIds.length} already existed`
        : session.skippedFileIds.length > 0
          ? `${session.skippedFileIds.length} skipped`
          : undefined;
    this.emitSessionEvent(session, 'completed', lastIdx, undefined, undefined, note);
  }

  async cancelSession(sessionId: string, fileId?: string): Promise<boolean> {
    const session = this.activeSessions.get(sessionId);
    if (!session) return false;

    if (fileId) {
      const fileIdx = session.filesMeta.findIndex((f) => f.id === fileId);
      if (fileIdx < 0) return false;
      if (session.completedFiles.has(fileId)) return false;
      if (session.cancelledFiles.has(fileId)) return true;

      session.cancelledFiles.add(fileId);
      session.inFlightFiles.delete(fileId);
      session.fileSpeedMbps.set(fileId, 0);
      session.sentByFile.set(fileId, 0);

      const fileReq = session.requestsByFile.get(fileId);
      if (fileReq) {
        session.requestsByFile.delete(fileId);
        session.requests.delete(fileReq);
        fileReq.destroy(new Error('File cancelled.'));
      }

      try {
        await httpPostJson(
          `http://${session.ip}:${session.port}/cancel?token=${encodeURIComponent(session.token)}&fileId=${encodeURIComponent(fileId)}`,
          {},
          { timeoutMs: 3000, agent: this.httpAgent }
        );
      } catch {
        // Peer may already be offline or paused
      }

      if (this.isSessionResolved(session)) {
        this.emitFinalSessionOutcome(session);
      } else {
        this.emitSessionEvent(
          session,
          session.paused ? 'paused' : 'progress',
          fileIdx,
          undefined,
          session.paused ? 'Connection lost. Waiting for connection…' : undefined,
          session.paused ? 'Waiting for connection' : undefined
        );
      }
      return true;
    }

    session.cancelled = true;
    for (const f of session.filesMeta) {
      if (!session.completedFiles.has(f.id) && !session.failedFiles.has(f.id)) {
        session.cancelledFiles.add(f.id);
      }
    }
    const wasIdle = session.inFlightFiles.size === 0;
    session.inFlightFiles.clear();
    const wasPaused = session.paused;
    this.clearDisconnectTimer(session);
    for (const req of session.requests) {
      req.destroy(new Error('Transfer cancelled.'));
    }
    session.requests.clear();
    session.requestsByFile.clear();
    try {
      await httpPostJson(
        `http://${session.ip}:${session.port}/cancel?token=${encodeURIComponent(session.token)}`,
        {},
        { timeoutMs: 3000, agent: this.httpAgent }
      );
    } catch {
      // Peer may already be offline
    }
    this.activeSessions.delete(sessionId);
    if (wasPaused || wasIdle) {
      this.emitSessionEvent(session, 'cancelled', 0, undefined, 'Transfer cancelled.');
    }
    return true;
  }

  private clearDisconnectTimer(session: ActiveSendSession): void {
    if (session.disconnectTimer) {
      clearTimeout(session.disconnectTimer);
      session.disconnectTimer = null;
    }
  }

  private scheduleDisconnectExpiry(session: ActiveSendSession): void {
    this.clearDisconnectTimer(session);
    if (session.cancelled || session.expired) return;
    const ttlMs = this.options?.disconnectTokenTtlMs ?? DISCONNECT_TOKEN_TTL_MS;
    session.disconnectTimer = setTimeout(() => {
      if (session.cancelled || session.expired) return;
      if (!this.activeSessions.has(session.sessionId)) return;
      session.expired = true;
      session.disconnectTimer = null;
      this.activeSessions.delete(session.sessionId);
      this.emitSessionEvent(
        session,
        'failed',
        0,
        undefined,
        'Connection lost for over 10 minutes. Session expired.'
      );
    }, ttlMs);
  }

  private buildFileStates(session: ActiveSendSession): TransferFileState[] {
    return session.filesMeta.map((file) => {
      const sent = session.sentByFile.get(file.id) ?? 0;
      if (session.completedFiles.has(file.id)) {
        const isAlready = session.alreadyExistsFileIds.includes(file.id);
        const isSkipped = !isAlready && session.skippedFileIds.includes(file.id);
        return {
          fileId: file.id,
          status: 'completed' as TransferStatus,
          bytesTransferred: file.size,
          speedMbps: isAlready || isSkipped ? 0 : (session.fileSpeedMbps.get(file.id) ?? 0),
          statusNote: isAlready ? 'Already exists' : isSkipped ? 'Skipped' : undefined,
          sha256: file.sha256,
        };
      }
      if (session.cancelledFiles.has(file.id) || session.cancelled) {
        return {
          fileId: file.id,
          status: 'cancelled' as TransferStatus,
          bytesTransferred: 0,
          speedMbps: 0,
          errorMessage: 'Transfer cancelled.',
        };
      }
      const failMsg = session.failedFiles.get(file.id);
      if (failMsg) {
        return {
          fileId: file.id,
          status: 'failed' as TransferStatus,
          bytesTransferred: sent,
          speedMbps: 0,
          errorMessage: failMsg,
        };
      }
      if (session.expired) {
        return {
          fileId: file.id,
          status: 'failed' as TransferStatus,
          bytesTransferred: sent,
          speedMbps: 0,
          errorMessage: 'Connection lost for over 10 minutes. Session expired.',
        };
      }
      if (session.paused) {
        return {
          fileId: file.id,
          status: 'paused' as TransferStatus,
          bytesTransferred: sent,
          speedMbps: 0,
          statusNote: 'Waiting for connection',
        };
      }
      if (session.inFlightFiles.has(file.id)) {
        return {
          fileId: file.id,
          status: 'sending' as TransferStatus,
          bytesTransferred: sent,
          speedMbps: session.fileSpeedMbps.get(file.id) ?? 0,
        };
      }
      return {
        fileId: file.id,
        status: 'pending' as TransferStatus,
        bytesTransferred: sent,
        speedMbps: 0,
      };
    });
  }

  private emitSessionEvent(
    session: ActiveSendSession,
    type: TransferProgressEvent['type'],
    fileIndex: number,
    fileSha256?: { fileId: string; sha256: string },
    errorMessage?: string,
    statusNote?: string
  ): void {
    let bytesTransferred = 0;
    for (const f of session.filesMeta) {
      if (!session.cancelledFiles.has(f.id)) {
        bytesTransferred += session.sentByFile.get(f.id) ?? 0;
      }
    }

    const elapsedSec = Math.max(0.05, (Date.now() - session.startedAtMs) / 1000);
    const speedMbps =
      type === 'completed' ||
      type === 'incomplete' ||
      type === 'failed' ||
      type === 'cancelled' ||
      type === 'paused'
        ? 0
        : Number((bytesTransferred / (1024 * 1024) / elapsedSec).toFixed(1));
    const remaining = Math.max(0, session.totalBytes - bytesTransferred);
    const etaSeconds = speedMbps > 0 ? remaining / (speedMbps * 1024 * 1024) : 0;

    session.onEvent({
      type,
      sessionId: session.sessionId,
      direction: 'sending',
      peerId: session.peerId,
      peerName: session.peerName,
      peerType: session.peerType,
      peerIp: session.ip,
      peerPort: session.port,
      folderName: session.folderName,
      completedFilesCount: session.completedFiles.size,
      files: session.filesMeta,
      fileStates: this.buildFileStates(session),
      currentFileIndex: fileIndex,
      totalBytes: session.totalBytes,
      bytesTransferred,
      speedMbps,
      etaSeconds,
      timestampIso: new Date().toISOString(),
      errorMessage,
      statusNote,
      skippedCount: session.skippedFileIds.length,
      alreadyExistsCount: session.alreadyExistsFileIds.length,
      fileSha256,
    });
  }

  private emitSessionThrottled(
    session: ActiveSendSession,
    type: 'progress' | 'file-complete',
    fileIndex: number,
    fileSha256?: { fileId: string; sha256: string }
  ): void {
    const now = Date.now();
    if (type === 'file-complete' || now - session.lastEmitMs >= PROGRESS_EMIT_INTERVAL_MS) {
      session.lastEmitMs = now;
      this.emitSessionEvent(session, type, fileIndex, fileSha256);
    }
  }

  private pauseSession(session: ActiveSendSession, fileIndex = 0): void {
    if (session.cancelled || session.expired) return;
    const wasPaused = session.paused;
    session.paused = true;
    session.inFlightFiles.clear();
    for (const req of session.requests) {
      req.destroy(new Error('Connection lost.'));
    }
    session.requests.clear();
    session.requestsByFile.clear();
    if (!session.disconnectTimer) {
      this.scheduleDisconnectExpiry(session);
    }
    if (!wasPaused) {
      this.emitSessionEvent(
        session,
        'paused',
        fileIndex,
        undefined,
        'Connection lost. Waiting for connection…',
        'Waiting for connection'
      );
    }
  }

  private async runJobs(
    session: ActiveSendSession,
    jobs: Array<{ file: PickedLocalFile; index: number }>,
    resumeOffsets: Record<string, number>,
    sendOffsetParam: boolean
  ): Promise<void> {
    const smallJobs = jobs.filter((j) => j.file.size < LARGE_FILE_THRESHOLD_BYTES);
    const largeJobs = jobs.filter((j) => j.file.size >= LARGE_FILE_THRESHOLD_BYTES);

    const runQueue = async (
      queue: Array<{ file: PickedLocalFile; index: number }>,
      maxWorkers: number
    ) => {
      if (queue.length === 0) return;
      const workerCount = Math.min(maxWorkers, queue.length);

      const runWorker = async () => {
        while (queue.length > 0 && !session.cancelled && !session.expired && !session.paused) {
          const job = queue.shift();
          if (!job) break;
          if (
            session.completedFiles.has(job.file.id) ||
            session.cancelledFiles.has(job.file.id) ||
            session.failedFiles.has(job.file.id)
          ) {
            continue;
          }

          const rawOffset = resumeOffsets[job.file.id] ?? 0;
          const resumeOffset =
            rawOffset > 0 && rawOffset <= job.file.size
              ? rawOffset < job.file.size || sendOffsetParam
                ? rawOffset
                : 0
              : 0;

          const fileStartMs = Date.now();
          session.inFlightFiles.add(job.file.id);

          try {
            await this.streamSingleFile({
              session,
              file: job.file,
              fileIndex: job.index,
              resumeOffset,
              sendOffsetQuery: sendOffsetParam || resumeOffset > 0,
              verifySha256: session.verifySha256,
              onChunk: (bytesWritten) => {
                if (session.cancelledFiles.has(job.file.id)) return;
                session.sentByFile.set(job.file.id, bytesWritten);
                const elapsedSec = Math.max(0.05, (Date.now() - fileStartMs) / 1000);
                session.fileSpeedMbps.set(
                  job.file.id,
                  Number(((bytesWritten - resumeOffset) / (1024 * 1024) / elapsedSec).toFixed(1))
                );
                this.emitSessionThrottled(session, 'progress', job.index);
              },
              onComplete: (digest) => {
                session.inFlightFiles.delete(job.file.id);
                if (session.cancelledFiles.has(job.file.id)) return;
                const elapsedSec = Math.max(0.05, (Date.now() - fileStartMs) / 1000);
                session.fileSpeedMbps.set(
                  job.file.id,
                  Number(((job.file.size - resumeOffset) / (1024 * 1024) / elapsedSec).toFixed(1))
                );
                session.completedFiles.add(job.file.id);
                session.sentByFile.set(job.file.id, job.file.size);
                if (digest) {
                  const meta = session.filesMeta[job.index];
                  if (meta) meta.sha256 = digest;
                }
                this.emitSessionThrottled(
                  session,
                  'file-complete',
                  job.index,
                  digest ? { fileId: job.file.id, sha256: digest } : undefined
                );
              },
            });
          } catch (err) {
            session.inFlightFiles.delete(job.file.id);
            if (session.cancelledFiles.has(job.file.id)) {
              // Single file cancelled; sibling files continue uninterrupted
              continue;
            }
            if (!session.cancelled && !session.expired && isNetworkDropError(err)) {
              session.paused = true;
              session.inFlightFiles.clear();
              for (const req of session.requests) {
                req.destroy(err instanceof Error ? err : new Error('Connection lost.'));
              }
              session.requests.clear();
              session.requestsByFile.clear();
              throw err;
            }
            // Non-network error on one file in a multi-file selection should not abort siblings
            if (!session.folderName && session.filesMeta.length > 1 && !session.cancelled && !session.expired) {
              const msg = err instanceof Error ? err.message : `Failed to send ${job.file.name}.`;
              session.failedFiles.set(job.file.id, msg);
              session.fileSpeedMbps.set(job.file.id, 0);
              this.emitSessionEvent(session, 'progress', job.index);
              continue;
            }
            throw err;
          }
        }
      };

      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    };

    await runQueue(smallJobs, session.smallConcurrency);
    await runQueue(largeJobs, 1);
  }

  private async resumePausedSession(session: ActiveSendSession): Promise<void> {
    if (session.cancelled || session.expired || session.resuming) return;
    session.resuming = true;

    try {
      const remainingJobs = session.pickedFiles
        .map((file, index) => ({ file, index }))
        .filter(
          (j) =>
            session.acceptedSet.has(j.file.id) &&
            !session.completedFiles.has(j.file.id) &&
            !session.cancelledFiles.has(j.file.id) &&
            !session.failedFiles.has(j.file.id)
        );

      if (remainingJobs.length === 0) {
        this.emitFinalSessionOutcome(session);
        return;
      }

      const resumeOffsets: Record<string, number> = {};
      for (const job of remainingJobs) {
        if (session.cancelled || session.expired) return;
        const statusRes = await httpGetJsonWithStatus(
          `http://${session.ip}:${session.port}/upload-status?token=${encodeURIComponent(session.token)}&fileId=${encodeURIComponent(job.file.id)}`,
          { timeoutMs: 4000, agent: this.httpAgent }
        );
        if (statusRes.statusCode === 401 || statusRes.statusCode === 404) {
          throw new Error(
            statusRes.statusCode === 401
              ? 'Transfer session expired or was cancelled (status 401).'
              : 'Transfer session is no longer available (status 404).'
          );
        }
        if (statusRes.statusCode >= 400) {
          throw new Error(`Upload status check failed (status ${statusRes.statusCode}).`);
        }
        const parsed = UploadStatusResponseSchema.parse(statusRes.body);
        const clamped = Math.min(parsed.received, job.file.size);
        resumeOffsets[job.file.id] = clamped;
        session.sentByFile.set(job.file.id, clamped);
      }

      if (session.cancelled || session.expired) return;

      this.clearDisconnectTimer(session);
      session.paused = false;
      session.lastEmitMs = Date.now();
      this.emitSessionEvent(session, 'progress', remainingJobs[0]?.index ?? 0);

      await this.runJobs(session, remainingJobs, resumeOffsets, true);

      if (session.cancelled) {
        this.clearDisconnectTimer(session);
        this.activeSessions.delete(session.sessionId);
        this.emitSessionEvent(session, 'cancelled', 0, undefined, 'Transfer cancelled.');
      } else if (!session.paused && !session.expired) {
        this.emitFinalSessionOutcome(session);
      }
    } catch (err) {
      if (session.cancelled) {
        this.clearDisconnectTimer(session);
        this.activeSessions.delete(session.sessionId);
        this.emitSessionEvent(session, 'cancelled', 0, undefined, 'Transfer cancelled.');
      } else if (!session.expired && isNetworkDropError(err)) {
        // Re-dropped while trying to auto-resume; keep timer active and wait for next rediscovery
        session.paused = false; // reset so pauseSession emits paused state again cleanly
        this.pauseSession(session, 0);
      } else if (!session.expired) {
        this.clearDisconnectTimer(session);
        this.activeSessions.delete(session.sessionId);
        const message = err instanceof Error ? err.message : 'Auto-resume failed.';
        this.emitSessionEvent(session, 'failed', 0, undefined, message);
      }
    } finally {
      session.resuming = false;
    }
  }

  async sendFiles(params: {
    input: SendFilesRequest;
    localDevice: LocalDeviceIdentity;
    maxConcurrentFiles: number;
    verifySha256: boolean;
    trustToken?: string;
    onTrustTokenReceived?: (token: string) => void | Promise<void>;
    onEvent: (event: TransferProgressEvent) => void;
  }): Promise<{ sessionId: string }> {
    const { input, localDevice, verifySha256, trustToken, onTrustTokenReceived, onEvent } = params;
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

    // Optional preflight: hash ONLY files whose name and size already match on the receiver
    try {
      const preflightRes = await httpPostJson(
        `http://${safeIp}:${input.port}/preflight`,
        {
          folderName,
          files: filesMeta.map((f) => ({
            fileId: f.id,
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
      // Older/minimal localdrop peers without /preflight proceed directly to /request
    }

    // Exact POST /request { id, name, files: [{ fileId, name, size }] } + optional extras
    const requestRes = await httpPostJson(
      `http://${safeIp}:${input.port}/request`,
      {
        id: localDevice.id,
        name: localDevice.name,
        type: toWireDeviceType(localDevice.type),
        folderName,
        ...(trustToken ? { trustToken } : {}),
        files: filesMeta.map((f) => ({
          fileId: f.id,
          name: f.name,
          size: f.size,
          mime: f.mime,
          category: f.category,
          sha256: f.sha256,
          relativePath: f.relativePath,
          mtimeMs: f.mtimeMs,
        })),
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
    if (accepted.trustToken) {
      await onTrustTokenReceived?.(accepted.trustToken);
    }
    const localSessionId = `send-${crypto.randomBytes(8).toString('hex')}`;
    const acceptedFileIds = accepted.acceptedFileIds ?? filesMeta.map((f) => f.id);
    const acceptedSet = new Set(acceptedFileIds);
    const skippedFileIds = accepted.skippedFileIds ?? [];
    const alreadyExistsFileIds = accepted.alreadyExistsFileIds ?? [];
    const resumeOffsets = accepted.resumeOffsets ?? {};

    const sentByFile = new Map<string, number>();
    for (const [fid, offset] of Object.entries(resumeOffsets)) {
      if (acceptedSet.has(fid) && offset > 0) {
        sentByFile.set(fid, offset);
      }
    }

    const session: ActiveSendSession = {
      sessionId: localSessionId,
      peerId: input.peerId,
      peerName: input.peerName,
      peerType: input.peerType,
      ip: safeIp,
      port: input.port,
      token: accepted.token,
      folderName,
      pickedFiles,
      filesMeta,
      totalBytes,
      acceptedSet,
      completedFiles: new Set(skippedFileIds),
      cancelledFiles: new Set(),
      failedFiles: new Map(),
      inFlightFiles: new Set(),
      fileSpeedMbps: new Map(),
      sentByFile,
      skippedFileIds,
      alreadyExistsFileIds,
      smallConcurrency: Math.max(1, Math.min(MAX_CONCURRENT_FILES, params.maxConcurrentFiles)),
      verifySha256,
      startedAtMs: Date.now(),
      lastEmitMs: Date.now(),
      onEvent,
      paused: false,
      resuming: false,
      expired: false,
      cancelled: false,
      disconnectTimer: null,
      requests: new Set(),
      requestsByFile: new Map(),
    };
    this.activeSessions.set(localSessionId, session);

    if (acceptedFileIds.length === 0) {
      const note =
        alreadyExistsFileIds.length === filesMeta.length
          ? 'Already exists'
          : skippedFileIds.length > 0
            ? 'Skipped existing files'
            : undefined;
      this.activeSessions.delete(session.sessionId);
      this.emitSessionEvent(session, 'completed', 0, undefined, undefined, note);
      return { sessionId: localSessionId };
    }

    session.lastEmitMs = Date.now();
    this.emitSessionEvent(session, 'started', 0);

    void (async () => {
      try {
        const allJobs = pickedFiles
          .map((file, index) => ({ file, index }))
          .filter((j) => acceptedSet.has(j.file.id));

        await this.runJobs(session, allJobs, resumeOffsets, false);

        if (session.cancelled) {
          this.clearDisconnectTimer(session);
          this.activeSessions.delete(session.sessionId);
          this.emitSessionEvent(session, 'cancelled', 0, undefined, 'Transfer cancelled.');
        } else if (!session.paused && !session.expired) {
          this.emitFinalSessionOutcome(session);
        }
      } catch (err) {
        if (session.cancelled) {
          this.clearDisconnectTimer(session);
          this.activeSessions.delete(session.sessionId);
          this.emitSessionEvent(session, 'cancelled', 0, undefined, 'Transfer cancelled.');
        } else if (!session.expired && isNetworkDropError(err)) {
          // Keep session alive for 10m + auto-resume when peer rediscovers
          session.paused = false;
          this.pauseSession(session, 0);
        } else {
          this.clearDisconnectTimer(session);
          this.activeSessions.delete(session.sessionId);
          const message = err instanceof Error ? err.message : 'File send failed.';
          this.emitSessionEvent(session, 'failed', 0, undefined, message);
        }
      }
    })();

    return { sessionId: localSessionId };
  }

  async sendText(params: {
    input: SendTextRequest;
    localDevice: LocalDeviceIdentity;
    trustToken?: string;
    onTrustTokenReceived?: (token: string) => void | Promise<void>;
    onTextMessage?: (message: TextMessage) => void;
  }): Promise<{ sessionId: string; message: TextMessage }> {
    const { input, localDevice, trustToken, onTrustTokenReceived, onTextMessage } = params;
    const safeIp = Ipv4Schema.parse(input.ip);
    const payload = Buffer.from(input.text, 'utf8');

    if (input.text.trim().length === 0) {
      throw new Error('Message cannot be empty.');
    }
    if (payload.byteLength > MAX_TEXT_MESSAGE_BYTES) {
      throw new Error(`Text message exceeds the ${MAX_TEXT_MESSAGE_BYTES / 1024} KB limit.`);
    }

    const fileId = `txt-${crypto.randomBytes(6).toString('hex')}`;
    const sha256 = crypto.createHash('sha256').update(payload).digest('hex');

    // Uses existing POST /request with name "message.txt" and "kind": "text"
    const requestRes = await httpPostJson(
      `http://${safeIp}:${input.port}/request`,
      {
        id: localDevice.id,
        name: localDevice.name,
        type: toWireDeviceType(localDevice.type),
        ...(trustToken ? { trustToken } : {}),
        files: [
          {
            fileId,
            name: TEXT_MESSAGE_FILE_NAME,
            size: payload.byteLength,
            mime: 'text/plain',
            category: 'documents',
            kind: 'text',
            sha256,
          },
        ],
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
            ? 'Message declined by recipient.'
            : `Peer rejected message (status ${requestRes.statusCode}).`;
      throw new Error(reason);
    }

    const accepted = TransferAcceptResponseSchema.parse(requestRes.body);
    if (accepted.trustToken) {
      await onTrustTokenReceived?.(accepted.trustToken);
    }
    const acceptedFileIds = accepted.acceptedFileIds ?? [fileId];
    if (!acceptedFileIds.includes(fileId)) {
      throw new Error('Message was skipped by recipient.');
    }

    // Uses existing POST /upload?token=...&fileId=... without X-localdrop-Defer-Commit
    const uploadUrl = new URL(
      `http://${safeIp}:${input.port}/upload?token=${encodeURIComponent(accepted.token)}&fileId=${encodeURIComponent(fileId)}`
    );

    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        {
          hostname: uploadUrl.hostname,
          port: uploadUrl.port,
          path: `${uploadUrl.pathname}${uploadUrl.search}`,
          method: 'POST',
          agent: this.httpAgent,
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Content-Length': payload.byteLength,
            Connection: 'keep-alive',
          },
          timeout: 30_000,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (chunk: Buffer) => {
            total += chunk.length;
            if (total <= 64 * 1024) {
              chunks.push(chunk);
            }
          });
          res.on('end', () => {
            if ((res.statusCode ?? 500) >= 200 && (res.statusCode ?? 500) < 300) {
              resolve();
              return;
            }
            let message = `Failed to send text (status ${res.statusCode ?? 500}).`;
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
                error?: unknown;
              };
              if (typeof parsed.error === 'string' && parsed.error.length > 0) {
                message = parsed.error;
              }
            } catch {
              // Keep generic message
            }
            reject(new Error(message));
          });
        }
      );

      req.setNoDelay(true);
      req.on('timeout', () => req.destroy(new Error('Timed out sending text message.')));
      req.on('error', reject);
      req.end(payload);
    });

    const sessionId = `send-txt-${crypto.randomBytes(8).toString('hex')}`;
    const message: TextMessage = {
      id: `txt-${sessionId}-${fileId}`,
      direction: 'sending',
      peerId: input.peerId,
      peerName: input.peerName,
      peerType: input.peerType,
      peerIp: safeIp,
      text: input.text,
      size: payload.byteLength,
      timestampIso: new Date().toISOString(),
    };
    onTextMessage?.(message);
    return { sessionId, message };
  }

  private async streamSingleFile(params: {
    session: ActiveSendSession;
    file: PickedLocalFile;
    fileIndex: number;
    resumeOffset: number;
    sendOffsetQuery: boolean;
    verifySha256: boolean;
    onChunk: (bytesWritten: number) => void;
    onComplete: (sha256?: string) => void;
  }): Promise<void> {
    const {
      session,
      file,
      resumeOffset,
      sendOffsetQuery,
      verifySha256,
      onChunk,
      onComplete,
    } = params;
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
      'Content-Type': file.mime || 'application/octet-stream',
      'Content-Length': bytesToSend,
      'Content-Encoding': 'identity',
      'X-localdrop-Defer-Commit': '1',
      Connection: 'keep-alive',
    };
    if (resumeOffset > 0 && bytesToSend > 0) {
      headers['Content-Range'] = `bytes ${resumeOffset}-${file.size - 1}/${file.size}`;
    }

    const offsetQuery = sendOffsetQuery ? `&offset=${resumeOffset}` : '';
    const uploadPath = `/upload?token=${encodeURIComponent(session.token)}&fileId=${encodeURIComponent(file.id)}${offsetQuery}`;

    const { finalDigest, pendingCommit } = await new Promise<{
      finalDigest?: string;
      pendingCommit: boolean;
    }>((resolve, reject) => {
      const req = http.request(
        {
          hostname: session.ip,
          port: session.port,
          path: uploadPath,
          method: 'POST',
          agent: this.httpAgent,
          headers,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            session.requests.delete(req);
            if (session.requestsByFile.get(file.id) === req) {
              session.requestsByFile.delete(file.id);
            }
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
      session.requestsByFile.set(file.id, req);
      let digestResult: string | undefined;
      let bytesSent = resumeOffset;

      const meter = new Transform({
        highWaterMark: bufferSize,
        transform(chunk: Buffer, _encoding, callback) {
          if (session.cancelled || session.cancelledFiles.has(file.id)) {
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

      const readStream =
        bytesToSend === 0
          ? Readable.from([])
          : fs.createReadStream(file.localPath, {
              start: resumeOffset > 0 ? resumeOffset : undefined,
              highWaterMark: bufferSize,
            });

      req.on('error', (err) => {
        session.requests.delete(req);
        if (session.requestsByFile.get(file.id) === req) {
          session.requestsByFile.delete(file.id);
        }
        readStream.destroy();
        reject(err);
      });

      void pipeline(readStream, meter, req).catch((err) => {
        session.requests.delete(req);
        if (session.requestsByFile.get(file.id) === req) {
          session.requestsByFile.delete(file.id);
        }
        reject(err);
      });
    });

    if (pendingCommit && !session.cancelled && !session.cancelledFiles.has(file.id)) {
      const commitRes = await httpPostJson(
        `http://${session.ip}:${session.port}/commit?token=${encodeURIComponent(session.token)}&fileId=${encodeURIComponent(file.id)}`,
        { sha256: finalDigest ?? file.sha256 },
        { timeoutMs: 30_000, agent: this.httpAgent }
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
