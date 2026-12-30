import {
  DEFAULT_PORT,
  MAX_CONCURRENT_FILES,
  PROTOCOL_VERSION,
  type ActiveTransfer,
  type AppBootstrap,
  type AppSettings,
  type DuplicatePolicy,
  type FileMeta,
  type IncomingRequest,
  type LocalDropBridge,
  type PeerDevice,
  type PickedFolderResult,
  type PickedLocalFile,
  type SendFilesRequest,
  type SessionTransferEntry,
  type TransferProgressEvent,
} from '../../shared/protocol';
import { browserSettingsRepository } from '../data/repository';

/**
 * Isolated mock bridge used EXCLUSIVELY in browser web preview mode
 * when Electron's window.localdrop bridge is not present.
 *
 * All mock data lives solely inside this file — real Electron builds
 * start with empty state and never save transfer history.
 */

const MB = 1024 * 1024;
const DEMO_SHA_A = '4a9f82c10e7b53d291a4e0c8b2f6d13a9c7e4b2f0a1d8e3c5b7f9a2d4c6e8b10';

const PREVIEW_SETTINGS: AppSettings = {
  deviceName: 'Preview-PC',
  deviceType: 'desktop',
  downloadDir: 'Downloads/LocalDrop',
  port: DEFAULT_PORT,
  maxConcurrentFiles: MAX_CONCURRENT_FILES,
  autoAcceptFromKnown: false,
  preserveFolders: true,
  verifySha256: true,
  minimizeToTray: true,
};

const PREVIEW_BASE_PEER: PeerDevice = {
  id: 'preview-peer-laptop',
  name: 'Nearby Laptop',
  type: 'laptop',
  os: 'Windows 11',
  ip: '192.0.2.14',
  port: DEFAULT_PORT,
  online: true,
  lastSeenMs: 800,
  source: 'multicast',
  version: PROTOCOL_VERSION,
};

const PREVIEW_TRANSIENT_PEER: PeerDevice = {
  id: 'preview-peer-phone',
  name: 'Nearby Phone',
  type: 'phone',
  os: 'Android 15',
  ip: '192.0.2.28',
  port: DEFAULT_PORT,
  online: true,
  lastSeenMs: 300,
  source: 'multicast',
  version: PROTOCOL_VERSION,
};

function makePreviewTransfers(): SessionTransferEntry[] {
  const now = new Date();
  const timeText = now.toTimeString().slice(0, 5);
  return [
    {
      id: 'preview-tr-1',
      sessionId: 'preview-sess-folder',
      direction: 'sending',
      peerId: PREVIEW_BASE_PEER.id,
      peerName: PREVIEW_BASE_PEER.name,
      peerType: PREVIEW_BASE_PEER.type,
      peerIp: PREVIEW_BASE_PEER.ip,
      peerPort: DEFAULT_PORT,
      dateLabel: 'Today',
      timestampIso: now.toISOString(),
      timeText,
      status: 'completed',
      folderName: 'Design_Kit',
      files: [
        {
          id: 'pf-1',
          name: 'tokens.json',
          relativePath: 'Design_Kit/tokens.json',
          size: Math.round(2.4 * MB),
          mime: 'application/json',
          category: 'documents',
          sha256: DEMO_SHA_A,
        },
        {
          id: 'pf-2',
          name: 'preview.mp4',
          relativePath: 'Design_Kit/media/preview.mp4',
          size: Math.round(38.6 * MB),
          mime: 'video/mp4',
          category: 'video',
        },
        {
          id: 'pf-3',
          name: 'cover.png',
          relativePath: 'Design_Kit/media/cover.png',
          size: Math.round(6.2 * MB),
          mime: 'image/png',
          category: 'images',
        },
      ],
      totalBytes: Math.round(47.2 * MB),
      bytesTransferred: Math.round(47.2 * MB),
      avgSpeedMbps: 72.4,
    },
    {
      id: 'preview-tr-2',
      sessionId: 'preview-sess-2',
      direction: 'received',
      peerId: PREVIEW_TRANSIENT_PEER.id,
      peerName: PREVIEW_TRANSIENT_PEER.name,
      peerType: PREVIEW_TRANSIENT_PEER.type,
      peerIp: PREVIEW_TRANSIENT_PEER.ip,
      peerPort: DEFAULT_PORT,
      dateLabel: 'Today',
      timestampIso: now.toISOString(),
      timeText,
      status: 'completed',
      files: [
        {
          id: 'pf-4',
          name: 'field_photo_01.jpg',
          size: Math.round(11.8 * MB),
          mime: 'image/jpeg',
          category: 'images',
          sha256: DEMO_SHA_A,
        },
      ],
      totalBytes: Math.round(11.8 * MB),
      bytesTransferred: Math.round(11.8 * MB),
      avgSpeedMbps: 58.2,
    },
  ];
}

