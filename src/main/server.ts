import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  APP_ID,
  CommitFileRequestSchema,
  DISCONNECT_TOKEN_TTL_MS,
  DiscoveryPacketSchema,
  MAX_CONCURRENT_FILES,
  MAX_JSON_BODY_BYTES,
  MAX_TEXT_MESSAGE_BYTES,
  PreflightRequestSchema,
  PROGRESS_EMIT_INTERVAL_MS,
  PROTOCOL_VERSION,
  REQUEST_TIMEOUT_MS,
  SafeIdSchema,
  STREAM_BUFFER_BYTES,
  STREAM_REQUEST_TIMEOUT_MS,
  StreamRequestSchema,
  StreamStopSchema,
  TEXT_MESSAGE_FILE_NAME,
  TransferRequestSchema,
  fromWireDeviceType,
  toWireDeviceType,
  type ActiveStreamSession,
  type AppSettings,
  type AutoAcceptedEvent,
  type DiscoveryPacket,
  type DuplicateFilePlan,
  type DuplicatePolicy,
  type FileMeta,
  type IncomingRequest,
  type IncomingStreamRequest,
  type PeerDevice,
  type StreamEvent,
  type TextMessage,
  type TransferAcceptResponse,
  type TransferFileState,
  type TransferProgressEvent,
  type TransferStatus,
} from '../shared/protocol';
import { inferCategory, inferMimeFromName, sanitizeFileName } from '../shared/format';
import {
  checkResumeOffset,
  computeFileSha256,
  findUniqueFilePath,
  formatPeerIp,
  getPartPath,
  hasEnoughFreeSpace,
  hashFilePrefix,
  openPartFile,
  removePartFilesOnly,
  resolveTargetFilePath,
  safeAtomicReplace,
  writePartMeta,
} from './storage';

interface PlannedFileTransfer {
  fileId: string;
  finalPath: string;
  finalName: string;
  partPath: string;
  policy: DuplicatePolicy | 'new';
  resumeOffset: number;
  replacingExisting: boolean;
  isText?: boolean;
}

interface PendingCommit {
  partPath: string;
  finalPath: string;
  finalName: string;
  actualSha256?: string;
  bytesReceived: number;
  isText?: boolean;
  textContent?: string;
}

interface ActiveReceiveSession {
  sessionId: string;
  tokenHash: Buffer;
  tokenHex: string;
  senderId: string;
  senderName: string;
  senderType: IncomingRequest['senderType'];
  senderIp: string;
  downloadDir: string;
  folderName?: string;
  files: FileMeta[];
  acceptedFileIds: string[];
  skippedFileIds: string[];
  alreadyExistsFileIds: string[];
  filePlans: Map<string, PlannedFileTransfer>;
  pendingCommits: Map<string, PendingCommit>;
  totalBytes: number;
  receivedByFile: Map<string, number>;
  completedFiles: Set<string>;
  cancelledFiles: Set<string>;
  cancelReasonByFile: Map<string, string>;
  failedFiles: Map<string, string>;
  speedByFile: Map<string, number>;
  inFlightCount: number;
  inFlightFiles: Set<string>;
  activeUploadByFile: Map<string, { req: http.IncomingMessage; stream: fs.WriteStream }>;
  activeStreams: Set<fs.WriteStream>;
  activeRequests: Set<http.IncomingMessage>;
  startedAtMs: number;
  lastProgressEmitMs: number;
  lastActivityAtMs: number;
  paused: boolean;
  expired: boolean;
  disconnectTimer: NodeJS.Timeout | null;
  cancelled: boolean;
  failed: boolean;
}

interface DecisionOutcome {
  accepted: boolean;
  decisions?: Record<string, DuplicatePolicy>;
  trustSender?: boolean;
}

interface PendingDecision {
  request: IncomingRequest;
  resolve: (outcome: DecisionOutcome) => void;
  timer: NodeJS.Timeout;
}

interface StreamDecisionOutcome {
  accepted: boolean;
  reason?: 'declined' | 'expired' | 'stopped';
}

interface PendingStreamDecision {
  request: IncomingStreamRequest;
  resolve: (outcome: StreamDecisionOutcome) => void;
  timer: NodeJS.Timeout;
}

interface HostedStream {
  streamId: string;
  keyHash: Buffer;
  filePath: string;
  safeFileName: string;
  size: number;
  mime: string;
  peerId: string;
  peerName: string;
  peerType: PeerDevice['type'];
  peerIp: string;
  peerPort: number;
  active: boolean;
  activeReadStreams: Set<fs.ReadStream>;
}

export interface LocalDropServerOptions {
  getIdentity: () => {
    id: string;
    name: string;
    type: PeerDevice['type'];
    os: string;
    port: number;
  };
  getSettings: () => AppSettings;
  onIncomingRequest: (req: IncomingRequest) => void;
  onTransferEvent: (event: TransferProgressEvent) => void;
  onTextMessage?: (message: TextMessage) => void;
  isTrustedSender?: (deviceId: string, trustToken: string | undefined) => boolean;
  trustSender?: (device: {
    id: string;
    name: string;
    type: PeerDevice['type'];
  }) => Promise<string>;
  onAutoAccepted?: (event: AutoAcceptedEvent) => void;
  onIncomingStreamRequest?: (req: IncomingStreamRequest) => void;
  onStreamAccepted?: (req: IncomingStreamRequest) => void;
  onStreamEvent?: (event: StreamEvent) => void;
  onPeerHello?: (peer: PeerDevice) => void;
  onStatusChange?: (status: { listening: boolean; port: number; error?: string }) => void;
  /** Override 30s stream request expiry for automated tests */
  streamRequestTimeoutMs?: number;
  /** Override 10-minute disconnect token expiry for automated tests */
  disconnectTokenTtlMs?: number;
}

function sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
  if (res.headersSent) return;
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(payload);
}

function readJsonBody(req: http.IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;

    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('Request body exceeds maximum allowed size.'));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text.length > 0 ? JSON.parse(text) : {});
      } catch {
        reject(new Error('Invalid JSON payload.'));
      }
    });

    req.on('error', reject);
  });
}

function hashToken(token: string): Buffer {
  return crypto.createHash('sha256').update(token, 'utf8').digest();
}

function tokenHashesEqual(token: string, expectedHash: Buffer): boolean {
  if (token.length < 16 || token.length > 256) return false;
  const actualHash = hashToken(token);
  return (
    actualHash.length === expectedHash.length &&
    crypto.timingSafeEqual(actualHash, expectedHash)
  );
}

function parseContentRangeStart(header?: string): number | null {
  if (!header) return null;
  const match = /^bytes\s+(\d+)-(\d+|\*)\/(\d+|\*)$/i.exec(header.trim());
  if (!match) return null;
  const start = Number(match[1]);
  return Number.isSafeInteger(start) && start >= 0 ? start : null;
}

function parseByteRange(
  header: string | undefined,
  totalSize: number
): { start: number; end: number } | 'unsatisfiable' | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match) return 'unsatisfiable';
  const [, startStr, endStr] = match;
  if (!startStr && !endStr) return 'unsatisfiable';
  if (totalSize <= 0) return 'unsatisfiable';

  if (startStr && endStr) {
    const start = Number(startStr);
    const rawEnd = Number(endStr);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(rawEnd) || start < 0 || start > rawEnd || start >= totalSize) {
      return 'unsatisfiable';
    }
    return { start, end: Math.min(rawEnd, totalSize - 1) };
  }

  if (startStr) {
    const start = Number(startStr);
    if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
      return 'unsatisfiable';
    }
    return { start, end: totalSize - 1 };
  }

  const suffix = Number(endStr);
  if (!Number.isSafeInteger(suffix) || suffix <= 0) {
    return 'unsatisfiable';
  }
  return { start: Math.max(0, totalSize - suffix), end: totalSize - 1 };
}

function isValidStreamUrl(rawUrl: string, expectedStreamId: string): boolean {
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
  if (!pathMatch || pathMatch[1] !== expectedStreamId) return false;
  const key = parsed.searchParams.get('key');
  return Boolean(key && key.length >= 8 && key.length <= 256);
}

const STREAM_READ_HIGH_WATER_MARK = 256 * 1024;

export class LocalDropServer {
  private server: http.Server | null = null;
  private listeningPort = 0;
  private readonly sessions = new Map<string, ActiveReceiveSession>();
  private readonly sessionsByToken = new Map<string, ActiveReceiveSession>();
  private readonly pending = new Map<string, PendingDecision>();
  private readonly pendingStreams = new Map<string, PendingStreamDecision>();
  private readonly hostedStreams = new Map<string, HostedStream>();
  private readonly activeReceivedStreams = new Map<string, { streamId: string; peerIp: string; peerPort: number }>();
  /** Tracks ONLY .part staging file paths for incomplete sessions (sessionId -> fileId -> info) */
  private readonly incompleteParts = new Map<
    string,
    Map<string, { downloadDir: string; partPath: string }>
  >();

  constructor(private readonly options: LocalDropServerOptions) {}

  async start(port: number): Promise<{ listening: boolean; port: number; error?: string }> {
    await this.stop();

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    server.keepAliveTimeout = 65_000;
    server.headersTimeout = 66_000;
    server.requestTimeout = 0;
    server.on('connection', (socket) => {
      socket.setNoDelay(true);
    });

    return new Promise((resolve) => {
      server.once('error', (err) => {
        const code = (err as NodeJS.ErrnoException)?.code;
        const message =
          code === 'EADDRINUSE'
            ? `TCP port ${port} is already in use by another app.`
            : code === 'EACCES'
              ? `Permission denied on TCP port ${port}. Check Windows Firewall permissions.`
              : err instanceof Error
                ? err.message
                : 'Unable to start server';
        this.options.onStatusChange?.({ listening: false, port, error: message });
        resolve({ listening: false, port, error: message });
      });

      server.listen(port, '0.0.0.0', () => {
        this.server = server;
        this.listeningPort = port;
        this.options.onStatusChange?.({ listening: true, port });
        resolve({ listening: true, port });
      });
    });
  }

