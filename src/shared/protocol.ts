import { z } from 'zod';
export { IPC_CHANNELS } from './ipc';

/**
 * Shared localdrop LAN Protocol v1
 * Pure TypeScript + Zod. Zero Electron or DOM imports so Windows PC and mobile
 * (Android/iOS) clients share the exact same wire contract.
 */

export const APP_ID = 'droplink';
export const PROTOCOL_VERSION = 1;
export const DISCOVERY_MULTICAST_GROUP = '224.0.0.167';
export const DISCOVERY_PORT = 45454;
export const DEFAULT_PORT = 45455; // HTTP transfer server port
export const ANNOUNCE_INTERVAL_MS = 2_000; // Broadcast every 2s
export const DEVICE_TIMEOUT_MS = 6_000; // Remove after 6s of silence
export const MAX_CONCURRENT_FILES = 6;
export const LARGE_FILE_THRESHOLD_BYTES = 16 * 1024 * 1024; // 16 MB: files >= threshold send 1 at a time
export const STREAM_BUFFER_BYTES = 1024 * 1024; // 1 MB stream buffer (benchmarked 256 KB–4 MB)
export const PROGRESS_EMIT_INTERVAL_MS = 250; // Max 4 UI progress updates per second
export const REQUEST_TIMEOUT_MS = 60_000;
export const STREAM_REQUEST_TIMEOUT_MS = 30_000; // Stream requests expire after 30s
export const DISCONNECT_TOKEN_TTL_MS = 10 * 60 * 1000; // Keep token valid 10 minutes after disconnect
export const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024; // 2 MB cap for large folder manifests
export const MAX_TEXT_MESSAGE_BYTES = 64 * 1024; // 64 KB cap for text messages
export const TEXT_MESSAGE_FILE_NAME = 'message.txt';

export const DeviceTypeSchema = z.enum(['desktop', 'laptop', 'phone', 'tablet']);
export type DeviceType = z.infer<typeof DeviceTypeSchema>;

export const WireDeviceTypeSchema = z.enum(['pc', 'mobile']);
export type WireDeviceType = z.infer<typeof WireDeviceTypeSchema>;

export function toWireDeviceType(type: DeviceType): WireDeviceType {
  return type === 'phone' || type === 'tablet' ? 'mobile' : 'pc';
}

export function fromWireDeviceType(wireType: WireDeviceType): DeviceType {
  return wireType === 'mobile' ? 'phone' : 'desktop';
}

export const FileCategorySchema = z.enum(['video', 'images', 'documents', 'other']);
export type FileCategory = z.infer<typeof FileCategorySchema>;

export const TransferDirectionSchema = z.enum(['sending', 'received']);
export type TransferDirection = z.infer<typeof TransferDirectionSchema>;

export const TransferStatusSchema = z.enum([
  'pending',
  'sending',
  'paused',
  'incomplete',
  'completed',
  'failed',
  'cancelled',
]);
export type TransferStatus = z.infer<typeof TransferStatusSchema>;

export const SafeIdSchema = z
  .string()
  .min(4)
  .max(64)
  .regex(/^[a-zA-Z0-9_-]+$/, 'Invalid identifier format.');

export const Ipv4Schema = z
  .string()
  .trim()
  .regex(
    /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/,
    'Invalid IPv4 address.'
  );

/**
 * Exact UDP discovery & GET /info & POST /hello JSON contract:
 * {"app":"droplink","v":1,"id":"<uuid>","name":"<device name>","type":"pc|mobile","port":45455}
 * Optional "reply": true on direct unicast discovery replies (never answer a reply).
 */
export const DiscoveryPacketSchema = z.object({
  app: z.literal(APP_ID),
  v: z.literal(PROTOCOL_VERSION),
  id: SafeIdSchema,
  name: z.string().min(1).max(64),
  type: WireDeviceTypeSchema,
  port: z.number().int().min(1024).max(65535),
  reply: z.boolean().optional(),
});
export type DiscoveryPacket = z.infer<typeof DiscoveryPacketSchema>;

/**
 * QR code payload:
 * {"app":"droplink","ips":[...],"port":45455,"id":"...","name":"..."}
 */
export const QrPayloadSchema = z.object({
  app: z.literal(APP_ID),
  ips: z.array(Ipv4Schema).min(1).max(32),
  port: z.number().int().min(1024).max(65535),
  id: SafeIdSchema,
  name: z.string().min(1).max(64),
});
export type QrPayload = z.infer<typeof QrPayloadSchema>;

export const DuplicatePolicySchema = z.enum(['replace', 'skip', 'keep-both']);
export type DuplicatePolicy = z.infer<typeof DuplicatePolicySchema>;

