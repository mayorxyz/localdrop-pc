import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  MAX_CONCURRENT_FILES,
  MAX_JSON_BODY_BYTES,
  PROGRESS_EMIT_INTERVAL_MS,
  PROTOCOL_VERSION,
  REQUEST_TIMEOUT_MS,
  SafeIdSchema,
  STREAM_BUFFER_BYTES,
  TransferRequestSchema,
  type AppSettings,
  type FileMeta,
  type IncomingRequest,
  type InfoResponse,
  type TransferAcceptResponse,
  type TransferProgressEvent,
} from '../shared/protocol';
import {
  formatPeerIp,
  hasEnoughFreeSpace,
  reserveFileInsideFolder,
  reserveUniqueDestination,
  reserveUniqueFolder,
} from './storage';

interface ActiveReceiveSession {
  sessionId: string;
  tokenHash: Buffer;
  senderId: string;
  senderName: string;
  senderType: IncomingRequest['senderType'];
  senderIp: string;
  folderName?: string;
  reservedFolderPath?: string;
  files: FileMeta[];
  totalBytes: number;
  receivedByFile: Map<string, number>;
  completedFiles: Set<string>;
  inFlightCount: number;
  activeStreams: Set<fs.WriteStream>;
  activeRequests: Set<http.IncomingMessage>;
  startedAtMs: number;
  lastProgressEmitMs: number;
  cancelled: boolean;
  failed: boolean;
}

interface PendingDecision {
  request: IncomingRequest;
  resolve: (accepted: boolean) => void;
  timer: NodeJS.Timeout;
}

export interface LocalDropServerOptions {
  getIdentity: () => {
    id: string;
    name: string;
    type: InfoResponse['type'];
    os: string;
    port: number;
  };
  getSettings: () => AppSettings;
  onIncomingRequest: (req: IncomingRequest) => void;
  onTransferEvent: (event: TransferProgressEvent) => void;
  onStatusChange?: (status: { listening: boolean; port: number; error?: string }) => void;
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
        resolve(JSON.parse(text));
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

function verifyBearerToken(headerValue: string | undefined, expectedHash: Buffer): boolean {
  if (!headerValue || !headerValue.startsWith('Bearer ')) return false;
  const token = headerValue.slice('Bearer '.length).trim();
  if (token.length < 16 || token.length > 256) return false;
  const actualHash = hashToken(token);
  return (
    actualHash.length === expectedHash.length &&
    crypto.timingSafeEqual(actualHash, expectedHash)
  );
}

function parseContentRangeStart(header?: string): number {
  if (!header) return 0;
  const match = /^bytes\s+(\d+)-(\d+|\*)\/(\d+|\*)$/i.exec(header.trim());
  if (!match) return 0;
  const start = Number(match[1]);
  return Number.isSafeInteger(start) && start >= 0 ? start : 0;
}

export class LocalDropServer {
  private server: http.Server | null = null;
  private listeningPort = 0;
  private readonly sessions = new Map<string, ActiveReceiveSession>();
  private readonly pending = new Map<string, PendingDecision>();

  constructor(private readonly options: LocalDropServerOptions) {}

