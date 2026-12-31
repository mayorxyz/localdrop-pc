import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  APP_ID,
  CommitFileRequestSchema,
  DiscoveryPacketSchema,
  MAX_CONCURRENT_FILES,
  MAX_JSON_BODY_BYTES,
  PreflightRequestSchema,
  PROGRESS_EMIT_INTERVAL_MS,
  PROTOCOL_VERSION,
  REQUEST_TIMEOUT_MS,
  SafeIdSchema,
  STREAM_BUFFER_BYTES,
  TransferRequestSchema,
  fromWireDeviceType,
  toWireDeviceType,
  type AppSettings,
  type DiscoveryPacket,
  type DuplicateFilePlan,
  type DuplicatePolicy,
  type FileMeta,
  type IncomingRequest,
  type PeerDevice,
  type TransferAcceptResponse,
  type TransferProgressEvent,
} from '../shared/protocol';
import { inferCategory, inferMimeFromName } from '../shared/format';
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
}

interface PendingCommit {
  partPath: string;
  finalPath: string;
  finalName: string;
  actualSha256?: string;
  bytesReceived: number;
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
  inFlightCount: number;
  activeStreams: Set<fs.WriteStream>;
  activeRequests: Set<http.IncomingMessage>;
  startedAtMs: number;
  lastProgressEmitMs: number;
  cancelled: boolean;
  failed: boolean;
}

interface DecisionOutcome {
  accepted: boolean;
  decisions?: Record<string, DuplicatePolicy>;
}

interface PendingDecision {
  request: IncomingRequest;
  resolve: (outcome: DecisionOutcome) => void;
  timer: NodeJS.Timeout;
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
  onPeerHello?: (peer: PeerDevice) => void;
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

export class LocalDropServer {
  private server: http.Server | null = null;
  private listeningPort = 0;
  private readonly sessions = new Map<string, ActiveReceiveSession>();
  private readonly sessionsByToken = new Map<string, ActiveReceiveSession>();
  private readonly pending = new Map<string, PendingDecision>();
  /** Tracks ONLY .part staging file paths for incomplete sessions */
  private readonly incompleteParts = new Map<string, { downloadDir: string; partPaths: string[] }>();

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

  getPort(): number {
    return this.listeningPort;
  }

  resolveIncomingDecision(
    requestId: string,
    accepted: boolean,
    decisions?: Record<string, DuplicatePolicy>
  ): boolean {
    const item = this.pending.get(requestId);
    if (!item) return false;
    clearTimeout(item.timer);
    this.pending.delete(requestId);
    item.resolve({ accepted, decisions });
    return true;
  }

  cancelLocalReceive(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    session.cancelled = true;
    this.abortSessionStreams(session);
    const parts = this.collectSessionPartPaths(session);
    if (parts.length > 0) {
      this.incompleteParts.set(session.sessionId, {
        downloadDir: session.downloadDir,
        partPaths: parts,
      });
      this.emitSessionEvent(
        session,
        'incomplete',
        0,
        undefined,
        'Cancelled on this device. Incomplete file saved.',
        undefined,
        true
      );
    } else {
      this.emitSessionEvent(session, 'cancelled', undefined, undefined, 'Cancelled on this device.');
    }
    this.removeSession(session);
    return true;
  }

  async removeIncomplete(sessionId: string): Promise<{ removedCount: number }> {
    const entry = this.incompleteParts.get(sessionId);
    if (!entry) return { removedCount: 0 };
    const removedCount = await removePartFilesOnly(entry.downloadDir, entry.partPaths);
    this.incompleteParts.delete(sessionId);
    return { removedCount };
  }

  private removeSession(session: ActiveReceiveSession): void {
    this.sessions.delete(session.sessionId);
    this.sessionsByToken.delete(session.tokenHex);
  }

  private findSessionByToken(rawToken: string | null): ActiveReceiveSession | null {
    if (!rawToken || rawToken.length < 16 || rawToken.length > 256) return null;
    const key = hashToken(rawToken).toString('hex');
    const session = this.sessionsByToken.get(key);
    if (!session) return null;
    return tokenHashesEqual(rawToken, session.tokenHash) ? session : null;
  }