export interface DuplicateFilePlan {
  fileId: string;
  existingPath: string;
  existingName: string;
  identical: boolean;
}

export const FileItemKindSchema = z.enum(['text', 'file']);
export type FileItemKind = z.infer<typeof FileItemKindSchema>;

export const FileMetaSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9_-]+$/, 'Invalid file identifier.'),
  name: z.string().min(1).max(255),
  size: z.number().int().nonnegative(),
  mime: z.string().min(1).max(120),
  category: FileCategorySchema,
  kind: FileItemKindSchema.optional(),
  sha256: z.string().length(64).optional(),
  relativePath: z.string().max(512).optional(),
  /** Source file modified time (ms since epoch) used to safely validate .part resume */
  mtimeMs: z.number().int().nonnegative().optional(),
});
export type FileMeta = z.infer<typeof FileMetaSchema>;

export const RequestFileItemSchema = z.object({
  fileId: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9_-]+$/, 'Invalid file identifier.'),
  name: z.string().min(1).max(255),
  size: z.number().int().nonnegative(),
  mime: z.string().min(1).max(120).optional(),
  category: FileCategorySchema.optional(),
  kind: FileItemKindSchema.optional(),
  sha256: z.string().length(64).optional(),
  relativePath: z.string().max(512).optional(),
  mtimeMs: z.number().int().nonnegative().optional(),
});
export type RequestFileItem = z.infer<typeof RequestFileItemSchema>;

/**
 * Exact POST /request body:
 * { id, name, files: [{ fileId, name, size }] }
 * Extra fields (type, folderName, per-file sha256/mtimeMs/relativePath) are optional
 * so minimal localdrop peers and full folder/duplicate/resume transfers both work.
 */
export const TransferRequestSchema = z.object({
  id: SafeIdSchema,
  name: z.string().min(1).max(64),
  type: WireDeviceTypeSchema.optional(),
  folderName: z.string().min(1).max(200).optional(),
  /** Secret pairing token issued when recipient checked "Always accept" */
  trustToken: z.string().min(32).max(128).optional(),
  files: z.array(RequestFileItemSchema).min(1).max(5000),
});
export type TransferRequest = z.infer<typeof TransferRequestSchema>;

export const TransferAcceptResponseSchema = z.object({
  token: z.string().min(16).max(128),
  accepted: z.boolean().optional(),
  acceptedFileIds: z.array(z.string()).optional(),
  skippedFileIds: z.array(z.string()).optional(),
  alreadyExistsFileIds: z.array(z.string()).optional(),
  resumeOffsets: z.record(z.string(), z.number().int().nonnegative()).optional(),
  /** Returned only when recipient explicitly checked "Always accept" on manual approval */
  trustToken: z.string().min(32).max(128).optional(),
});
export type TransferAcceptResponse = z.infer<typeof TransferAcceptResponseSchema>;

export const PreflightRequestSchema = z.object({
  folderName: z.string().min(1).max(200).optional(),
  files: z
    .array(
      z.object({
        fileId: z
          .string()
          .min(1)
          .max(64)
          .regex(/^[a-zA-Z0-9_-]+$/),
        name: z.string().min(1).max(255),
        size: z.number().int().nonnegative(),
        relativePath: z.string().max(512).optional(),
      })
    )
    .min(1)
    .max(5000),
});
export type PreflightRequest = z.infer<typeof PreflightRequestSchema>;

export const PreflightResponseSchema = z.object({
  matchingFileIds: z.array(z.string()),
});
export type PreflightResponse = z.infer<typeof PreflightResponseSchema>;

export const CommitFileRequestSchema = z.object({
  sha256: z.string().length(64).optional(),
});
export type CommitFileRequest = z.infer<typeof CommitFileRequestSchema>;

export const UploadStatusResponseSchema = z.object({
  received: z.number().int().nonnegative(),
});
export type UploadStatusResponse = z.infer<typeof UploadStatusResponseSchema>;

export const PeerDeviceSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: DeviceTypeSchema,
  os: z.string(),
  ip: z.string(),
  port: z.number().int(),
  online: z.boolean(),
  lastSeenMs: z.number().int(),
  source: z.enum(['lan', 'qr']),
  version: z.number().int(),
});
export type PeerDevice = z.infer<typeof PeerDeviceSchema>;

export const QrConnectInputSchema = z.object({
  raw: z.string().min(1).max(4096),
});

export const DEVICE_NAME_MAX_LENGTH = 32;