function makePreviewActiveTransfer(
  status: ActiveTransfer['status'] = 'sending'
): ActiveTransfer {
  const now = new Date();
  const totalBytes = Math.round(420 * MB);
  const bytesTransferred =
    status === 'completed' ? totalBytes : Math.round(totalBytes * 0.62);
  const speed = status === 'sending' ? 78.4 : 0;
  return {
    sessionId: 'preview-active-1',
    peerId: PREVIEW_BASE_PEER.id,
    peerName: PREVIEW_BASE_PEER.name,
    peerType: PREVIEW_BASE_PEER.type,
    peerIp: PREVIEW_BASE_PEER.ip,
    direction: 'sending',
    status,
    files: [
      {
        id: 'pfa-1',
        name: 'demo_clip_1080p.mp4',
        size: totalBytes,
        mime: 'video/mp4',
        category: 'video',
      },
    ],
    currentFileIndex: 0,
    totalBytes,
    bytesTransferred,
    speedMbps: speed,
    etaSeconds: status === 'sending' ? 3 : 0,
    startedAtIso: now.toISOString(),
    errorMessage:
      status === 'failed'
        ? 'Connection interrupted during preview transfer.'
        : undefined,
    speedHistory: [
      { time: '10:00:02', mbps: 44.2 },
      { time: '10:00:04', mbps: 63.5 },
      { time: '10:00:06', mbps: 74.1 },
      { time: '10:00:08', mbps: 69.8 },
      { time: '10:00:10', mbps: 82.4 },
      { time: '10:00:12', mbps: status === 'sending' ? 78.4 : 0 },
    ],
  };
}