  private collectSessionPartPaths(session: ActiveReceiveSession): string[] {
    const paths: string[] = [];
    for (const plan of session.filePlans.values()) {
      if (!session.completedFiles.has(plan.fileId) && fs.existsSync(plan.partPath)) {
        paths.push(plan.partPath);
      }
    }
    return paths;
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
    errorMessage?: string,
    statusNote?: string,
    hasIncompletePart = false
  ): void {
    const bytesTransferred = this.sumReceived(session);
    const elapsedSec = Math.max(0.1, (Date.now() - session.startedAtMs) / 1000);
    const speedMbps =
      type === 'completed' || type === 'incomplete' || type === 'failed' || type === 'cancelled'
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

    // POST /upload?token=&fileId= -> raw file stream upload
    if (method === 'POST' && pathname === '/upload') {
      const token = searchParams.get('token');
      const fileId = searchParams.get('fileId') ?? '';
      await this.handleFileUpload(req, res, token, fileId);
      return;
    }

    // POST /commit?token=&fileId= -> verify size + SHA-256 before atomic rename/replace
    if (method === 'POST' && pathname === '/commit') {
      const token = searchParams.get('token');
      const fileId = searchParams.get('fileId') ?? '';
      await this.handleFileCommit(req, res, token, fileId);
      return;
    }

    // POST /cancel?token= -> cancel active transfer session
    if (method === 'POST' && pathname === '/cancel') {
      this.handleCancel(res, searchParams.get('token'));
      return;
    }

    sendJson(res, 404, { error: 'Not found.' });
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
      const mime = item.mime ?? inferMimeFromName(item.name);
      return {
        id: item.fileId,
        name: item.name,
        size: item.size,
        mime,
        category: item.category ?? inferCategory(item.name, mime),
        sha256: item.sha256,
        relativePath: item.relativePath,
        mtimeMs: item.mtimeMs,
      };
    });