export const AutoReceiveModeSchema = z.enum(['off', 'trusted', 'everyone']);
export type AutoReceiveMode = z.infer<typeof AutoReceiveModeSchema>;

export interface TrustedDevice {
  id: string;
  name: string;
  type: DeviceType;
  addedAtIso: string;
}

export interface AutoAcceptedEvent {
  senderId: string;
  senderName: string;
  senderType: DeviceType;
  senderIp: string;
  folderName?: string;
  fileCount: number;
  isText: boolean;
  totalBytes: number;
  timestampIso: string;
}

export const RemoveTrustedDeviceSchema = z.object({
  deviceId: SafeIdSchema,
});

export const SettingsSchema = z.object({
  deviceName: z
    .string()
    .trim()
    .min(1, 'Device name cannot be empty.')
    .max(DEVICE_NAME_MAX_LENGTH, `Device name must be ${DEVICE_NAME_MAX_LENGTH} characters or fewer.`),
  deviceType: DeviceTypeSchema,
  downloadDir: z.string().trim().min(1, 'Save location is required.').max(260),
  port: z.number().int().min(1024, 'Port must be between 1024 and 65535.').max(65535),
  maxConcurrentFiles: z.number().int().min(1).max(MAX_CONCURRENT_FILES),
  preserveFolders: z.boolean(),
  verifySha256: z.boolean(),
  autoReceive: AutoReceiveModeSchema.default('off'),
});
export type AppSettings = z.infer<typeof SettingsSchema>;

export interface LocalDeviceIdentity {
  id: string;
  name: string;
  type: DeviceType;
  os: string;
  ip: string;
  ips: string[];
  port: number;
  subnet: string;
  online: boolean;
}

export interface DiscoveryStatus {
  active: boolean;
  port: number;
  multicastGroup: string;
  interfaceCount: number;
  error?: string;
}

export interface FirewallStatus {
  platform: string;
  supported: boolean;
  allowed: boolean;
  message: string;
}

export interface SpeedSample {
  time: string;
  mbps: number;
}

/**
 * In-memory current-session transfer record (never persisted to disk).
 */
export interface SessionTransferEntry {
  id: string;
  sessionId: string;
  /** Present on individual file rows; omitted on single folder rows */
  fileId?: string;
  direction: TransferDirection;
  peerId: string;
  peerName: string;
  peerType: DeviceType;
  peerIp: string;
  peerPort: number;
  dateLabel: string;
  timestampIso: string;
  timeText: string;
  status: TransferStatus;
  folderName?: string;
  /** Present on folder rows to show completed count out of files.length (e.g. 12 of 40) */
  completedFilesCount?: number;
  files: FileMeta[];
  totalBytes: number;
  bytesTransferred: number;
  avgSpeedMbps: number;
  errorMessage?: string;
  statusNote?: string;
  skippedCount?: number;
  alreadyExistsCount?: number;
  hasIncompletePart?: boolean;
  /** Retained in memory on sender only so Retry can resend during the session */
  retryFilePaths?: string[];
  retryFolderPath?: string;
}

export interface ActiveTransfer {
  sessionId: string;
  peerId: string;
  peerName: string;
  peerType: DeviceType;
  peerIp: string;
  direction: TransferDirection;
  status: TransferStatus;
  folderName?: string;
  files: FileMeta[];
  currentFileIndex: number;
  totalBytes: number;
  bytesTransferred: number;
  speedMbps: number;
  etaSeconds: number;
  speedHistory: SpeedSample[];
  errorMessage?: string;
  startedAtIso: string;
}

export interface IncomingRequest {
  id: string;
  senderId: string;
  senderName: string;
  senderType: DeviceType;
  senderIp: string;
  folderName?: string;
  files: FileMeta[];
  totalBytes: number;
  requestedAtIso: string;
  duplicates?: DuplicateFilePlan[];
}

export interface PickedLocalFile extends FileMeta {
  localPath: string;
}

export interface PickedFolderResult {
  folderName: string;
  folderPath: string;
  files: PickedLocalFile[];
  totalBytes: number;
}

export const SendFilesRequestSchema = z.object({
  ip: Ipv4Schema,
  port: z.number().int().min(1024).max(65535),
  peerId: z.string().min(1).max(64),
  peerName: z.string().min(1).max(64),
  peerType: DeviceTypeSchema,
  folderName: z.string().min(1).max(200).optional(),
  folderPath: z.string().min(1).max(1024).optional(),
  filePaths: z.array(z.string().min(1).max(1024)).min(1).max(5000),
});
export type SendFilesRequest = z.infer<typeof SendFilesRequestSchema>;