  async stop(): Promise<void> {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.resolve({ accepted: false });
    }
    this.pending.clear();

    for (const [, pending] of this.pendingStreams) {
      clearTimeout(pending.timer);
      pending.resolve({ accepted: false, reason: 'stopped' });
    }
    this.pendingStreams.clear();

    for (const [streamId] of Array.from(this.hostedStreams.entries())) {
      this.stopHostedStream(streamId);
    }
    this.activeReceivedStreams.clear();

    for (const [, session] of this.sessions) {
      this.abortSessionStreams(session);
    }
    this.sessions.clear();
    this.sessionsByToken.clear();

    if (!this.server) return;
    const serverToClose = this.server;
    this.server = null;
    this.listeningPort = 0;

    await new Promise<void>((resolve) => {
      serverToClose.close(() => resolve());
    });
    this.options.onStatusChange?.({ listening: false, port: 0 });
  }

  /**
   * Registers a single local media file to serve at:
   * GET /stream/<streamId>/<fileName>?key=<random key>
   * Strictly serves ONLY this exact file, ONLY with the matching random key.
   */
  async registerHostedStream(params: {
    filePath: string;
    hostForUrl: string;
    peerId: string;
    peerName: string;
    peerType: PeerDevice['type'];
    peerIp: string;
    peerPort: number;
  }): Promise<{ session: ActiveStreamSession; key: string }> {
    const resolvedPath = path.resolve(params.filePath);
    const stat = await fs.promises.stat(resolvedPath);
    if (!stat.isFile()) {
      throw new Error('Selected path is not a readable media file.');
    }

    const safeFileName = sanitizeFileName(path.basename(resolvedPath));
    const mime = inferMimeFromName(safeFileName);
    const streamId = `st-${crypto.randomBytes(8).toString('hex')}`;
    const key = crypto.randomBytes(24).toString('base64url');
    const port = this.listeningPort || this.options.getIdentity().port;
    const url = `http://${params.hostForUrl}:${port}/stream/${streamId}/${encodeURIComponent(safeFileName)}?key=${encodeURIComponent(key)}`;

    this.hostedStreams.set(streamId, {
      streamId,
      keyHash: hashToken(key),
      filePath: resolvedPath,
      safeFileName,
      size: stat.size,
      mime,
      peerId: params.peerId,
      peerName: params.peerName,
      peerType: params.peerType,
      peerIp: params.peerIp,
      peerPort: params.peerPort,
      active: true,
      activeReadStreams: new Set(),
    });

    const session: ActiveStreamSession = {
      streamId,
      direction: 'sending',
      peerId: params.peerId,
      peerName: params.peerName,
      peerType: params.peerType,
      peerIp: params.peerIp,
      peerPort: params.peerPort,
      fileName: safeFileName,
      size: stat.size,
      mime,
      url,
      status: 'waiting',
      startedAtIso: new Date().toISOString(),
    };

    return { session, key };
  }

  /**
   * Disables a hosted stream URL immediately and tears down any open HTTP reads.
   */
  stopHostedStream(streamId: string): { stopped: boolean; peerIp?: string; peerPort?: number } {
    const hosted = this.hostedStreams.get(streamId);
    if (!hosted) return { stopped: false };
    hosted.active = false;
    this.hostedStreams.delete(streamId);
    for (const rs of hosted.activeReadStreams) {
      rs.destroy();
    }
    hosted.activeReadStreams.clear();
    return { stopped: true, peerIp: hosted.peerIp, peerPort: hosted.peerPort };
  }

  getActiveReceivedStream(streamId: string): { streamId: string; peerIp: string; peerPort: number } | null {
    return this.activeReceivedStreams.get(streamId) ?? null;
  }

  removeActiveReceivedStream(streamId: string): void {
    this.activeReceivedStreams.delete(streamId);
  }

  resolveIncomingStreamDecision(streamId: string, accepted: boolean): boolean {
    const pending = this.pendingStreams.get(streamId);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.pendingStreams.delete(streamId);
    pending.resolve({ accepted, reason: accepted ? undefined : 'declined' });
    return true;
  }

  getPort(): number {
    return this.listeningPort;
  }

  resolveIncomingDecision(
    requestId: string,
    accepted: boolean,
    decisions?: Record<string, DuplicatePolicy>,
    trustSender?: boolean
  ): boolean {
    const item = this.pending.get(requestId);
    if (!item) return false;
    clearTimeout(item.timer);
    this.pending.delete(requestId);
    item.resolve({ accepted, decisions, trustSender });
    return true;
  }

  private async abortUploadForFile(
    session: ActiveReceiveSession,
    fileId: string,
    reason: string
  ): Promise<void> {
    const active = session.activeUploadByFile.get(fileId);
    if (!active) return;
    session.activeUploadByFile.delete(fileId);
    session.activeRequests.delete(active.req);
    session.activeStreams.delete(active.stream);
    if (session.inFlightFiles.delete(fileId)) {
      session.inFlightCount = Math.max(0, session.inFlightCount - 1);
    }
    active.req.destroy();
    active.stream.destroy(new Error(reason));
    await new Promise<void>((resolve) => {
      if (active.stream.closed || active.stream.destroyed) {
        resolve();
        return;
      }
      const t = setTimeout(resolve, 250);
      active.stream.once('close', () => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  private async cancelSessionFile(
    session: ActiveReceiveSession,
    fileId: string,
    reason: string
  ): Promise<boolean> {
    const fileIdx = session.files.findIndex((f) => f.id === fileId);
    if (fileIdx < 0) return false;
    if (session.completedFiles.has(fileId)) return false;
    if (session.cancelledFiles.has(fileId)) return true;

    session.cancelledFiles.add(fileId);
    session.cancelReasonByFile.set(fileId, reason);
    session.pendingCommits.delete(fileId);
    session.receivedByFile.set(fileId, 0);
    session.speedByFile.set(fileId, 0);

    await this.abortUploadForFile(session, fileId, reason);

    const plan = session.filePlans.get(fileId);
    if (plan && !plan.isText && plan.partPath) {
      await removePartFilesOnly(session.downloadDir, [plan.partPath]);
    }
    const incompleteMap = this.incompleteParts.get(session.sessionId);
    if (incompleteMap) {
      incompleteMap.delete(fileId);
      if (incompleteMap.size === 0) {
        this.incompleteParts.delete(session.sessionId);
      }
    }

    if (this.isSessionResolved(session)) {
      await this.finishResolvedSession(session, fileIdx, reason);
    } else {
      this.emitSessionEvent(
        session,
        session.paused ? 'paused' : 'progress',
        fileIdx,
        undefined,
        session.paused ? 'Connection lost. Waiting for connection…' : undefined,
        session.paused ? 'Waiting for connection' : undefined,
        session.paused
      );
    }
    return true;
  }

  private isSessionResolved(session: ActiveReceiveSession): boolean {
    return session.files.every(
      (f) =>
        session.completedFiles.has(f.id) ||
        session.cancelledFiles.has(f.id) ||
        session.failedFiles.has(f.id)
    );
  }

  private async finishResolvedSession(
    session: ActiveReceiveSession,
    fileIdx: number,
    lastReason?: string
  ): Promise<void> {
    this.clearDisconnectTimer(session);
    const hasParts = (this.incompleteParts.get(session.sessionId)?.size ?? 0) > 0;
    if (session.failedFiles.size > 0) {
      const firstErr = Array.from(session.failedFiles.values())[0] ?? 'Transfer incomplete.';
      this.emitSessionEvent(
        session,
        hasParts ? 'incomplete' : 'failed',
        fileIdx,
        undefined,
        firstErr,
        undefined,
        hasParts
      );
    } else if (session.completedFiles.size === 0) {
      this.incompleteParts.delete(session.sessionId);
      this.emitSessionEvent(
        session,
        'cancelled',
        fileIdx,
        undefined,
        lastReason ?? 'Transfer cancelled.'
      );
    } else {
      const note =
        session.alreadyExistsFileIds.length === session.files.length
          ? 'Already exists'
          : session.alreadyExistsFileIds.length > 0
            ? `${session.alreadyExistsFileIds.length} already existed`
            : session.skippedFileIds.length > 0
              ? `${session.skippedFileIds.length} skipped`
              : undefined;
      this.incompleteParts.delete(session.sessionId);
      this.emitSessionEvent(session, 'completed', fileIdx, undefined, undefined, note, false);
    }
    this.removeSession(session);
  }

  async cancelLocalReceive(sessionId: string, fileId?: string): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    if (fileId) {
      return this.cancelSessionFile(session, fileId, 'Cancelled on this device.');
    }
    session.cancelled = true;
    for (const f of session.files) {
      if (!session.completedFiles.has(f.id) && !session.failedFiles.has(f.id)) {
        session.cancelledFiles.add(f.id);
        session.cancelReasonByFile.set(f.id, 'Cancelled on this device.');
      }
    }
    this.clearDisconnectTimer(session);
    await this.abortSessionStreamsAndWait(session);
    const parts = this.collectSessionPartPaths(session);
    if (parts.length > 0) {
      await removePartFilesOnly(session.downloadDir, parts);
    }
    this.incompleteParts.delete(session.sessionId);
    this.emitSessionEvent(session, 'cancelled', undefined, undefined, 'Cancelled on this device.');
    this.removeSession(session);
    return true;
  }

  async removeIncomplete(sessionId: string, fileId?: string): Promise<{ removedCount: number }> {
    const entryMap = this.incompleteParts.get(sessionId);
    if (!entryMap || entryMap.size === 0) return { removedCount: 0 };

    if (fileId) {
      const item = entryMap.get(fileId);
      if (!item) return { removedCount: 0 };
      const removedCount = await removePartFilesOnly(item.downloadDir, [item.partPath]);
      entryMap.delete(fileId);
      if (entryMap.size === 0) {
        this.incompleteParts.delete(sessionId);
      }
      return { removedCount };
    }

    let removedCount = 0;
    const byDir = new Map<string, string[]>();
    for (const item of entryMap.values()) {
      const list = byDir.get(item.downloadDir) ?? [];
      list.push(item.partPath);
      byDir.set(item.downloadDir, list);
    }
    for (const [downloadDir, partPaths] of byDir) {
      removedCount += await removePartFilesOnly(downloadDir, partPaths);
    }
    this.incompleteParts.delete(sessionId);
    return { removedCount };
  }

  private clearDisconnectTimer(session: ActiveReceiveSession): void {
    if (session.disconnectTimer) {
      clearTimeout(session.disconnectTimer);
      session.disconnectTimer = null;
    }
  }

  private scheduleDisconnectExpiry(session: ActiveReceiveSession): void {
    this.clearDisconnectTimer(session);
    if (session.cancelled || session.failed || session.expired) return;
    const ttlMs = this.options.disconnectTokenTtlMs ?? DISCONNECT_TOKEN_TTL_MS;
    session.disconnectTimer = setTimeout(() => {
      void this.expirePausedSession(session);
    }, ttlMs);
  }

  private async expirePausedSession(session: ActiveReceiveSession): Promise<void> {
    if (session.cancelled || session.failed || session.expired) return;
    if (!this.sessions.has(session.sessionId)) return;
    session.expired = true;
    session.disconnectTimer = null;
    await this.abortSessionStreamsAndWait(session);
    const parts = this.collectSessionPartPaths(session);
    if (parts.length > 0) {
      await removePartFilesOnly(session.downloadDir, parts);
    }
    this.incompleteParts.delete(session.sessionId);
    this.emitSessionEvent(
      session,
      'failed',
      0,
      undefined,
      'Transfer paused too long and expired after 10 minutes. Partial files removed.',
      undefined,
      false
    );
    this.removeSession(session);
  }

  private removeSession(session: ActiveReceiveSession): void {
    this.clearDisconnectTimer(session);
    this.sessions.delete(session.sessionId);
    this.sessionsByToken.delete(session.tokenHex);
  }

  private findSessionByToken(rawToken: string | null): ActiveReceiveSession | null {
    if (!rawToken || rawToken.length < 16 || rawToken.length > 256) return null;
    const key = hashToken(rawToken).toString('hex');
    const session = this.sessionsByToken.get(key);
    if (!session) return null;
    if (session.cancelled || session.expired) return null;
    return tokenHashesEqual(rawToken, session.tokenHash) ? session : null;
  }

  private collectSessionPartPaths(session: ActiveReceiveSession): string[] {
    const paths: string[] = [];
    for (const plan of session.filePlans.values()) {
      if (
        !plan.isText &&
        plan.partPath &&
        !session.completedFiles.has(plan.fileId) &&
        fs.existsSync(plan.partPath)
      ) {
        paths.push(plan.partPath);
      }
    }
    return paths;
  }

  private abortSessionStreams(session: ActiveReceiveSession): void {
    this.clearDisconnectTimer(session);
    for (const stream of session.activeStreams) {
      stream.destroy(new Error('Transfer cancelled.'));
    }
    for (const req of session.activeRequests) {
      req.destroy();
    }
    session.activeStreams.clear();
    session.activeRequests.clear();
    session.activeUploadByFile.clear();
    session.inFlightFiles.clear();
  }

  private async abortSessionStreamsAndWait(session: ActiveReceiveSession): Promise<void> {
    const streams = Array.from(session.activeStreams);
    this.abortSessionStreams(session);
    await Promise.all(
      streams.map(
        (s) =>
          new Promise<void>((resolve) => {
            if (s.closed || s.destroyed) {
              resolve();
              return;
            }
            const t = setTimeout(resolve, 250);
            s.once('close', () => {
              clearTimeout(t);
              resolve();
            });
          })
      )
    );
  }

  private sumReceived(session: ActiveReceiveSession): number {
    let total = 0;
    for (const bytes of session.receivedByFile.values()) total += bytes;
    return total;
  }

  private buildFileStates(session: ActiveReceiveSession): TransferFileState[] {
    const incompleteForSession = this.incompleteParts.get(session.sessionId);
    return session.files.map((file) => {
      const received = session.receivedByFile.get(file.id) ?? 0;
      if (session.completedFiles.has(file.id)) {
        const isAlready = session.alreadyExistsFileIds.includes(file.id);
        const isSkipped = !isAlready && session.skippedFileIds.includes(file.id);
        return {
          fileId: file.id,
          status: 'completed' as TransferStatus,
          bytesTransferred: file.size,
          speedMbps: isAlready || isSkipped ? 0 : (session.speedByFile.get(file.id) ?? 0),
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
          errorMessage: session.cancelReasonByFile.get(file.id) ?? 'Transfer cancelled.',
        };
      }
      const fileFailMsg = session.failedFiles.get(file.id);
      if (fileFailMsg || session.failed) {
        const plan = session.filePlans.get(file.id);
        const hasPart =
          Boolean(incompleteForSession?.has(file.id)) ||
          Boolean(plan && fs.existsSync(plan.partPath));
        return {
          fileId: file.id,
          status: (hasPart ? 'incomplete' : 'failed') as TransferStatus,
          bytesTransferred: received,
          speedMbps: 0,
          errorMessage: fileFailMsg ?? 'Transfer failed.',
          hasIncompletePart: hasPart,
        };
      }
      if (session.expired) {
        return {
          fileId: file.id,
          status: 'failed' as TransferStatus,
          bytesTransferred: 0,
          speedMbps: 0,
          errorMessage: 'Transfer paused too long and expired after 10 minutes. Partial files removed.',
          hasIncompletePart: false,
        };
      }
      if (session.paused) {
        return {
          fileId: file.id,
          status: 'paused' as TransferStatus,
          bytesTransferred: received,
          speedMbps: 0,
          statusNote: 'Waiting for connection',
          hasIncompletePart: true,
        };
      }
      if (session.inFlightFiles.has(file.id)) {
        return {
          fileId: file.id,
          status: 'sending' as TransferStatus,
          bytesTransferred: received,
          speedMbps: session.speedByFile.get(file.id) ?? 0,
        };
      }
      return {
        fileId: file.id,
        status: 'pending' as TransferStatus,
        bytesTransferred: received,
        speedMbps: 0,
      };
    });
  }

  private emitSessionEvent(
    session: ActiveReceiveSession,
    type: TransferProgressEvent['type'],
    currentFileIndex = 0,
    fileSha256?: { fileId: string; sha256: string },
    errorMessage?: string,
    statusNote?: string,
    hasIncompletePart = false
  ): void {
    // Keep text-only sessions in the Text thread without polluting file transfers.
    if (session.files.length > 0 && session.files.every((f) => f.kind === 'text')) {
      return;
    }
    const bytesTransferred = this.sumReceived(session);
    const elapsedSec = Math.max(0.1, (Date.now() - session.startedAtMs) / 1000);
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

    this.options.onTransferEvent({
      type,
      sessionId: session.sessionId,
      direction: 'received',
      peerId: session.senderId,
      peerName: session.senderName,
      peerType: session.senderType,
      peerIp: session.senderIp,
      folderName: session.folderName,
      completedFilesCount: session.completedFiles.size,
      files: session.files,
      fileStates: this.buildFileStates(session),
      currentFileIndex,
      totalBytes: session.totalBytes,
      bytesTransferred,
      speedMbps,
      etaSeconds,
      timestampIso: new Date().toISOString(),
      errorMessage,
      statusNote,
      skippedCount: session.skippedFileIds.length,
      alreadyExistsCount: session.alreadyExistsFileIds.length,
      hasIncompletePart,
      fileSha256,
    });
  }

  private buildDiscoveryInfo(): DiscoveryPacket {
    const id = this.options.getIdentity();
    return {
      app: APP_ID,
      v: PROTOCOL_VERSION,
      id: id.id,
      name: id.name,
      type: toWireDeviceType(id.type),
      port: id.port,
    };
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      sendJson(res, 400, { error: 'Malformed request URL.' });
      return;
    }
    const { pathname, searchParams } = parsedUrl;

    // GET /info -> returns exact discovery JSON
    if (method === 'GET' && pathname === '/info') {
      sendJson(res, 200, this.buildDiscoveryInfo());
      return;
    }

    // POST /hello -> QR scanner sends its discovery JSON so both sides list each other
    if (method === 'POST' && pathname === '/hello') {
      await this.handleHello(req, res);
      return;
    }

    // POST /preflight -> checks name+size matches only before hashing
    if (method === 'POST' && pathname === '/preflight') {
      await this.handlePreflight(req, res);
      return;
    }

    // POST /request -> exact localdrop transfer request { id, name, files:[{fileId,name,size}] }
    if (method === 'POST' && pathname === '/request') {
      await this.handleTransferRequest(req, res);
      return;
    }

    // GET /upload-status?token=&fileId= -> returns { received } for auto-resume
    if (method === 'GET' && pathname === '/upload-status') {
      await this.handleUploadStatus(res, searchParams.get('token'), searchParams.get('fileId') ?? '');
      return;
    }

    // POST /upload?token=&fileId=&offset= -> raw file stream upload (supports append resume)
    if (method === 'POST' && pathname === '/upload') {
      const token = searchParams.get('token');
      const fileId = searchParams.get('fileId') ?? '';
      const offsetParam = searchParams.get('offset');
      await this.handleFileUpload(req, res, token, fileId, offsetParam);
      return;
    }

    // POST /commit?token=&fileId= -> verify size + SHA-256 before atomic rename/replace
    if (method === 'POST' && pathname === '/commit') {
      const token = searchParams.get('token');
      const fileId = searchParams.get('fileId') ?? '';
      await this.handleFileCommit(req, res, token, fileId);
      return;
    }

    // POST /cancel?token=&fileId= -> cancel active transfer session (or single fileId) and delete .part files
    if (method === 'POST' && pathname === '/cancel') {
      await this.handleCancel(res, searchParams.get('token'), searchParams.get('fileId'));
      return;
    }

    // GET|HEAD /stream/<streamId>/<fileName>?key=<key> -> direct disk streaming with Range (206)
    if ((method === 'GET' || method === 'HEAD') && pathname.startsWith('/stream/')) {
      await this.handleMediaStream(req, res, pathname, searchParams, method === 'HEAD');
      return;
    }

    // POST /stream-request -> incoming media stream offer { id, name, streamId, fileName, size, mime, url }
    if (method === 'POST' && pathname === '/stream-request') {
      await this.handleStreamRequest(req, res);
      return;
    }

    // POST /stream-stop -> stop notification { streamId }
    if (method === 'POST' && pathname === '/stream-stop') {
      await this.handleStreamStop(req, res);
      return;
    }

    sendJson(res, 404, { error: 'Not found.' });
  }

  private async handleMediaStream(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    searchParams: URLSearchParams,
    headOnly: boolean
  ): Promise<void> {
    const match = /^\/stream\/([a-zA-Z0-9_-]+)\/([^/]+)$/.exec(pathname);
    if (!match) {
      sendJson(res, 404, { error: 'Stream not found.' });
      return;
    }

    const streamId = match[1];
    let requestedFileName: string;
    try {
      requestedFileName = decodeURIComponent(match[2]);
    } catch {
      sendJson(res, 400, { error: 'Malformed file name.' });
      return;
    }

    const hosted = this.hostedStreams.get(streamId);
    if (!hosted || !hosted.active) {
      sendJson(res, 404, { error: 'Stream is no longer active.' });
      return;
    }

    const providedKey = searchParams.get('key') ?? '';
    if (!tokenHashesEqual(providedKey, hosted.keyHash)) {
      sendJson(res, 403, { error: 'Invalid or missing stream key.' });
      return;
    }

    // Strictly serve ONLY the exact registered file name
    if (requestedFileName !== hosted.safeFileName) {
      sendJson(res, 404, { error: 'Requested file does not match active stream.' });
      return;
    }

    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(hosted.filePath);
      if (!stat.isFile()) {
        sendJson(res, 404, { error: 'Stream file is unavailable.' });
        return;
      }
    } catch {
      sendJson(res, 404, { error: 'Stream file is unavailable.' });
      return;
    }

    const totalSize = stat.size;
    const rangeResult = parseByteRange(
      typeof req.headers.range === 'string' ? req.headers.range : undefined,
      totalSize
    );

    const asciiFallback = hosted.safeFileName.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, "'");
    const commonHeaders: http.OutgoingHttpHeaders = {
      'Content-Type': hosted.mime || 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': `inline; filename="${asciiFallback}"`,
    };

    if (rangeResult === 'unsatisfiable') {
      res.writeHead(416, {
        ...commonHeaders,
        'Content-Range': `bytes */${totalSize}`,
        'Content-Length': 0,
      });
      res.end();
      return;
    }

    const isPartial = rangeResult !== null;
    const start = isPartial ? rangeResult.start : 0;
    const end = isPartial ? rangeResult.end : Math.max(0, totalSize - 1);
    const contentLength = totalSize === 0 ? 0 : end - start + 1;

    const responseHeaders: http.OutgoingHttpHeaders = {
      ...commonHeaders,
      'Content-Length': contentLength,
    };
    if (isPartial) {
      responseHeaders['Content-Range'] = `bytes ${start}-${end}/${totalSize}`;
    }

    res.writeHead(isPartial ? 206 : 200, responseHeaders);

    if (headOnly || totalSize === 0 || contentLength === 0) {
      res.end();
      return;
    }

    const readStream = fs.createReadStream(hosted.filePath, {
      start,
      end,
      highWaterMark: STREAM_READ_HIGH_WATER_MARK,
    });
    hosted.activeReadStreams.add(readStream);

    const cleanup = () => {
      hosted.activeReadStreams.delete(readStream);
      if (!readStream.destroyed) readStream.destroy();
    };

    res.once('close', cleanup);
    readStream.once('error', () => {
      cleanup();
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Unable to read stream file.' });
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });
    readStream.once('end', () => {
      hosted.activeReadStreams.delete(readStream);
    });

    readStream.pipe(res);
  }

  private async handleStreamRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    let rawBody: unknown;
    try {
      rawBody = await readJsonBody(req, 64 * 1024);
    } catch {
      sendJson(res, 400, { error: 'Invalid stream request body.' });
      return;
    }

    const parsed = StreamRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      sendJson(res, 400, {
        error: 'Stream request validation failed.',
        details: parsed.error.issues[0]?.message,
      });
      return;
    }

    const payload = parsed.data;
    if (!isValidStreamUrl(payload.url, payload.streamId)) {
      sendJson(res, 400, { error: 'Stream URL is not a valid localdrop HTTP stream.' });
      return;
    }

    const senderIp = formatPeerIp(req.socket.remoteAddress);
    const parsedUrl = new URL(payload.url);
    const senderPort = Number(parsedUrl.port) || 45455;
    const timeoutMs = this.options.streamRequestTimeoutMs ?? STREAM_REQUEST_TIMEOUT_MS;
    const now = Date.now();
    const safeName = sanitizeFileName(payload.fileName);

    const incoming: IncomingStreamRequest = {
      streamId: payload.streamId,
      senderId: payload.id,
      senderName: payload.name,
      senderType: 'phone',
      senderIp,
      fileName: safeName,
      size: payload.size,
      mime: payload.mime,
      url: payload.url,
      requestedAtIso: new Date(now).toISOString(),
      expiresAtMs: now + timeoutMs,
    };

    const outcome = await new Promise<StreamDecisionOutcome>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingStreams.delete(payload.streamId);
        this.options.onStreamEvent?.({
          type: 'incoming-expired',
          streamId: payload.streamId,
          message: `Stream request from ${payload.name} expired.`,
        });
        resolve({ accepted: false, reason: 'expired' });
      }, timeoutMs);

      req.once('close', () => {
        if (!res.writableEnded && this.pendingStreams.has(payload.streamId)) {
          clearTimeout(timer);
          this.pendingStreams.delete(payload.streamId);
          this.options.onStreamEvent?.({
            type: 'incoming-stopped',
            streamId: payload.streamId,
            message: `${payload.name} cancelled the stream request.`,
          });
          resolve({ accepted: false, reason: 'stopped' });
        }
      });

      this.pendingStreams.set(payload.streamId, { request: incoming, resolve, timer });
      this.options.onIncomingStreamRequest?.(incoming);
    });

    if (!outcome.accepted) {
      const statusCode =
        outcome.reason === 'expired' ? 408 : outcome.reason === 'stopped' ? 409 : 403;
      const reasonText =
        outcome.reason === 'expired'
          ? 'Stream request expired.'
          : outcome.reason === 'stopped'
            ? 'Stream stopped by sender.'
            : 'Stream declined by recipient.';
      sendJson(res, statusCode, { accepted: false, reason: reasonText });
      return;
    }

    this.activeReceivedStreams.set(payload.streamId, {
      streamId: payload.streamId,
      peerIp: senderIp,
      peerPort: senderPort,
    });
    sendJson(res, 200, { accepted: true, streamId: payload.streamId });
    this.options.onStreamAccepted?.(incoming);
  }

  private async handleStreamStop(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    let rawBody: unknown;
    try {
      rawBody = await readJsonBody(req, 16 * 1024);
    } catch {
      sendJson(res, 400, { error: 'Invalid stream-stop payload.' });
      return;
    }

    const parsed = StreamStopSchema.safeParse(rawBody);
    if (!parsed.success) {
      sendJson(res, 400, { error: 'Invalid streamId.' });
      return;
    }

    const { streamId } = parsed.data;
    const pending = this.pendingStreams.get(streamId);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingStreams.delete(streamId);
      pending.resolve({ accepted: false, reason: 'stopped' });
      this.options.onStreamEvent?.({
        type: 'incoming-stopped',
        streamId,
        message: 'Sender stopped the stream.',
      });
    }

    if (this.activeReceivedStreams.has(streamId)) {
      this.activeReceivedStreams.delete(streamId);
      this.options.onStreamEvent?.({
        type: 'incoming-stopped',
        streamId,
        message: 'Stream ended by sender.',
      });
    }

    const hostedResult = this.stopHostedStream(streamId);
    if (hostedResult.stopped) {
      this.options.onStreamEvent?.({
        type: 'outgoing-stopped',
        streamId,
        message: 'Stream stopped by the other device.',
      });
    }

    sendJson(res, 200, { ok: true, streamId });
  }

  private async handleHello(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let rawBody: unknown;
    try {
      rawBody = await readJsonBody(req, 32 * 1024);
    } catch {
      sendJson(res, 400, { error: 'Invalid hello payload.' });
      return;
    }

    const parsed = DiscoveryPacketSchema.safeParse(rawBody);
    if (!parsed.success) {
      sendJson(res, 400, { error: 'Invalid peer discovery JSON.' });
      return;
    }

    const packet = parsed.data;
    const identity = this.options.getIdentity();
    if (packet.id !== identity.id) {
      const senderIp = formatPeerIp(req.socket.remoteAddress);
      const peer: PeerDevice = {
        id: packet.id,
        name: packet.name,
        type: fromWireDeviceType(packet.type),
        os: packet.type === 'mobile' ? 'Mobile' : 'PC',
        ip: senderIp,
        port: packet.port,
        online: true,
        lastSeenMs: 0,
        source: 'qr',
        version: packet.v,
      };
      this.options.onPeerHello?.(peer);
    }

    sendJson(res, 200, this.buildDiscoveryInfo());
  }

  private async handlePreflight(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    let rawBody: unknown;
    try {
      rawBody = await readJsonBody(req, MAX_JSON_BODY_BYTES);
    } catch (err) {
      sendJson(res, 400, {
        error: err instanceof Error ? err.message : 'Invalid preflight body.',
      });
      return;
    }

    const parsed = PreflightRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      sendJson(res, 400, { error: 'Invalid preflight request.' });
      return;
    }

    const settings = this.options.getSettings();
    const matchingFileIds: string[] = [];

    for (const file of parsed.data.files) {
      try {
        const { targetPath } = resolveTargetFilePath(
          settings.downloadDir,
          parsed.data.folderName,
          settings.preserveFolders,
          file.name,
          file.relativePath
        );
        const stat = await fs.promises.stat(targetPath);
        if (stat.isFile() && stat.size === file.size) {
          matchingFileIds.push(file.fileId);
        }
      } catch {
        // File does not exist yet
      }
    }

    sendJson(res, 200, { matchingFileIds });
  }

  private async handleTransferRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    let rawBody: unknown;
    try {
      rawBody = await readJsonBody(req, MAX_JSON_BODY_BYTES);
    } catch (err) {
      sendJson(res, 400, {
        error: err instanceof Error ? err.message : 'Invalid request body.',
      });
      return;
    }

    const parsed = TransferRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      sendJson(res, 400, {
        error: 'Transfer request validation failed.',
        details: parsed.error.issues[0]?.message,
      });
      return;
    }

    const transferReq = parsed.data;
    const filesMeta: FileMeta[] = transferReq.files.map((item) => {
      const isText = item.kind === 'text';
      const mime = item.mime ?? (isText ? 'text/plain' : inferMimeFromName(item.name));
      return {
        id: item.fileId,
        name: isText ? TEXT_MESSAGE_FILE_NAME : item.name,
        size: item.size,
        mime,
        category: item.category ?? (isText ? 'documents' : inferCategory(item.name, mime)),
        kind: item.kind,
        sha256: item.sha256,
        relativePath: isText ? undefined : item.relativePath,
        mtimeMs: isText ? undefined : item.mtimeMs,
      };
    });

    for (const file of filesMeta) {
      if (file.kind === 'text' && file.size > MAX_TEXT_MESSAGE_BYTES) {
        sendJson(res, 413, {
          accepted: false,
          reason: `Text message exceeds the ${MAX_TEXT_MESSAGE_BYTES / 1024} KB limit.`,
        });
        return;
      }
    }

    const computedTotal = filesMeta.reduce((sum, f) => sum + f.size, 0);
    const diskTotal = filesMeta
      .filter((f) => f.kind !== 'text')
      .reduce((sum, f) => sum + f.size, 0);
    const settings = this.options.getSettings();
    if (diskTotal > 0) {
      const spaceCheck = await hasEnoughFreeSpace(settings.downloadDir, diskTotal);
      if (!spaceCheck.ok) {
        sendJson(res, 507, {
          accepted: false,
          reason: 'Not enough free space in the download folder.',
        });
        return;
      }
    }

    // Check which incoming files already exist BEFORE prompting the user.
    // Hash existing local files ONLY when name and size match (and sender sent sha256).
    const duplicates: DuplicateFilePlan[] = [];
    const identicalSet = new Set<string>();
    const resolvedTargets = new Map<
      string,
      { targetDir: string; targetPath: string; targetName: string; exists: boolean }
    >();

    for (const file of filesMeta) {
      if (file.kind === 'text') {
        continue;
      }
      let resolved: { targetDir: string; targetPath: string; targetName: string };
      try {
        resolved = resolveTargetFilePath(
          settings.downloadDir,
          transferReq.folderName,
          settings.preserveFolders,
          file.name,
          file.relativePath
        );
      } catch (err) {
        sendJson(res, 400, {
          error: err instanceof Error ? err.message : 'Unsafe destination path.',
        });
        return;
      }

      let exists = false;
      let identical = false;
      try {
        const stat = await fs.promises.stat(resolved.targetPath);
        if (stat.isFile()) {
          exists = true;
          if (stat.size === file.size && file.sha256) {
            const existingHash = await computeFileSha256(resolved.targetPath);
            if (existingHash.toLowerCase() === file.sha256.toLowerCase()) {
              identical = true;
              identicalSet.add(file.id);
            }
          }
          duplicates.push({
            fileId: file.id,
            existingPath: resolved.targetPath,
            existingName: path.basename(resolved.targetPath),
            identical,
          });
        }
      } catch {
        exists = false;
      }

      resolvedTargets.set(file.id, { ...resolved, exists });
    }

    const requestId = `req-${crypto.randomBytes(8).toString('hex')}`;
    const incoming: IncomingRequest = {
      id: requestId,
      senderId: transferReq.id,
      senderName: transferReq.name,
      senderType: transferReq.type ? fromWireDeviceType(transferReq.type) : 'phone',
      senderIp: formatPeerIp(req.socket.remoteAddress),
      folderName: transferReq.folderName,
      files: filesMeta,
      totalBytes: computedTotal,
      requestedAtIso: new Date().toISOString(),
      duplicates: duplicates.length > 0 ? duplicates : undefined,
    };

    const autoAccepted =
      settings.autoReceive === 'everyone' ||
      (settings.autoReceive === 'trusted' &&
        Boolean(this.options.isTrustedSender?.(transferReq.id, transferReq.trustToken)));

    const outcome: DecisionOutcome = autoAccepted
      ? { accepted: true }
      : await new Promise<DecisionOutcome>((resolve) => {
          const timer = setTimeout(() => {
            this.pending.delete(requestId);
            resolve({ accepted: false });
          }, REQUEST_TIMEOUT_MS);

          req.once('close', () => {
            if (!res.writableEnded && this.pending.has(requestId)) {
              clearTimeout(timer);
              this.pending.delete(requestId);
              resolve({ accepted: false });
            }
          });

          this.pending.set(requestId, { request: incoming, resolve, timer });
          this.options.onIncomingRequest(incoming);
        });

    if (!outcome.accepted) {
      sendJson(res, 403, { accepted: false, reason: 'Transfer declined by recipient.' });
      return;
    }

    const filePlans = new Map<string, PlannedFileTransfer>();
    const acceptedFileIds: string[] = [];
    const skippedFileIds: string[] = [];
    const alreadyExistsFileIds: string[] = [];
    const resumeOffsets: Record<string, number> = {};
    const receivedByFile = new Map<string, number>();

    for (const file of incoming.files) {
      if (file.kind === 'text') {
        filePlans.set(file.id, {
          fileId: file.id,
          finalPath: '',
          finalName: TEXT_MESSAGE_FILE_NAME,
          partPath: '',
          policy: 'new',
          resumeOffset: 0,
          replacingExisting: false,
          isText: true,
        });
        acceptedFileIds.push(file.id);
        continue;
      }

      const target = resolvedTargets.get(file.id)!;

      // Identical files (same name, size, and SHA-256) are auto-skipped as "Already exists"
      if (identicalSet.has(file.id)) {
        alreadyExistsFileIds.push(file.id);
        skippedFileIds.push(file.id);
        continue;
      }

      // Per-file duplicate choice; auto-receive strictly enforces "keep-both" (never overwrite)
      let policy: DuplicatePolicy | 'new' = 'new';
      if (target.exists) {
        policy = autoAccepted ? 'keep-both' : (outcome.decisions?.[file.id] ?? 'keep-both');
      }

      if (policy === 'skip') {
        skippedFileIds.push(file.id);
        continue;
      }

      let finalPath = target.targetPath;
      let finalName = target.targetName;
      let replacingExisting = false;

      if (policy === 'keep-both') {
        const unique = await findUniqueFilePath(target.targetDir, target.targetName);
        finalPath = unique.filePath;
        finalName = unique.finalName;
      } else if (policy === 'replace') {
        replacingExisting = true;
      }

      const partPath = getPartPath(finalPath);
      const resumeOffset = await checkResumeOffset(partPath, {
        sourceName: file.name,
        relativePath: file.relativePath,
        size: file.size,
        mtimeMs: file.mtimeMs,
      });

      if (resumeOffset > 0) {
        resumeOffsets[file.id] = resumeOffset;
        receivedByFile.set(file.id, resumeOffset);
      }

      filePlans.set(file.id, {
        fileId: file.id,
        finalPath,
        finalName,
        partPath,
        policy,
        resumeOffset,
        replacingExisting,
      });
      acceptedFileIds.push(file.id);
    }

    const sessionId = `sess-${crypto.randomBytes(8).toString('hex')}`;
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = hashToken(token);
    const tokenHex = tokenHash.toString('hex');

    const session: ActiveReceiveSession = {
      sessionId,
      tokenHash,
      tokenHex,
      senderId: incoming.senderId,
      senderName: incoming.senderName,
      senderType: incoming.senderType,
      senderIp: incoming.senderIp,
      downloadDir: path.resolve(settings.downloadDir),
      folderName: incoming.folderName,
      files: incoming.files,
      acceptedFileIds,
      skippedFileIds,
      alreadyExistsFileIds,
      filePlans,
      pendingCommits: new Map(),
      totalBytes: incoming.totalBytes,
      receivedByFile,
      completedFiles: new Set(skippedFileIds),
      cancelledFiles: new Set(),
      cancelReasonByFile: new Map(),
      failedFiles: new Map(),
      speedByFile: new Map(),
      inFlightCount: 0,
      inFlightFiles: new Set(),
      activeUploadByFile: new Map(),
      activeStreams: new Set(),
      activeRequests: new Set(),
      startedAtMs: Date.now(),
      lastProgressEmitMs: Date.now(),
      lastActivityAtMs: Date.now(),
      paused: false,
      expired: false,
      disconnectTimer: null,
      cancelled: false,
      failed: false,
    };

    if (acceptedFileIds.length === 0) {
      const note =
        alreadyExistsFileIds.length === incoming.files.length
          ? 'Already exists'
          : skippedFileIds.length > 0
            ? 'Skipped existing files'
            : undefined;
      this.emitSessionEvent(session, 'completed', 0, undefined, undefined, note, false);
    } else {
      this.sessions.set(sessionId, session);
      this.sessionsByToken.set(tokenHex, session);
      this.emitSessionEvent(session, 'started', 0);
    }

    let issuedTrustToken: string | undefined;
    if (!autoAccepted && outcome.trustSender && this.options.trustSender) {
      issuedTrustToken = await this.options.trustSender({
        id: incoming.senderId,
        name: incoming.senderName,
        type: incoming.senderType,
      });
    }

    if (autoAccepted) {
      const isText = incoming.files.length > 0 && incoming.files.every((f) => f.kind === 'text');
      this.options.onAutoAccepted?.({
        senderId: incoming.senderId,
        senderName: incoming.senderName,
        senderType: incoming.senderType,
        senderIp: incoming.senderIp,
        folderName: incoming.folderName,
        fileCount: incoming.files.length,
        isText,
        totalBytes: incoming.totalBytes,
        timestampIso: new Date().toISOString(),
      });
    }

    const response: TransferAcceptResponse = {
      token,
      accepted: true,
      acceptedFileIds,
      skippedFileIds: skippedFileIds.length > 0 ? skippedFileIds : undefined,
      alreadyExistsFileIds: alreadyExistsFileIds.length > 0 ? alreadyExistsFileIds : undefined,
      resumeOffsets: Object.keys(resumeOffsets).length > 0 ? resumeOffsets : undefined,
      trustToken: issuedTrustToken,
    };
    sendJson(res, 200, response);
  }

  private async handleCancel(
    res: http.ServerResponse,
    token: string | null,
    rawFileId: string | null = null
  ): Promise<void> {
    const session = this.findSessionByToken(token);
    if (!session) {
      sendJson(res, 401, { error: 'Invalid or missing session token.' });
      return;
    }

    if (rawFileId !== null && rawFileId !== '') {
      const fidOk = SafeIdSchema.safeParse(rawFileId);
      if (!fidOk.success) {
        sendJson(res, 400, { error: 'Invalid file identifier.' });
        return;
      }
      const exists = session.files.some((f) => f.id === fidOk.data);
      if (!exists) {
        sendJson(res, 404, { error: 'File does not belong to this session.' });
        return;
      }
      await this.cancelSessionFile(session, fidOk.data, 'Cancelled by sender.');
      sendJson(res, 200, { cancelled: true, fileId: fidOk.data });
      return;
    }

    session.cancelled = true;
    for (const f of session.files) {
      if (!session.completedFiles.has(f.id) && !session.failedFiles.has(f.id)) {
        session.cancelledFiles.add(f.id);
        session.cancelReasonByFile.set(f.id, 'Cancelled by sender.');
      }
    }
    this.clearDisconnectTimer(session);
    await this.abortSessionStreamsAndWait(session);
    const parts = this.collectSessionPartPaths(session);
    if (parts.length > 0) {
      await removePartFilesOnly(session.downloadDir, parts);
    }
    this.incompleteParts.delete(session.sessionId);
    this.emitSessionEvent(session, 'cancelled', 0, undefined, 'Cancelled by sender.');
    this.removeSession(session);
    sendJson(res, 200, { cancelled: true });
  }

  private async handleUploadStatus(
    res: http.ServerResponse,
    rawToken: string | null,
    rawFileId: string
  ): Promise<void> {
    const session = this.findSessionByToken(rawToken);
    if (!session) {
      sendJson(res, 401, { error: 'Invalid or expired session token.' });
      return;
    }

    const fidOk = SafeIdSchema.safeParse(rawFileId);
    if (!fidOk.success) {
      sendJson(res, 400, { error: 'Invalid file identifier.' });
      return;
    }

    const fileMeta = session.files.find((f) => f.id === fidOk.data);
    if (!fileMeta) {
      sendJson(res, 404, { error: 'File does not belong to this session.' });
      return;
    }

    if (session.cancelledFiles.has(fidOk.data)) {
      sendJson(res, 409, { error: 'File transfer was cancelled.' });
      return;
    }

    session.lastActivityAtMs = Date.now();
    if (session.paused && session.inFlightCount === 0) {
      // Refresh the 10-minute deadline while reconnecting
      this.scheduleDisconnectExpiry(session);
    }

    if (session.completedFiles.has(fidOk.data)) {
      sendJson(res, 200, { received: fileMeta.size });
      return;
    }

    const plan = session.filePlans.get(fidOk.data);
    if (!plan || plan.isText || fileMeta.kind === 'text') {
      sendJson(res, 200, { received: 0 });
      return;
    }

    let received = 0;
    try {
      const stat = await fs.promises.stat(plan.partPath);
      if (stat.isFile() && stat.size > 0) {
        received = Math.min(stat.size, fileMeta.size);
      }
    } catch {
      received = 0;
    }

    plan.resumeOffset = received;
    if (received > 0) {
      session.receivedByFile.set(fileMeta.id, received);
    }
    sendJson(res, 200, { received });
  }

  private async handleFileUpload(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawToken: string | null,
    rawFileId: string,
    rawOffsetParam: string | null = null
  ): Promise<void> {
    const session = this.findSessionByToken(rawToken);
    if (!session) {
      sendJson(res, 401, { error: 'Invalid or missing session token.' });
      return;
    }

    const fidOk = SafeIdSchema.safeParse(rawFileId);
    if (!fidOk.success) {
      sendJson(res, 400, { error: 'Invalid file identifier.' });
      return;
    }

    if (session.cancelled || session.expired) {
      sendJson(res, 409, { error: 'Transfer session is no longer active.' });
      return;
    }

    const fileIndex = session.files.findIndex((f) => f.id === fidOk.data);
    if (fileIndex < 0) {
      sendJson(res, 404, { error: 'File does not belong to this session.' });
      return;
    }

    if (session.cancelledFiles.has(fidOk.data)) {
      sendJson(res, 409, { error: 'File transfer was cancelled.' });
      return;
    }

    if (session.completedFiles.has(fidOk.data)) {
      sendJson(res, 409, { error: 'File was already received or skipped.' });
      return;
    }

    const plan = session.filePlans.get(fidOk.data);
    if (!plan) {
      sendJson(res, 409, { error: 'File was skipped by recipient.' });
      return;
    }

    // If a stalled previous upload socket for the same fileId hasn't closed yet on fast reconnect, tear it down first
    const priorUpload = session.activeUploadByFile.get(fidOk.data);
    if (priorUpload) {
      priorUpload.req.destroy();
      priorUpload.stream.destroy();
      await new Promise<void>((resolve) => {
        if (priorUpload.stream.closed || priorUpload.stream.destroyed) {
          resolve();
          return;
        }
        const t = setTimeout(resolve, 250);
        priorUpload.stream.once('close', () => {
          clearTimeout(t);
          resolve();
        });
      });
    }

    if (session.inFlightCount >= MAX_CONCURRENT_FILES) {
      sendJson(res, 429, { error: `Maximum ${MAX_CONCURRENT_FILES} concurrent file streams.` });
      return;
    }

    const fileMeta = session.files[fileIndex];
    if (fileMeta.kind === 'text' || plan.isText) {
      await this.handleTextUpload(req, res, session, fileIndex, fileMeta, rawOffsetParam);
      return;
    }
    let parsedQueryOffset: number | null = null;
    if (rawOffsetParam !== null) {
      const n = Number(rawOffsetParam);
      if (!Number.isSafeInteger(n) || n < 0 || n > fileMeta.size) {
        sendJson(res, 400, { error: 'Invalid upload resume offset.' });
        return;
      }
      parsedQueryOffset = n;
    }

    const requestedStart = parseContentRangeStart(
      typeof req.headers['content-range'] === 'string'
        ? req.headers['content-range']
        : undefined
    );

    const startOffset =
      parsedQueryOffset !== null
        ? parsedQueryOffset
        : plan.resumeOffset > 0 && requestedStart === plan.resumeOffset
          ? plan.resumeOffset
          : 0;

    if (startOffset > 0) {
      try {
        const partStat = await fs.promises.stat(plan.partPath);
        if (!partStat.isFile() || partStat.size < startOffset) {
          sendJson(res, 409, { error: 'Cannot resume: .part file is smaller than requested offset.' });
          return;
        }
      } catch {
        sendJson(res, 409, { error: 'Cannot resume: .part file not found.' });
        return;
      }
    }

    // Active upload cancels pause state and clears the 10-minute disconnect timer
    this.clearDisconnectTimer(session);
    const wasPaused = session.paused;
    session.paused = false;
    session.lastActivityAtMs = Date.now();
    if (wasPaused) {
      this.emitSessionEvent(session, 'progress', fileIndex);
    }

    const deferCommit = req.headers['x-localdrop-defer-commit'] === '1';
    const settings = this.options.getSettings();

    let partHandle: fs.promises.FileHandle;
    try {
      const opened = await openPartFile(session.downloadDir, plan.finalPath, startOffset);
      partHandle = opened.handle;
      plan.partPath = opened.partPath;
      await writePartMeta(plan.partPath, {
        sourceName: fileMeta.name,
        relativePath: fileMeta.relativePath,
        size: fileMeta.size,
        mtimeMs: fileMeta.mtimeMs,
      });
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Unable to open temporary .part file.',
      });
      return;
    }

    const bufferSize =
      fileMeta.size > 0 && fileMeta.size < STREAM_BUFFER_BYTES
        ? Math.max(64 * 1024, fileMeta.size)
        : STREAM_BUFFER_BYTES;

    const hasher = settings.verifySha256 || fileMeta.sha256 ? crypto.createHash('sha256') : null;
    if (hasher && startOffset > 0) {
      try {
        await hashFilePrefix(plan.partPath, hasher, startOffset, bufferSize);
      } catch (err) {
        await partHandle.close().catch(() => {});
        sendJson(res, 500, {
          error: err instanceof Error ? err.message : 'Unable to verify existing .part bytes.',
        });
        return;
      }
    }

    const writeStream = partHandle.createWriteStream({
      autoClose: true,
      start: startOffset,
      highWaterMark: bufferSize,
    });

    session.inFlightCount += 1;
    session.inFlightFiles.add(fidOk.data);
    session.activeStreams.add(writeStream);
    session.activeRequests.add(req);
    session.activeUploadByFile.set(fidOk.data, { req, stream: writeStream });

    const fileStartedAtMs = Date.now();
    let fileBytesWritten = startOffset;
    const meter = new Transform({
      highWaterMark: bufferSize,
      transform: (chunk: Buffer, _encoding, callback) => {
        if (session.cancelled || session.expired || session.cancelledFiles.has(fileMeta.id)) {
          callback(new Error('Transfer cancelled.'));
          return;
        }
        fileBytesWritten += chunk.length;
        if (fileBytesWritten > fileMeta.size) {
          callback(new Error('Incoming stream exceeded declared file size.'));
          return;
        }
        hasher?.update(chunk);
        session.receivedByFile.set(fileMeta.id, fileBytesWritten);
        const fileElapsedSec = Math.max(0.05, (Date.now() - fileStartedAtMs) / 1000);
        const fileMbps = Number(
          ((fileBytesWritten - startOffset) / (1024 * 1024) / fileElapsedSec).toFixed(1)
        );
        session.speedByFile.set(fileMeta.id, fileMbps);

        const now = Date.now();
        if (now - session.lastProgressEmitMs >= PROGRESS_EMIT_INTERVAL_MS) {
          session.lastProgressEmitMs = now;
          this.emitSessionEvent(session, 'progress', fileIndex);
        }
        callback(null, chunk);
      },
    });

    let freedInFinally = false;
    const releaseUploadSlot = () => {
      if (freedInFinally) return;
      freedInFinally = true;
      session.inFlightCount = Math.max(0, session.inFlightCount - 1);
      session.inFlightFiles.delete(fidOk.data);
      session.activeStreams.delete(writeStream);
      session.activeRequests.delete(req);
      const current = session.activeUploadByFile.get(fidOk.data);
      if (current?.stream === writeStream) {
        session.activeUploadByFile.delete(fidOk.data);
      }
    };

    try {
      await pipeline(req, meter, writeStream);

      if (session.cancelled || session.cancelledFiles.has(fileMeta.id)) {
        releaseUploadSlot();
        if (!res.headersSent) {
          sendJson(res, 409, { error: 'File transfer was cancelled.' });
        }
        return;
      }

      if (fileBytesWritten !== fileMeta.size) {
        releaseUploadSlot();
        await this.pauseSessionOnDisconnect(session, fileIndex, fileMeta.id, plan, writeStream);
        sendJson(res, 499, {
          error: 'Upload paused before full file was received. .part file retained.',
          bytesReceived: fileBytesWritten,
        });
        return;
      }

      // Verify final size on disk before renaming or committing
      const diskStat = await fs.promises.stat(plan.partPath).catch(() => null);
      if (!diskStat || !diskStat.isFile() || diskStat.size !== fileMeta.size) {
        releaseUploadSlot();
        await this.pauseSessionOnDisconnect(session, fileIndex, fileMeta.id, plan, writeStream);
        sendJson(res, 422, {
          error: 'Staged .part file size did not match expected file size.',
          bytesReceived: diskStat?.size ?? 0,
        });
        return;
      }

      const fileElapsedSec = Math.max(0.05, (Date.now() - fileStartedAtMs) / 1000);
      session.speedByFile.set(
        fileMeta.id,
        Number(((fileBytesWritten - startOffset) / (1024 * 1024) / fileElapsedSec).toFixed(1))
      );

      const digest = hasher?.digest('hex');
      session.receivedByFile.set(fileMeta.id, fileBytesWritten);

      if (deferCommit) {
        session.pendingCommits.set(fileMeta.id, {
          partPath: plan.partPath,
          finalPath: plan.finalPath,
          finalName: plan.finalName,
          actualSha256: digest,
          bytesReceived: fileBytesWritten,
        });
        releaseUploadSlot();
        sendJson(res, 200, {
          ok: true,
          pendingCommit: true,
          fileId: fileMeta.id,
          bytesReceived: fileBytesWritten,
          sha256: digest,
        });
        return;
      }

      // Immediate finalize for minimal localdrop clients without commit step
      if (fileMeta.sha256 && digest && digest.toLowerCase() !== fileMeta.sha256.toLowerCase()) {
        releaseUploadSlot();
        this.markSessionIncomplete(
          session,
          fileIndex,
          'Checksum mismatch. Existing file kept untouched.',
          fileMeta.id
        );
        sendJson(res, 422, { error: 'SHA-256 checksum mismatch.' });
        return;
      }

      await safeAtomicReplace(session.downloadDir, plan.partPath, plan.finalPath);
      releaseUploadSlot();
      this.finalizeFileSuccess(session, fileIndex, fileMeta, digest);

      sendJson(res, 200, {
        ok: true,
        fileId: fileMeta.id,
        savedAs: plan.finalName,
        folder: session.folderName,
        bytesReceived: fileBytesWritten,
        sha256: digest,
      });
    } catch {
      writeStream.destroy();
      releaseUploadSlot();

      const fileCancelled = session.cancelledFiles.has(fileMeta.id);
      if (!session.cancelled && !session.expired && !session.failed && !fileCancelled) {
        await this.pauseSessionOnDisconnect(session, fileIndex, fileMeta.id, plan, writeStream);
      }

      if (!res.headersSent) {
        sendJson(res, session.cancelled || fileCancelled ? 409 : 499, {
          error:
            session.cancelled || fileCancelled
              ? 'Transfer cancelled.'
              : 'Connection lost. Waiting for reconnect; .part file retained.',
        });
      }
    } finally {
      releaseUploadSlot();
    }
  }

  private emitReceivedTextMessage(
    session: ActiveReceiveSession,
    fileMeta: FileMeta,
    text: string,
    size: number
  ): void {
    this.options.onTextMessage?.({
      id: `txt-${session.sessionId}-${fileMeta.id}`,
      direction: 'received',
      peerId: session.senderId,
      peerName: session.senderName,
      peerType: session.senderType,
      peerIp: session.senderIp,
      text,
      size,
      timestampIso: new Date().toISOString(),
    });
  }

  private async handleTextUpload(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    session: ActiveReceiveSession,
    fileIndex: number,
    fileMeta: FileMeta,
    rawOffsetParam: string | null
  ): Promise<void> {
    if (fileMeta.size > MAX_TEXT_MESSAGE_BYTES) {
      sendJson(res, 413, {
        error: `Text message exceeds the ${MAX_TEXT_MESSAGE_BYTES / 1024} KB limit.`,
      });
      return;
    }

    const requestedStart = parseContentRangeStart(
      typeof req.headers['content-range'] === 'string'
        ? req.headers['content-range']
        : undefined
    );
    if ((rawOffsetParam !== null && rawOffsetParam !== '0') || (requestedStart !== null && requestedStart > 0)) {
      sendJson(res, 400, { error: 'Text messages do not support resumed offsets.' });
      return;
    }

    this.clearDisconnectTimer(session);
    session.paused = false;
    session.lastActivityAtMs = Date.now();
    session.inFlightCount += 1;
    session.inFlightFiles.add(fileMeta.id);
    session.activeRequests.add(req);

    const deferCommit = req.headers['x-localdrop-defer-commit'] === '1';

    try {
      const payload = await new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let total = 0;

        req.on('data', (chunk: Buffer) => {
          if (session.cancelled || session.expired || session.cancelledFiles.has(fileMeta.id)) {
            req.destroy();
            reject(new Error('Transfer cancelled.'));
            return;
          }
          total += chunk.length;
          if (total > MAX_TEXT_MESSAGE_BYTES || total > fileMeta.size) {
            req.destroy();
            reject(
              new Error(
                total > MAX_TEXT_MESSAGE_BYTES
                  ? `Text message exceeds the ${MAX_TEXT_MESSAGE_BYTES / 1024} KB limit.`
                  : 'Incoming text exceeded declared size.'
              )
            );
            return;
          }
          chunks.push(chunk);
        });

        req.on('end', () => resolve(Buffer.concat(chunks, total)));
        req.on('error', reject);
        req.on('aborted', () => reject(new Error('Text upload aborted.')));
      });

      if (session.cancelled || session.cancelledFiles.has(fileMeta.id)) {
        if (!res.headersSent) {
          sendJson(res, 409, { error: 'Text message transfer was cancelled.' });
        }
        return;
      }

      if (payload.length !== fileMeta.size) {
        sendJson(res, 422, {
          error: 'Received text byte length did not match declared size.',
          bytesReceived: payload.length,
        });
        return;
      }

      const digest = crypto.createHash('sha256').update(payload).digest('hex');
      const textContent = payload.toString('utf8');
      session.receivedByFile.set(fileMeta.id, payload.length);

      if (deferCommit) {
        session.pendingCommits.set(fileMeta.id, {
          partPath: '',
          finalPath: '',
          finalName: fileMeta.name,
          actualSha256: digest,
          bytesReceived: payload.length,
          isText: true,
          textContent,
        });
        sendJson(res, 200, {
          ok: true,
          pendingCommit: true,
          fileId: fileMeta.id,
          kind: 'text',
          bytesReceived: payload.length,
          sha256: digest,
        });
        return;
      }

      if (fileMeta.sha256 && digest.toLowerCase() !== fileMeta.sha256.toLowerCase()) {
        session.failedFiles.set(fileMeta.id, 'SHA-256 checksum mismatch.');
        if (this.isSessionResolved(session)) {
          await this.finishResolvedSession(session, fileIndex, 'SHA-256 checksum mismatch.');
        }
        sendJson(res, 422, { error: 'SHA-256 checksum mismatch.' });
        return;
      }

      this.emitReceivedTextMessage(session, fileMeta, textContent, payload.length);
      this.finalizeFileSuccess(session, fileIndex, fileMeta, digest);

      sendJson(res, 200, {
        ok: true,
        fileId: fileMeta.id,
        kind: 'text',
        bytesReceived: payload.length,
        sha256: digest,
      });
    } catch (err) {
      if (!res.headersSent) {
        const msg = err instanceof Error ? err.message : 'Text upload failed.';
        const status = msg.includes('limit')
          ? 413
          : session.cancelled || session.cancelledFiles.has(fileMeta.id)
            ? 409
            : 400;
        sendJson(res, status, { error: msg });
      }
    } finally {
      session.inFlightCount = Math.max(0, session.inFlightCount - 1);
      session.inFlightFiles.delete(fileMeta.id);
      session.activeRequests.delete(req);
    }
  }

  private async handleFileCommit(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawToken: string | null,
    rawFileId: string
  ): Promise<void> {
    const session = this.findSessionByToken(rawToken);
    if (!session) {
      sendJson(res, 401, { error: 'Invalid or missing session token.' });
      return;
    }

    const fidOk = SafeIdSchema.safeParse(rawFileId);
    if (!fidOk.success) {
      sendJson(res, 400, { error: 'Invalid file identifier.' });
      return;
    }

    if (session.cancelledFiles.has(fidOk.data)) {
      sendJson(res, 409, { error: 'File transfer was cancelled.' });
      return;
    }

    const pending = session.pendingCommits.get(fidOk.data);
    if (!pending) {
      sendJson(res, 404, { error: 'No staged .part file waiting to commit.' });
      return;
    }

    const fileIndex = session.files.findIndex((f) => f.id === fidOk.data);
    const fileMeta = session.files[fileIndex];

    let rawBody: unknown;
    try {
      rawBody = await readJsonBody(req, 64 * 1024);
    } catch {
      sendJson(res, 400, { error: 'Invalid commit payload.' });
      return;
    }

    const parsed = CommitFileRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      sendJson(res, 400, { error: 'Invalid commit checksum format.' });
      return;
    }

    if (pending.isText) {
      const expectedSha = parsed.data.sha256 ?? fileMeta.sha256;
      const actualSha = pending.actualSha256;
      if (expectedSha && actualSha && expectedSha.toLowerCase() !== actualSha.toLowerCase()) {
        session.pendingCommits.delete(fidOk.data);
        session.failedFiles.set(fileMeta.id, 'SHA-256 checksum mismatch.');
        if (this.isSessionResolved(session)) {
          await this.finishResolvedSession(session, fileIndex, 'SHA-256 checksum mismatch.');
        }
        sendJson(res, 422, { error: 'SHA-256 checksum mismatch.' });
        return;
      }
      session.pendingCommits.delete(fidOk.data);
      this.emitReceivedTextMessage(session, fileMeta, pending.textContent ?? '', pending.bytesReceived);
      this.finalizeFileSuccess(session, fileIndex, fileMeta, actualSha);
      sendJson(res, 200, {
        ok: true,
        fileId: fileMeta.id,
        kind: 'text',
        bytesReceived: pending.bytesReceived,
        sha256: actualSha,
      });
      return;
    }

    try {
      const partStat = await fs.promises.stat(pending.partPath);
      if (!partStat.isFile() || partStat.size !== fileMeta.size) {
        this.markSessionIncomplete(
          session,
          fileIndex,
          'Staged file size mismatch. Existing file kept untouched.',
          fileMeta.id
        );
        sendJson(res, 422, { error: 'Staged file size does not match expected size.' });
        return;
      }
    } catch {
      this.markSessionIncomplete(session, fileIndex, 'Staged .part file missing.', fileMeta.id);
      sendJson(res, 422, { error: 'Staged .part file missing.' });
      return;
    }

    const expectedSha = parsed.data.sha256 ?? fileMeta.sha256;
    let actualSha = pending.actualSha256;
    if (expectedSha && !actualSha) {
      try {
        actualSha = await computeFileSha256(pending.partPath);
      } catch {
        this.markSessionIncomplete(
          session,
          fileIndex,
          'Failed to verify staged file checksum.',
          fileMeta.id
        );
        sendJson(res, 500, { error: 'Checksum verification failed.' });
        return;
      }
    }

    if (expectedSha && actualSha && expectedSha.toLowerCase() !== actualSha.toLowerCase()) {
      this.markSessionIncomplete(
        session,
        fileIndex,
        'SHA-256 mismatch. Existing file kept untouched.',
        fileMeta.id
      );
      sendJson(res, 422, {
        error: 'SHA-256 checksum mismatch. Existing file kept untouched.',
      });
      return;
    }

    try {
      await safeAtomicReplace(session.downloadDir, pending.partPath, pending.finalPath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to finalize received file.';
      this.markSessionIncomplete(session, fileIndex, msg, fileMeta.id);
      sendJson(res, 500, { error: msg });
      return;
    }

    session.pendingCommits.delete(fidOk.data);
    this.finalizeFileSuccess(session, fileIndex, fileMeta, actualSha);

    sendJson(res, 200, {
      ok: true,
      fileId: fileMeta.id,
      savedAs: pending.finalName,
      folder: session.folderName,
      bytesReceived: pending.bytesReceived,
      sha256: actualSha,
    });
  }

  private finalizeFileSuccess(
    session: ActiveReceiveSession,
    fileIndex: number,
    fileMeta: FileMeta,
    digest?: string
  ): void {
    session.completedFiles.add(fileMeta.id);
    session.receivedByFile.set(fileMeta.id, fileMeta.size);
    if (digest) {
      fileMeta.sha256 = digest;
    }

    if (this.isSessionResolved(session)) {
      void this.finishResolvedSession(session, fileIndex);
    } else {
      session.lastProgressEmitMs = Date.now();
      this.emitSessionEvent(
        session,
        'file-complete',
        fileIndex,
        digest ? { fileId: fileMeta.id, sha256: digest } : undefined
      );
    }
  }

  private async pauseSessionOnDisconnect(
    session: ActiveReceiveSession,
    fileIndex: number,
    fileId: string,
    plan: PlannedFileTransfer,
    writeStream: fs.WriteStream
  ): Promise<void> {
    if (session.cancelled || session.expired || session.failed) return;

    await new Promise<void>((resolve) => {
      if (writeStream.closed || writeStream.destroyed) {
        resolve();
        return;
      }
      const t = setTimeout(resolve, 250);
      writeStream.once('close', () => {
        clearTimeout(t);
        resolve();
      });
    });

    const fileMeta = session.files[fileIndex];
    try {
      const stat = await fs.promises.stat(plan.partPath);
      if (stat.isFile()) {
        const diskBytes = fileMeta ? Math.min(stat.size, fileMeta.size) : stat.size;
        plan.resumeOffset = diskBytes;
        session.receivedByFile.set(fileId, diskBytes);
      }
    } catch {
      // .part may not exist if disconnect happened before first byte
    }

    const wasPaused = session.paused;
    session.paused = true;
    session.lastActivityAtMs = Date.now();
    if (session.inFlightCount === 0) {
      this.scheduleDisconnectExpiry(session);
    }
    if (!wasPaused) {
      this.emitSessionEvent(
        session,
        'paused',
        fileIndex,
        undefined,
        'Connection lost. Waiting for connection…',
        'Waiting for connection',
        true
      );
    }
  }

  private markSessionIncomplete(
    session: ActiveReceiveSession,
    fileIndex: number,
    message: string,
    fileId?: string
  ): void {
    if (session.failed) return;

    // For multi-file non-folder transfers, isolate per-file failure so sibling files keep completing
    if (fileId && !session.folderName && session.files.length > 1) {
      session.failedFiles.set(fileId, message);
      session.speedByFile.set(fileId, 0);
      session.pendingCommits.delete(fileId);
      const plan = session.filePlans.get(fileId);
      if (plan && fs.existsSync(plan.partPath)) {
        const entryMap = this.incompleteParts.get(session.sessionId) ?? new Map();
        entryMap.set(fileId, { downloadDir: session.downloadDir, partPath: plan.partPath });
        this.incompleteParts.set(session.sessionId, entryMap);
      }
      if (this.isSessionResolved(session)) {
        void this.finishResolvedSession(session, fileIndex);
      } else {
        this.emitSessionEvent(session, 'progress', fileIndex);
      }
      return;
    }

    session.failed = true;
    if (fileId) {
      session.failedFiles.set(fileId, message);
    }
    const entryMap = new Map<string, { downloadDir: string; partPath: string }>();
    for (const plan of session.filePlans.values()) {
      if (
        !session.completedFiles.has(plan.fileId) &&
        !session.cancelledFiles.has(plan.fileId) &&
        fs.existsSync(plan.partPath)
      ) {
        entryMap.set(plan.fileId, { downloadDir: session.downloadDir, partPath: plan.partPath });
      }
    }
    if (entryMap.size > 0) {
      this.incompleteParts.set(session.sessionId, entryMap);
    }
    this.emitSessionEvent(
      session,
      entryMap.size > 0 ? 'incomplete' : 'failed',
      fileIndex,
      undefined,
      message,
      undefined,
      entryMap.size > 0
    );
    this.removeSession(session);
  }
}