  async start(port: number): Promise<{ listening: boolean; port: number; error?: string }> {
    await this.stop();

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    // Keep-alive connection reuse & low-latency TCP delivery
    server.keepAliveTimeout = 65_000;
    server.headersTimeout = 66_000;
    server.requestTimeout = 0;
    server.on('connection', (socket) => {
      socket.setNoDelay(true);
    });

    return new Promise((resolve) => {
      server.once('error', (err) => {
        const message = err instanceof Error ? err.message : 'Unable to start server';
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
      pending.resolve(false);
    }
    this.pending.clear();

    for (const [, session] of this.sessions) {
      this.abortSessionStreams(session);
    }
    this.sessions.clear();

    if (!this.server) return;
    const serverToClose = this.server;
    this.server = null;
    this.listeningPort = 0;

    await new Promise<void>((resolve) => {
      serverToClose.close(() => resolve());
    });
    this.options.onStatusChange?.({ listening: false, port: 0 });
  }

  getPort(): number {
    return this.listeningPort;
  }

  resolveIncomingDecision(requestId: string, accepted: boolean): boolean {
    const item = this.pending.get(requestId);
    if (!item) return false;
    clearTimeout(item.timer);
    this.pending.delete(requestId);
    item.resolve(accepted);
    return true;
  }

  cancelLocalReceive(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    session.cancelled = true;
    this.abortSessionStreams(session);
    this.emitSessionEvent(session, 'cancelled', undefined, undefined, 'Cancelled on this device.');
    this.sessions.delete(sessionId);
    return true;
  }

  private abortSessionStreams(session: ActiveReceiveSession): void {
    for (const stream of session.activeStreams) {
      stream.destroy(new Error('Transfer cancelled.'));
    }
    for (const req of session.activeRequests) {
      req.destroy();
    }
    session.activeStreams.clear();
    session.activeRequests.clear();
  }

  private sumReceived(session: ActiveReceiveSession): number {
    let total = 0;
    for (const bytes of session.receivedByFile.values()) total += bytes;
    return total;
  }

  private emitSessionEvent(
    session: ActiveReceiveSession,
    type: TransferProgressEvent['type'],
    currentFileIndex = 0,
    fileSha256?: { fileId: string; sha256: string },
    errorMessage?: string
  ): void {
    const bytesTransferred = this.sumReceived(session);
    const elapsedSec = Math.max(0.1, (Date.now() - session.startedAtMs) / 1000);
    const speedMbps =
      type === 'completed' || type === 'failed' || type === 'cancelled'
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
      files: session.files,
      currentFileIndex,
      totalBytes: session.totalBytes,
      bytesTransferred,
      speedMbps,
      etaSeconds,
      timestampIso: new Date().toISOString(),
      errorMessage,
      fileSha256,
    });
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const rawUrl = req.url ?? '/';
    let pathname = '/';
    try {
      pathname = new URL(rawUrl, 'http://localhost').pathname;
    } catch {
      sendJson(res, 400, { error: 'Malformed request URL.' });
      return;
    }

    if (method === 'GET' && pathname === '/info') {
      const id = this.options.getIdentity();
      const response: InfoResponse = {
        id: id.id,
        name: id.name,
        type: id.type,
        os: id.os,
        version: PROTOCOL_VERSION,
        port: id.port,
        accepting: true,
      };
      sendJson(res, 200, response);
      return;
    }

    if (method === 'POST' && pathname === '/transfer/request') {
      await this.handleTransferRequest(req, res);
      return;
    }

    const cancelMatch = /^\/transfer\/([^/]+)\/cancel$/.exec(pathname);
    if (method === 'POST' && cancelMatch) {
      this.handleCancel(req, res, decodeURIComponent(cancelMatch[1]));
      return;
    }

    const uploadMatch = /^\/transfer\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (method === 'PUT' && uploadMatch) {
      await this.handleFileUpload(
        req,
        res,
        decodeURIComponent(uploadMatch[1]),
        decodeURIComponent(uploadMatch[2])
      );
      return;
    }

    sendJson(res, 404, { error: 'Not found.' });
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
    const computedTotal = transferReq.files.reduce((sum, f) => sum + f.size, 0);
    if (computedTotal !== transferReq.totalBytes) {
      sendJson(res, 400, { error: 'Declared totalBytes does not match file sizes.' });
      return;
    }

    const settings = this.options.getSettings();
    const spaceCheck = await hasEnoughFreeSpace(settings.downloadDir, computedTotal);
    if (!spaceCheck.ok) {
      sendJson(res, 507, {
        accepted: false,
        reason: 'Not enough free space in the download folder.',
      });
      return;
    }

    const requestId = `req-${crypto.randomBytes(8).toString('hex')}`;
    const incoming: IncomingRequest = {
      id: requestId,
      senderId: transferReq.senderId,
      senderName: transferReq.senderName,
      senderType: transferReq.senderType,
      senderIp: formatPeerIp(req.socket.remoteAddress),
      folderName: transferReq.folderName,
      files: transferReq.files,
      totalBytes: computedTotal,
      requestedAtIso: new Date().toISOString(),
    };

    const accepted = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        resolve(false);
      }, REQUEST_TIMEOUT_MS);