export interface TextMessage {
  id: string;
  direction: TransferDirection;
  peerId: string;
  peerName: string;
  peerType: DeviceType;
  peerIp: string;
  text: string;
  size: number;
  timestampIso: string;
}

const utf8Encoder = new TextEncoder();

export const SendTextRequestSchema = z.object({
  ip: Ipv4Schema,
  port: z.number().int().min(1024).max(65535),
  peerId: z.string().min(1).max(64),
  peerName: z.string().min(1).max(64),
  peerType: DeviceTypeSchema,
  text: z
    .string()
    .refine((val) => val.trim().length > 0, 'Message cannot be empty.')
    .refine(
      (val) => utf8Encoder.encode(val).byteLength <= MAX_TEXT_MESSAGE_BYTES,
      `Text message exceeds the ${MAX_TEXT_MESSAGE_BYTES / 1024} KB limit.`
    ),
});
export type SendTextRequest = z.infer<typeof SendTextRequestSchema>;

export const IncomingDecisionSchema = z.object({
  requestId: SafeIdSchema,
  accepted: z.boolean(),
  decisions: z.record(z.string(), DuplicatePolicySchema).optional(),
  trustSender: z.boolean().optional(),
});
export type IncomingDecision = z.infer<typeof IncomingDecisionSchema>;

export const CancelTransferSchema = z.object({
  sessionId: SafeIdSchema,
  fileId: SafeIdSchema.optional(),
});

export const RemoveIncompleteSchema = z.object({
  sessionId: SafeIdSchema,
  fileId: SafeIdSchema.optional(),
});

/**
 * Exact POST /stream-request body:
 * { id, name, streamId, fileName, size, mime, url }
 */
export const StreamRequestSchema = z.object({
  id: SafeIdSchema,
  name: z.string().min(1).max(64),
  streamId: SafeIdSchema,
  fileName: z.string().min(1).max(255),
  size: z.number().int().nonnegative(),
  mime: z.string().min(1).max(120),
  url: z.string().url().max(2048),
});
export type StreamRequestPayload = z.infer<typeof StreamRequestSchema>;

/**
 * Exact POST /stream-stop body:
 * { streamId }
 */
export const StreamStopSchema = z.object({
  streamId: SafeIdSchema,
});
export type StreamStopPayload = z.infer<typeof StreamStopSchema>;

export const StartStreamInputSchema = z.object({
  ip: Ipv4Schema,
  port: z.number().int().min(1024).max(65535),
  peerId: SafeIdSchema,
  peerName: z.string().min(1).max(64),
  peerType: DeviceTypeSchema,
  filePath: z.string().min(1).max(1024),
});
export type StartStreamInput = z.infer<typeof StartStreamInputSchema>;

export const IncomingStreamDecisionSchema = z.object({
  streamId: SafeIdSchema,
  accepted: z.boolean(),
  playerId: z.string().min(1).max(64).optional(),
});

export type StreamPlayerKind = 'system' | 'detected' | 'custom';

export interface StreamPlayerOption {
  id: string;
  name: string;
  kind: StreamPlayerKind;
  path?: string;
  available: boolean;
}

export interface StreamPlayerState {
  preference: string;
  players: StreamPlayerOption[];
}

export type StreamPlayerPreference = string;

export interface OpenStreamWithPlayerInput {
  url: string;
  fileName: string;
  streamId: string;
  player?: string;
}

export interface StreamOpenResult {
  opened: boolean;
  error?: string;
  playerId?: string;
}

export interface IncomingStreamRequest {
  streamId: string;
  senderId: string;
  senderName: string;
  senderType: DeviceType;
  senderIp: string;
  fileName: string;
  size: number;
  mime: string;
  url: string;
  requestedAtIso: string;
  expiresAtMs: number;
}

export type StreamSessionStatus =
  | 'waiting'
  | 'active'
  | 'stopped'
  | 'declined'
  | 'expired'
  | 'error';

export interface ActiveStreamSession {
  streamId: string;
  direction: 'sending' | 'receiving';
  peerId: string;
  peerName: string;
  peerType: DeviceType;
  peerIp: string;
  peerPort: number;
  fileName: string;
  size: number;
  mime: string;
  url: string;
  status: StreamSessionStatus;
  startedAtIso: string;
  errorMessage?: string;
}

export interface StreamEvent {
  type:
    | 'outgoing-updated'
    | 'outgoing-stopped'
    | 'incoming-stopped'
    | 'incoming-expired'
    | 'open-player-error';
  streamId: string;
  session?: ActiveStreamSession;
  message?: string;
}

