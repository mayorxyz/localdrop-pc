import { z } from 'zod';

/**
 * Shared LocalDrop LAN Protocol v1
 * Pure TypeScript + Zod. Zero Electron or DOM imports so Windows, macOS, Linux,
 * and Android clients share the exact same wire contract.
 *
 * Protocol note (Stage 4 folder update):
 * - Optional `folderName` added to `TransferRequest` so a folder transfer is
 *   grouped cleanly as a single row on both sender and receiver while keeping
 *   existing single-file requests 100% backwards-compatible.
 * - Each file inside a folder carries `relativePath` (POSIX `/` separators,
 *   sanitized and checked against traversal on both sides).
 */

export const PROTOCOL_VERSION = 1;
export const DISCOVERY_MULTICAST_GROUP = '224.0.0.167';
export const DEFAULT_PORT = 53318;
export const ANNOUNCE_INTERVAL_MS = 3_000;
export const DEVICE_TIMEOUT_MS = 10_000;
export const MAX_CONCURRENT_FILES = 6;
export const LARGE_FILE_THRESHOLD_BYTES = 16 * 1024 * 1024; // 16 MB: files >= threshold send 1 at a time
export const STREAM_BUFFER_BYTES = 1024 * 1024; // 1 MB stream buffer (benchmarked 256 KB–4 MB)
export const PROGRESS_EMIT_INTERVAL_MS = 250; // Max 4 UI progress updates per second
export const REQUEST_TIMEOUT_MS = 60_000;
export const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024; // 2 MB cap for large folder manifests

export const DeviceTypeSchema = z.enum(['desktop', 'laptop', 'phone', 'tablet']);
export type DeviceType = z.infer<typeof DeviceTypeSchema>;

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
    'Enter a valid IPv4 address (for example 192.168.1.48).'
  );

export const DiscoveryPacketSchema = z.object({
  id: SafeIdSchema,
  name: z.string().min(1).max(64),
  type: DeviceTypeSchema,
  port: z.number().int().min(1024).max(65535),
  version: z.literal(PROTOCOL_VERSION),
  timestamp: z.number().int().nonnegative(),
});
export type DiscoveryPacket = z.infer<typeof DiscoveryPacketSchema>;

export const InfoResponseSchema = z.object({
  id: SafeIdSchema,
  name: z.string().min(1).max(64),
  type: DeviceTypeSchema,
  os: z.string().min(1).max(40),
  version: z.literal(PROTOCOL_VERSION),
  port: z.number().int().min(1024).max(65535),
  accepting: z.boolean(),
});
export type InfoResponse = z.infer<typeof InfoResponseSchema>;

export const DuplicatePolicySchema = z.enum(['replace', 'skip', 'keep-both']);
export type DuplicatePolicy = z.infer<typeof DuplicatePolicySchema>;

export interface DuplicateFilePlan {
  fileId: string;
  existingPath: string;
  existingName: string;
  identical: boolean;
}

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
  sha256: z.string().length(64).optional(),
  relativePath: z.string().max(512).optional(),
  /** Source file modified time (ms since epoch) used to safely validate .part resume */
  mtimeMs: z.number().int().nonnegative().optional(),
});
export type FileMeta = z.infer<typeof FileMetaSchema>;