export function createMockBridge(): LocalDropBridge {
  let devicesListener: ((devices: PeerDevice[]) => void) | null = null;
  let incomingListener: ((req: IncomingRequest) => void) | null = null;
  let transferListener: ((event: TransferProgressEvent) => void) | null = null;

  let peers: PeerDevice[] = [PREVIEW_BASE_PEER];
  const activeTimers = new Map<string, number>();
  const pendingIncoming = new Map<string, IncomingRequest>();
  let discoveryLifecycleTimers: number[] = [];

  function clearDiscoveryTimers() {
    for (const id of discoveryLifecycleTimers) {
      window.clearTimeout(id);
    }
    discoveryLifecycleTimers = [];
  }

  function schedulePeerAppearDisappear() {
    clearDiscoveryTimers();
    peers = [PREVIEW_BASE_PEER];
    devicesListener?.([...peers]);

    const appearTimer = window.setTimeout(() => {
      if (!peers.some((p) => p.id === PREVIEW_TRANSIENT_PEER.id)) {
        peers = [...peers, PREVIEW_TRANSIENT_PEER];
        devicesListener?.([...peers]);
      }
    }, 1500);

    const dropTimer = window.setTimeout(() => {
      peers = peers.filter((p) => p.id !== PREVIEW_TRANSIENT_PEER.id);
      devicesListener?.([...peers]);
    }, 11500);

    discoveryLifecycleTimers.push(appearTimer, dropTimer);
  }

  function startSimulatedStream(params: {
    sessionId: string;
    direction: 'sending' | 'received';
    peerId: string;
    peerName: string;
    peerType: PeerDevice['type'];
    peerIp: string;
    peerPort: number;
    folderName?: string;
    files: FileMeta[];
  }) {
    const totalBytes = params.files.reduce((sum, f) => sum + f.size, 0);
    let transferred = Math.round(totalBytes * 0.08);

    const emit = (
      type: TransferProgressEvent['type'],
      speedMbps: number,
      fileSha256?: { fileId: string; sha256: string }
    ) => {
      transferListener?.({
        type,
        sessionId: params.sessionId,
        direction: params.direction,
        peerId: params.peerId,
        peerName: params.peerName,
        peerType: params.peerType,
        peerIp: params.peerIp,
        peerPort: params.peerPort,
        folderName: params.folderName,
        files: params.files,
        currentFileIndex: 0,
        totalBytes,
        bytesTransferred: transferred,
        speedMbps,
        etaSeconds:
          speedMbps > 0
            ? Math.max(0, (totalBytes - transferred) / (speedMbps * MB))
            : 0,
        timestampIso: new Date().toISOString(),
        fileSha256,
      });
    };

    emit('started', 68.5);
    const timer = window.setInterval(() => {
      const speed = Number((74 + Math.sin(Date.now() / 450) * 14).toFixed(1));
      transferred = Math.min(totalBytes, transferred + Math.round(totalBytes * 0.24));

      if (transferred >= totalBytes) {
        window.clearInterval(timer);
        activeTimers.delete(params.sessionId);
        const leadFile = params.files[0];
        if (leadFile) {
          emit('file-complete', 0, { fileId: leadFile.id, sha256: DEMO_SHA_A });
        }
        emit('completed', 0);
      } else {
        emit('progress', speed);
      }
    }, 350);

    activeTimers.set(params.sessionId, timer);
  }

  return {
    isMock: true,

    async bootstrap(): Promise<AppBootstrap> {
      const savedSettings = browserSettingsRepository.loadSettings() ?? PREVIEW_SETTINGS;
      schedulePeerAppearDisappear();

      return {
        isMock: true,
        localDevice: {
          id: 'preview-local-pc',
          name: savedSettings.deviceName,
          type: savedSettings.deviceType,
          os: 'Web Preview',
          ip: '192.0.2.10',
          port: savedSettings.port,
          subnet: 'Preview LAN',
          online: true,
        },
        settings: savedSettings,
        serverStatus: { listening: true, port: savedSettings.port },
      };
    },

    async probeDevice(ip: string, port: number): Promise<PeerDevice> {
      const peer: PeerDevice = {
        id: `preview-manual-${ip.replace(/\./g, '-')}`,
        name: `Manual Device (${ip})`,
        type: 'laptop',
        os: 'Web Preview',
        ip,
        port,
        online: true,
        lastSeenMs: 200,
        source: 'manual',
        version: PROTOCOL_VERSION,
      };
      peers = [peer, ...peers.filter((p) => p.id !== peer.id)];
      devicesListener?.([...peers]);
      return peer;
    },

    async rescanDiscovery(): Promise<void> {
      schedulePeerAppearDisappear();
    },

    async pickFiles(): Promise<PickedLocalFile[]> {
      return [
        {
          id: `pf-pick-${Date.now()}`,
          name: 'sample_document.pdf',
          size: Math.round(18.4 * MB),
          mime: 'application/pdf',
          category: 'documents',
          localPath: 'preview://sample_document.pdf',
        },
      ];
    },

    async pickFolder(): Promise<PickedFolderResult> {
      const files: PickedLocalFile[] = [
        {
          id: `pfd-${Date.now()}-1`,
          name: 'notes.md',
          relativePath: 'notes.md',
          size: Math.round(1.2 * MB),
          mime: 'text/plain',
          category: 'documents',
          localPath: 'preview://Project_Folder/notes.md',
        },
        {
          id: `pfd-${Date.now()}-2`,
          name: 'shot_01.jpg',
          relativePath: 'images/shot_01.jpg',
          size: Math.round(14.6 * MB),
          mime: 'image/jpeg',
          category: 'images',
          localPath: 'preview://Project_Folder/images/shot_01.jpg',
        },
        {
          id: `pfd-${Date.now()}-3`,
          name: 'cut_final.mp4',
          relativePath: 'video/cut_final.mp4',
          size: Math.round(92.0 * MB),
          mime: 'video/mp4',
          category: 'video',
          localPath: 'preview://Project_Folder/video/cut_final.mp4',
        },
      ];
      return {
        folderName: 'Project_Folder',
        folderPath: 'preview://Project_Folder',
        files,
        totalBytes: files.reduce((s, f) => s + f.size, 0),
      };
    },

    async inspectPaths(paths: string[]): Promise<PickedLocalFile[]> {
      return paths.map((p, idx) => ({
        id: `pf-insp-${Date.now()}-${idx}`,
        name: p.split(/[\\/]/).pop() ?? `file_${idx}`,
        size: Math.round(14.2 * MB),
        mime: 'application/octet-stream',
        category: 'other',
        localPath: p,
      }));
    },

    getPathForFile(): string | null {
      return null;
    },

    async sendFiles(input: SendFilesRequest): Promise<{ sessionId: string }> {
      const sessionId = `preview-send-${Date.now().toString(36)}`;
      const files: FileMeta[] = input.filePaths.map((fp, idx) => ({
        id: `pf-s-${idx}`,
        name: fp.split(/[\\/]/).pop() ?? `file_${idx}`,
        relativePath: input.folderName ? `sub/${fp.split(/[\\/]/).pop() ?? `file_${idx}`}` : undefined,
        size: Math.round((idx === 0 ? 48.2 : 19.6) * MB),
        mime: 'application/octet-stream',
        category: 'documents',
      }));

      startSimulatedStream({
        sessionId,
        direction: 'sending',
        peerId: input.peerId,
        peerName: input.peerName,
        peerType: input.peerType,
        peerIp: input.ip,
        peerPort: input.port,
        folderName: input.folderName,
        files,
      });

      return { sessionId };
    },

    async cancelTransfer(sessionId: string): Promise<void> {
      const timer = activeTimers.get(sessionId);
      if (timer) {
        window.clearInterval(timer);
        activeTimers.delete(sessionId);
      }
    },

    async removeIncomplete(): Promise<{ removedCount: number }> {
      return { removedCount: 1 };
    },

    async respondIncoming(
      requestId: string,
      accepted: boolean,
      decisions?: Record<string, DuplicatePolicy>
    ): Promise<void> {
      const req = pendingIncoming.get(requestId);
      pendingIncoming.delete(requestId);
      if (!req || !accepted) return;

      const identicalIds = new Set(
        (req.duplicates ?? []).filter((d) => d.identical).map((d) => d.fileId)
      );
      const filesToSend = req.files.filter((file) => {
        if (identicalIds.has(file.id)) return false;
        const policy = decisions?.[file.id] ?? 'keep-both';
        return policy !== 'skip';
      });

      if (filesToSend.length === 0) {
        transferListener?.({
          type: 'completed',
          sessionId: `preview-skip-${Date.now().toString(36)}`,
          direction: 'received',
          peerId: req.senderId,
          peerName: req.senderName,
          peerType: req.senderType,
          peerIp: req.senderIp,
          peerPort: DEFAULT_PORT,
          folderName: req.folderName,
          files: req.files,
          currentFileIndex: req.files.length,
          totalBytes: req.totalBytes,
          bytesTransferred: 0,
          speedMbps: 0,
          etaSeconds: 0,
          timestampIso: new Date().toISOString(),
          statusNote: identicalIds.size > 0 ? 'Already exists' : 'Skipped',
          alreadyExistsCount: identicalIds.size,
          skippedCount: req.files.length - identicalIds.size,
        });
        return;
      }

      startSimulatedStream({
        sessionId: `preview-recv-${Date.now().toString(36)}`,
        direction: 'received',
        peerId: req.senderId,
        peerName: req.senderName,
        peerType: req.senderType,
        peerIp: req.senderIp,
        peerPort: DEFAULT_PORT,
        folderName: req.folderName,
        files: filesToSend,
      });
    },

    async updateSettings(settings: AppSettings): Promise<AppSettings> {
      browserSettingsRepository.saveSettings(settings);
      return settings;
    },

    onDevicesUpdated(callback: (nextDevices: PeerDevice[]) => void): () => void {
      devicesListener = callback;
      callback([...peers]);
      return () => {
        if (devicesListener === callback) devicesListener = null;
      };
    },

    onIncomingRequest(callback: (req: IncomingRequest) => void): () => void {
      incomingListener = callback;
      return () => {
        if (incomingListener === callback) incomingListener = null;
      };
    },

    onTransferEvent(callback: (event: TransferProgressEvent) => void): () => void {
      transferListener = callback;
      return () => {
        if (transferListener === callback) transferListener = null;
      };
    },

    onServerStatus(): () => void {
      return () => {};
    },

    previewTriggerIncoming(): void {
      const id = `preview-in-${Date.now().toString(36)}`;
      const req: IncomingRequest = {
        id,
        senderId: PREVIEW_BASE_PEER.id,
        senderName: PREVIEW_BASE_PEER.name,
        senderType: PREVIEW_BASE_PEER.type,
        senderIp: PREVIEW_BASE_PEER.ip,
        folderName: 'Trip_Photos',
        requestedAtIso: new Date().toISOString(),
        totalBytes: Math.round(62.4 * MB),
        files: [
          {
            id: 'pin-1',
            name: 'day1.jpg',
            relativePath: 'day1/day1.jpg',
            size: Math.round(14.4 * MB),
            mime: 'image/jpeg',
            category: 'images',
          },
          {
            id: 'pin-2',
            name: 'clip.mp4',
            relativePath: 'day2/clip.mp4',
            size: Math.round(48.0 * MB),
            mime: 'video/mp4',
            category: 'video',
          },
        ],
        duplicates: [
          {
            fileId: 'pin-1',
            existingPath: 'Trip_Photos/day1/day1.jpg',
            existingName: 'day1.jpg',
            identical: true,
          },
          {
            fileId: 'pin-2',
            existingPath: 'Trip_Photos/day2/clip.mp4',
            existingName: 'clip.mp4',
            identical: false,
          },
        ],
      };
      pendingIncoming.set(id, req);
      incomingListener?.(req);
    },

    previewApplyScene(scene) {
      if (scene === 'empty') {
        return { transfers: [], activeTransfer: null, searching: false };
      }
      if (scene === 'searching') {
        schedulePeerAppearDisappear();
        return {
          transfers: makePreviewTransfers(),
          activeTransfer: null,
          searching: true,
        };
      }
      if (scene === 'paused') {
        return {
          transfers: makePreviewTransfers(),
          activeTransfer: makePreviewActiveTransfer('paused'),
          searching: false,
        };
      }
      if (scene === 'failed') {
        const failed = makePreviewTransfers().map((t, i) =>
          i === 0
            ? {
                ...t,
                status: 'incomplete' as const,
                bytesTransferred: Math.round(t.totalBytes * 0.42),
                hasIncompletePart: true,
                errorMessage: 'Incomplete download saved as .part.',
              }
            : t
        );
        return {
          transfers: failed,
          activeTransfer: makePreviewActiveTransfer('failed'),
          searching: false,
        };
      }
      if (scene === 'completed') {
        return {
          transfers: makePreviewTransfers(),
          activeTransfer: makePreviewActiveTransfer('completed'),
          searching: false,
        };
      }
      return {
        transfers: makePreviewTransfers(),
        activeTransfer: makePreviewActiveTransfer('sending'),
        searching: false,
      };
    },
  };
}