export interface TransferFileState {
  fileId: string;
  status: TransferStatus;
  bytesTransferred: number;
  speedMbps: number;
  errorMessage?: string;
  statusNote?: string;
  hasIncompletePart?: boolean;
  sha256?: string;
}

export interface TransferProgressEvent {
  type:
    | 'started'
    | 'progress'
    | 'paused'
    | 'file-complete'
    | 'completed'
    | 'incomplete'
    | 'failed'
    | 'cancelled';
  sessionId: string;
  direction: TransferDirection;
  peerId: string;
  peerName: string;
  peerType: DeviceType;
  peerIp: string;
  peerPort?: number;
  folderName?: string;
  completedFilesCount?: number;
  files: FileMeta[];
  fileStates?: TransferFileState[];
  currentFileIndex: number;
  totalBytes: number;
  bytesTransferred: number;
  speedMbps: number;
  etaSeconds: number;
  timestampIso: string;
  errorMessage?: string;
  statusNote?: string;
  skippedCount?: number;
  alreadyExistsCount?: number;
  hasIncompletePart?: boolean;
  fileSha256?: { fileId: string; sha256: string };
}

export interface AppBootstrap {
  localDevice: LocalDeviceIdentity;
  settings: AppSettings;
  trustedDevices: TrustedDevice[];
  serverStatus: { listening: boolean; port: number; error?: string };
  discoveryStatus: DiscoveryStatus;
  firewallStatus: FirewallStatus;
  downloadDirNotice?: string;
}

// IPC_CHANNELS re-exported from ./ipc at top of file

/**
 * Typed bridge exposed to the renderer via contextBridge in Electron.
 */
export interface LocalDropBridge {
  bootstrap(): Promise<AppBootstrap>;
  connectByQr(raw: string): Promise<PeerDevice>;
  rescanDiscovery(): Promise<void>;
  pickFiles(): Promise<PickedLocalFile[]>;
  pickFolder(): Promise<PickedFolderResult | null>;
  pickMediaFile(): Promise<PickedLocalFile | null>;
  pickDirectory(defaultPath?: string): Promise<string | null>;
  inspectPaths(paths: string[]): Promise<PickedLocalFile[]>;
  getPathForFile(file: File): string | null;
  sendFiles(input: SendFilesRequest): Promise<{ sessionId: string }>;
  sendText(input: SendTextRequest): Promise<{ sessionId: string; message: TextMessage }>;
  cancelTransfer(sessionId: string, fileId?: string): Promise<void>;
  removeIncomplete(sessionId: string, fileId?: string): Promise<{ removedCount: number }>;
  respondIncoming(
    requestId: string,
    accepted: boolean,
    decisions?: Record<string, DuplicatePolicy>,
    trustSender?: boolean
  ): Promise<void>;
  startStream(input: StartStreamInput): Promise<ActiveStreamSession>;
  stopStream(streamId: string): Promise<void>;
  respondIncomingStream(
    streamId: string,
    accepted: boolean,
    playerId?: string
  ): Promise<StreamOpenResult>;
  getStreamPlayerState(): Promise<StreamPlayerState>;
  setStreamPlayerPreference(playerId: string): Promise<StreamPlayerState>;
  pickStreamPlayerExecutable(): Promise<StreamPlayerState | null>;
  openStreamWithPlayer(input: OpenStreamWithPlayerInput): Promise<StreamOpenResult>;
  updateSettings(settings: AppSettings): Promise<AppSettings>;
  removeTrustedDevice(deviceId: string): Promise<TrustedDevice[]>;
  checkFirewall(): Promise<FirewallStatus>;
  allowFirewall(): Promise<FirewallStatus>;
  onDevicesUpdated(callback: (devices: PeerDevice[]) => void): () => void;
  onTrustedDevicesUpdated(callback: (devices: TrustedDevice[]) => void): () => void;
  onIncomingRequest(callback: (req: IncomingRequest) => void): () => void;
  onAutoAccepted(callback: (event: AutoAcceptedEvent) => void): () => void;
  onTransferEvent(callback: (event: TransferProgressEvent) => void): () => void;
  onTextMessage(callback: (message: TextMessage) => void): () => void;
  onIncomingStreamRequest(callback: (req: IncomingStreamRequest) => void): () => void;
  onStreamEvent(callback: (event: StreamEvent) => void): () => void;
  onServerStatus(
    callback: (status: { listening: boolean; port: number; error?: string }) => void
  ): () => void;
  onDiscoveryStatus(callback: (status: DiscoveryStatus) => void): () => void;
  onSaveLocationNotice(callback: (payload: { downloadDir: string; notice: string }) => void): () => void;
}