export const PreflightRequestSchema = z.object({
  folderName: z.string().min(1).max(200).optional(),
  files: z
    .array(
      z.object({
        id: z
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

export const TransferRequestSchema = z.object({
  senderId: SafeIdSchema,
  senderName: z.string().min(1).max(64),
  senderType: DeviceTypeSchema,
  folderName: z.string().min(1).max(200).optional(),
  files: z.array(FileMetaSchema).min(1).max(5000),
  totalBytes: z.number().int().nonnegative(),
});
export type TransferRequest = z.infer<typeof TransferRequestSchema>;

export const TransferAcceptResponseSchema = z.object({
  accepted: z.literal(true),
  sessionId: SafeIdSchema,
  token: z.string().min(16).max(128),
  acceptedFileIds: z.array(z.string()),
  skippedFileIds: z.array(z.string()).optional(),
  alreadyExistsFileIds: z.array(z.string()).optional(),
  resumeOffsets: z.record(z.string(), z.number().int().nonnegative()).optional(),
});
export type TransferAcceptResponse = z.infer<typeof TransferAcceptResponseSchema>;

export const TransferRejectResponseSchema = z.object({
  accepted: z.literal(false),
  reason: z.string().max(200),
});
export type TransferRejectResponse = z.infer<typeof TransferRejectResponseSchema>;

export const PeerDeviceSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: DeviceTypeSchema,
  os: z.string(),
  ip: z.string(),
  port: z.number().int(),
  online: z.boolean(),
  lastSeenMs: z.number().int(),
  source: z.enum(['multicast', 'manual', 'qr']),
  version: z.number().int(),
});
export type PeerDevice = z.infer<typeof PeerDeviceSchema>;

export const ManualIpInputSchema = z.object({
  ip: Ipv4Schema,
  port: z.number().int().min(1024).max(65535),
});

export const SettingsSchema = z.object({
  deviceName: z.string().trim().min(1, 'Device name is required.').max(48),
  deviceType: DeviceTypeSchema,
  downloadDir: z.string().trim().min(1, 'Download folder is required.').max(260),
  port: z.number().int().min(1024, 'Port must be between 1024 and 65535.').max(65535),
  maxConcurrentFiles: z.number().int().min(1).max(MAX_CONCURRENT_FILES),
  autoAcceptFromKnown: z.boolean(),
  preserveFolders: z.boolean(),
  verifySha256: z.boolean(),
  minimizeToTray: z.boolean(),
});
export type AppSettings = z.infer<typeof SettingsSchema>;

export interface LocalDeviceIdentity {
  id: string;
  name: string;
  type: DeviceType;
  os: string;
  ip: string;
  port: number;
  subnet: string;
  online: boolean;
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

export const IncomingDecisionSchema = z.object({
  requestId: SafeIdSchema,
  accepted: z.boolean(),
  decisions: z.record(z.string(), DuplicatePolicySchema).optional(),
});
export type IncomingDecision = z.infer<typeof IncomingDecisionSchema>;

export const CancelTransferSchema = z.object({
  sessionId: SafeIdSchema,
});

export const RemoveIncompleteSchema = z.object({
  sessionId: SafeIdSchema,
});

export interface TransferProgressEvent {
  type:
    | 'started'
    | 'progress'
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
  files: FileMeta[];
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
  isMock: boolean;
  localDevice: LocalDeviceIdentity;
  settings: AppSettings;
  serverStatus: { listening: boolean; port: number; error?: string };
}

export const IPC_CHANNELS = {
  bootstrap: 'localdrop:bootstrap',
  probeDevice: 'localdrop:probe-device',
  rescanDiscovery: 'localdrop:rescan-discovery',
  pickFiles: 'localdrop:pick-files',
  pickFolder: 'localdrop:pick-folder',
  inspectPaths: 'localdrop:inspect-paths',
  sendFiles: 'localdrop:send-files',
  cancelTransfer: 'localdrop:cancel-transfer',
  removeIncomplete: 'localdrop:remove-incomplete',
  respondIncoming: 'localdrop:respond-incoming',
  updateSettings: 'localdrop:update-settings',
  onDevicesUpdated: 'localdrop:event-devices-updated',
  onIncomingRequest: 'localdrop:event-incoming-request',
  onTransferEvent: 'localdrop:event-transfer',
  onServerStatus: 'localdrop:event-server-status',
} as const;

/**
 * Minimal typed bridge exposed to the renderer via contextBridge (Electron)
 * or replaced by the isolated mock bridge strictly in web preview mode.
 */
export interface LocalDropBridge {
  readonly isMock: boolean;
  bootstrap(): Promise<AppBootstrap>;
  probeDevice(ip: string, port: number): Promise<PeerDevice>;
  rescanDiscovery(): Promise<void>;
  pickFiles(): Promise<PickedLocalFile[]>;
  pickFolder(): Promise<PickedFolderResult | null>;
  inspectPaths(paths: string[]): Promise<PickedLocalFile[]>;
  getPathForFile(file: File): string | null;
  sendFiles(input: SendFilesRequest): Promise<{ sessionId: string }>;
  cancelTransfer(sessionId: string): Promise<void>;
  removeIncomplete(sessionId: string): Promise<{ removedCount: number }>;
  respondIncoming(
    requestId: string,
    accepted: boolean,
    decisions?: Record<string, DuplicatePolicy>
  ): Promise<void>;
  updateSettings(settings: AppSettings): Promise<AppSettings>;
  onDevicesUpdated(callback: (devices: PeerDevice[]) => void): () => void;
  onIncomingRequest(callback: (req: IncomingRequest) => void): () => void;
  onTransferEvent(callback: (event: TransferProgressEvent) => void): () => void;
  onServerStatus(
    callback: (status: { listening: boolean; port: number; error?: string }) => void
  ): () => void;
  /** Optional preview-only hooks implemented exclusively by mockBridge.ts */
  previewTriggerIncoming?: () => void;
  previewApplyScene?: (
    scene: 'default' | 'empty' | 'searching' | 'paused' | 'failed' | 'completed'
  ) => {
    transfers: SessionTransferEntry[];
    activeTransfer: ActiveTransfer | null;
    searching: boolean;
  };
}

/**
 * Settings-only persistence interface (transfer history is never saved).
 */
export interface SettingsRepository {
  loadSettings(): AppSettings | null;
  saveSettings(settings: AppSettings): void;
}