    const computedTotal = filesMeta.reduce((sum, f) => sum + f.size, 0);
    const settings = this.options.getSettings();
    const spaceCheck = await hasEnoughFreeSpace(settings.downloadDir, computedTotal);
    if (!spaceCheck.ok) {
      sendJson(res, 507, {
        accepted: false,
        reason: 'Not enough free space in the download folder.',
      });
      return;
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

    const outcome = await new Promise<DecisionOutcome>((resolve) => {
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
      const target = resolvedTargets.get(file.id)!;

      // Identical files (same name, size, and SHA-256) are auto-skipped as "Already exists"
      if (identicalSet.has(file.id)) {
        alreadyExistsFileIds.push(file.id);
        skippedFileIds.push(file.id);
        continue;
      }

      // Per-file duplicate choice; default is Keep both (never overwrite)
      let policy: DuplicatePolicy | 'new' = 'new';
      if (target.exists) {
        policy = outcome.decisions?.[file.id] ?? 'keep-both';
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
      inFlightCount: 0,
      activeStreams: new Set(),
      activeRequests: new Set(),
      startedAtMs: Date.now(),
      lastProgressEmitMs: Date.now(),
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

    const response: TransferAcceptResponse = {
      token,
      accepted: true,
      acceptedFileIds,
      skippedFileIds: skippedFileIds.length > 0 ? skippedFileIds : undefined,
      alreadyExistsFileIds: alreadyExistsFileIds.length > 0 ? alreadyExistsFileIds : undefined,
      resumeOffsets: Object.keys(resumeOffsets).length > 0 ? resumeOffsets : undefined,
    };
    sendJson(res, 200, response);
  }

  private handleCancel(res: http.ServerResponse, token: string | null): void {
    const session = this.findSessionByToken(token);
    if (!session) {
      sendJson(res, 401, { error: 'Invalid or missing session token.' });
      return;
    }

    session.cancelled = true;
    this.abortSessionStreams(session);
    const parts = this.collectSessionPartPaths(session);
    if (parts.length > 0) {
      this.incompleteParts.set(session.sessionId, {
        downloadDir: session.downloadDir,
        partPaths: parts,
      });
      this.emitSessionEvent(
        session,
        'incomplete',
        0,
        undefined,
        'Cancelled by sender. Incomplete file saved.',
        undefined,
        true
      );
    } else {
      this.emitSessionEvent(session, 'cancelled', 0, undefined, 'Cancelled by sender.');
    }
    this.removeSession(session);
    sendJson(res, 200, { cancelled: true });
  }

  private async handleFileUpload(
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
      sendJson(res, 409, { error: 'File was already received or skipped.' });
      return;
    }

    const plan = session.filePlans.get(fidOk.data);
    if (!plan) {
      sendJson(res, 409, { error: 'File was skipped by recipient.' });
      return;
    }

    if (session.inFlightCount >= MAX_CONCURRENT_FILES) {
      sendJson(res, 429, { error: `Maximum ${MAX_CONCURRENT_FILES} concurrent file streams.` });
      return;
    }

    const fileMeta = session.files[fileIndex];
    const requestedStart = parseContentRangeStart(
      typeof req.headers['content-range'] === 'string'
        ? req.headers['content-range']
        : undefined
    );
    const startOffset =
      plan.resumeOffset > 0 && requestedStart === plan.resumeOffset ? plan.resumeOffset : 0;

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
        if (fileBytesWritten > fileMeta.size) {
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

      if (fileBytesWritten !== fileMeta.size) {
        this.markSessionIncomplete(
          session,
          fileIndex,
          `Incomplete upload (${fileBytesWritten} of ${fileMeta.size} bytes).`
        );
        sendJson(res, 422, {
          error: 'Uploaded byte count did not match expected file size.',
          bytesReceived: fileBytesWritten,
        });
        return;
      }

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
        this.markSessionIncomplete(
          session,
          fileIndex,
          'Checksum mismatch. Existing file kept untouched.'
        );
        sendJson(res, 422, { error: 'SHA-256 checksum mismatch.' });
        return;
      }

      await safeAtomicReplace(session.downloadDir, plan.partPath, plan.finalPath);
      this.finalizeFileSuccess(session, fileIndex, fileMeta, digest);

      sendJson(res, 200, {
        ok: true,
        fileId: fileMeta.id,
        savedAs: plan.finalName,
        folder: session.folderName,
        bytesReceived: fileBytesWritten,
        sha256: digest,
      });
    } catch (err) {
      writeStream.destroy();
      if (!session.cancelled && !session.failed) {
        const msg = err instanceof Error ? err.message : 'File upload stream interrupted.';
        this.markSessionIncomplete(session, fileIndex, msg);
      }

      if (!res.headersSent) {
        sendJson(res, session.cancelled ? 409 : 500, {
          error: session.cancelled ? 'Transfer cancelled.' : 'Stream failed. .part file retained.',
        });
      }
    } finally {
      session.inFlightCount = Math.max(0, session.inFlightCount - 1);
      session.activeStreams.delete(writeStream);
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

    try {
      const partStat = await fs.promises.stat(pending.partPath);
      if (!partStat.isFile() || partStat.size !== fileMeta.size) {
        this.markSessionIncomplete(
          session,
          fileIndex,
          'Staged file size mismatch. Existing file kept untouched.'
        );
        sendJson(res, 422, { error: 'Staged file size does not match expected size.' });
        return;
      }
    } catch {
      this.markSessionIncomplete(session, fileIndex, 'Staged .part file missing.');
      sendJson(res, 422, { error: 'Staged .part file missing.' });
      return;
    }

    const expectedSha = parsed.data.sha256 ?? fileMeta.sha256;
    let actualSha = pending.actualSha256;
    if (expectedSha && !actualSha) {
      try {
        actualSha = await computeFileSha256(pending.partPath);
      } catch {
        this.markSessionIncomplete(session, fileIndex, 'Failed to verify staged file checksum.');
        sendJson(res, 500, { error: 'Checksum verification failed.' });
        return;
      }
    }

    if (expectedSha && actualSha && expectedSha.toLowerCase() !== actualSha.toLowerCase()) {
      this.markSessionIncomplete(
        session,
        fileIndex,
        'SHA-256 mismatch. Existing file kept untouched.'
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
      this.markSessionIncomplete(session, fileIndex, msg);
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

    if (session.completedFiles.size >= session.files.length) {
      const note =
        session.alreadyExistsFileIds.length === session.files.length
          ? 'Already exists'
          : session.alreadyExistsFileIds.length > 0
            ? `${session.alreadyExistsFileIds.length} already existed`
            : session.skippedFileIds.length > 0
              ? `${session.skippedFileIds.length} skipped`
              : undefined;
      this.emitSessionEvent(session, 'completed', fileIndex, undefined, undefined, note, false);
      this.incompleteParts.delete(session.sessionId);
      this.removeSession(session);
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
  }

  private markSessionIncomplete(
    session: ActiveReceiveSession,
    fileIndex: number,
    message: string
  ): void {
    if (session.failed) return;
    session.failed = true;
    const parts = this.collectSessionPartPaths(session);
    if (parts.length > 0) {
      this.incompleteParts.set(session.sessionId, {
        downloadDir: session.downloadDir,
        partPaths: parts,
      });
    }
    this.emitSessionEvent(
      session,
      parts.length > 0 ? 'incomplete' : 'failed',
      fileIndex,
      undefined,
      message,
      undefined,
      parts.length > 0
    );
    this.removeSession(session);
  }
}