      req.once('close', () => {
        if (!res.writableEnded && this.pending.has(requestId)) {
          clearTimeout(timer);
          this.pending.delete(requestId);
          resolve(false);
        }
      });

      this.pending.set(requestId, { request: incoming, resolve, timer });
      this.options.onIncomingRequest(incoming);
    });

    if (!accepted) {
      sendJson(res, 403, { accepted: false, reason: 'Transfer declined by recipient.' });
      return;
    }

    // Reserve a unique non-overwriting root folder when receiving a folder transfer
    let reservedFolderPath: string | undefined;
    let displayFolderName = incoming.folderName;
    if (incoming.folderName && settings.preserveFolders) {
      try {
        const reserved = await reserveUniqueFolder(settings.downloadDir, incoming.folderName);
        reservedFolderPath = reserved.folderPath;
        displayFolderName = reserved.finalFolderName;
      } catch (err) {
        sendJson(res, 500, {
          accepted: false,
          reason: err instanceof Error ? err.message : 'Unable to create destination folder.',
        });
        return;
      }
    }

    const sessionId = `sess-${crypto.randomBytes(8).toString('hex')}`;
    const token = crypto.randomBytes(32).toString('base64url');
    const session: ActiveReceiveSession = {
      sessionId,
      tokenHash: hashToken(token),
      senderId: incoming.senderId,
      senderName: incoming.senderName,
      senderType: incoming.senderType,
      senderIp: incoming.senderIp,
      folderName: displayFolderName,
      reservedFolderPath,
      files: incoming.files,
      totalBytes: incoming.totalBytes,
      receivedByFile: new Map(),
      completedFiles: new Set(),
      inFlightCount: 0,
      activeStreams: new Set(),
      activeRequests: new Set(),
      startedAtMs: Date.now(),
      lastProgressEmitMs: Date.now(),
      cancelled: false,
      failed: false,
    };

    this.sessions.set(sessionId, session);
    this.emitSessionEvent(session, 'started', 0);

    const response: TransferAcceptResponse = {
      accepted: true,
      sessionId,
      token,
      acceptedFileIds: incoming.files.map((f) => f.id),
    };
    sendJson(res, 200, response);
  }

  private handleCancel(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawSessionId: string
  ): void {
    const idCheck = SafeIdSchema.safeParse(rawSessionId);
    if (!idCheck.success) {
      sendJson(res, 400, { error: 'Invalid session identifier.' });
      return;
    }
    const session = this.sessions.get(idCheck.data);
    if (!session) {
      sendJson(res, 404, { error: 'Session not found.' });
      return;
    }
    if (!verifyBearerToken(req.headers.authorization, session.tokenHash)) {
      sendJson(res, 401, { error: 'Invalid or missing session token.' });
      return;
    }

    session.cancelled = true;
    this.abortSessionStreams(session);
    this.emitSessionEvent(session, 'cancelled', 0, undefined, 'Cancelled by sender.');
    this.sessions.delete(session.sessionId);
    sendJson(res, 200, { cancelled: true });
  }

  private async handleFileUpload(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawSessionId: string,
    rawFileId: string
  ): Promise<void> {
    const sidOk = SafeIdSchema.safeParse(rawSessionId);
    const fidOk = SafeIdSchema.safeParse(rawFileId);
    if (!sidOk.success || !fidOk.success) {
      sendJson(res, 400, { error: 'Invalid session or file identifier.' });
      return;
    }

    const session = this.sessions.get(sidOk.data);
    if (!session) {
      sendJson(res, 404, { error: 'Unknown transfer session.' });
      return;
    }

    if (!verifyBearerToken(req.headers.authorization, session.tokenHash)) {
      sendJson(res, 401, { error: 'Invalid or missing session token.' });
      return;
    }

    if (session.cancelled) {
      sendJson(res, 409, { error: 'Transfer session was cancelled.' });
      return;
    }

    const fileIndex = session.files.findIndex((f) => f.id === fidOk.data);
    if (fileIndex < 0) {
      sendJson(res, 404, { error: 'File does not belong to this session.' });
      return;
    }

    if (session.completedFiles.has(fidOk.data)) {
      sendJson(res, 409, { error: 'File has already been received.' });
      return;
    }

    if (session.inFlightCount >= MAX_CONCURRENT_FILES) {
      sendJson(res, 429, { error: `Maximum ${MAX_CONCURRENT_FILES} concurrent file streams.` });
      return;
    }

    const fileMeta = session.files[fileIndex];
    const startOffset = parseContentRangeStart(
      typeof req.headers['content-range'] === 'string'
        ? req.headers['content-range']
        : undefined
    );
    const settings = this.options.getSettings();

    let reserved: Awaited<ReturnType<typeof reserveUniqueDestination>>;
    try {
      reserved = session.reservedFolderPath
        ? await reserveFileInsideFolder(
            session.reservedFolderPath,
            fileMeta.relativePath,
            fileMeta.name
          )
        : await reserveUniqueDestination(settings.downloadDir, fileMeta.name);
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Unable to create destination file.',
      });
      return;
    }

    const bufferSize =
      fileMeta.size > 0 && fileMeta.size < STREAM_BUFFER_BYTES
        ? Math.max(64 * 1024, fileMeta.size)
        : STREAM_BUFFER_BYTES;

    const hasher = settings.verifySha256 ? crypto.createHash('sha256') : null;
    const writeStream = reserved.handle.createWriteStream({
      autoClose: true,
      start: startOffset,
      highWaterMark: bufferSize,
    });

    session.inFlightCount += 1;
    session.activeStreams.add(writeStream);
    session.activeRequests.add(req);

    let fileBytesWritten = startOffset;
    const meter = new Transform({
      highWaterMark: bufferSize,
      transform: (chunk: Buffer, _encoding, callback) => {
        if (session.cancelled) {
          callback(new Error('Transfer cancelled.'));
          return;
        }
        fileBytesWritten += chunk.length;
        if (fileBytesWritten > fileMeta.size + 1024 * 1024) {
          callback(new Error('Incoming stream exceeded declared file size.'));
          return;
        }
        hasher?.update(chunk);
        session.receivedByFile.set(fileMeta.id, fileBytesWritten);

        const now = Date.now();
        if (now - session.lastProgressEmitMs >= PROGRESS_EMIT_INTERVAL_MS) {
          session.lastProgressEmitMs = now;
          this.emitSessionEvent(session, 'progress', fileIndex);
        }
        callback(null, chunk);
      },
    });

    try {
      await pipeline(req, meter, writeStream);

      const digest = hasher?.digest('hex');
      session.completedFiles.add(fileMeta.id);
      session.receivedByFile.set(fileMeta.id, fileBytesWritten);

      if (digest) {
        fileMeta.sha256 = digest;
      }

      if (session.completedFiles.size >= session.files.length) {
        this.emitSessionEvent(session, 'completed', fileIndex);
        this.sessions.delete(session.sessionId);
      } else {
        const now = Date.now();
        if (now - session.lastProgressEmitMs >= PROGRESS_EMIT_INTERVAL_MS) {
          session.lastProgressEmitMs = now;
          this.emitSessionEvent(
            session,
            'file-complete',
            fileIndex,
            digest ? { fileId: fileMeta.id, sha256: digest } : undefined
          );
        }
      }

      sendJson(res, 200, {
        ok: true,
        fileId: fileMeta.id,
        savedAs: reserved.finalName,
        folder: session.folderName,
        bytesReceived: fileBytesWritten,
        sha256: digest,
      });
    } catch (err) {
      writeStream.destroy();
      try {
        await fs.promises.unlink(reserved.filePath);
      } catch {
        // Ignore cleanup failure
      }

      if (!session.cancelled && !session.failed) {
        session.failed = true;
        const msg = err instanceof Error ? err.message : 'File upload stream interrupted.';
        this.emitSessionEvent(session, 'failed', fileIndex, undefined, msg);
        this.sessions.delete(session.sessionId);
      }

      if (!res.headersSent) {
        sendJson(res, session.cancelled ? 409 : 500, {
          error: session.cancelled ? 'Transfer cancelled.' : 'Stream failed.',
        });
      }
    } finally {
      session.inFlightCount = Math.max(0, session.inFlightCount - 1);
      session.activeStreams.delete(writeStream);
      session.activeRequests.delete(req);
    }
  }
}
