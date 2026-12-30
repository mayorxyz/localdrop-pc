import { create } from 'zustand';
import {
  formatClock,
  formatDateLabel,
  formatShortTime,
  inferCategory,
  sanitizeFileName,
} from '../../shared/format';
import {
  DEFAULT_PORT,
  MAX_CONCURRENT_FILES,
  type ActiveTransfer,
  type AppSettings,
  type DuplicatePolicy,
  type FileCategory,
  type FileMeta,
  type IncomingRequest,
  type LocalDeviceIdentity,
  type PeerDevice,
  type PickedFolderResult,
  type PickedLocalFile,
  type SessionTransferEntry,
  type TransferProgressEvent,
  type TransferStatus,
} from '../../shared/protocol';
import { getBridge } from '../bridge/runtime';

export type NavTab = 'transfers' | 'devices' | 'stream' | 'settings';
export type FilterKey =
  | 'all'
  | 'sending'
  | 'received'
  | 'video'
  | 'images'
  | 'documents'
  | 'other';

export type DemoScene = 'default' | 'empty' | 'searching' | 'paused' | 'failed' | 'completed';

interface PendingDrop {
  folderName?: string;
  folderPath?: string;
  files: Array<FileMeta & { localPath?: string }>;
  totalBytes: number;
}

interface LocalDropState {
  initialized: boolean;
  isMockMode: boolean;
  serverStatus: { listening: boolean; port: number; error?: string };
  localDevice: LocalDeviceIdentity;

  activeTab: NavTab;
  activeFilter: FilterKey;
  sortOrder: 'newest' | 'largest';
  settings: AppSettings;
  devices: PeerDevice[];
  isSearchingDevices: boolean;
  /** Current session only — never persisted to disk, cleared when the app closes */
  transfers: SessionTransferEntry[];
  activeTransfer: ActiveTransfer | null;
  incomingRequest: IncomingRequest | null;
  isDraggingFiles: boolean;
  pendingDrop: PendingDrop | null;
  demoScene: DemoScene;
  toastMessage: string | null;

  initializeRuntime: () => Promise<() => void>;
  applyTransferEvent: (event: TransferProgressEvent) => void;

  setActiveTab: (tab: NavTab) => void;
  setActiveFilter: (filter: FilterKey) => void;
  toggleSortOrder: () => void;
  resetFilters: () => void;
  updateSettings: (next: AppSettings) => Promise<void>;

  // Current-session transfer actions
  pauseActiveTransfer: () => void;
  resumeActiveTransfer: () => void;
  cancelActiveTransfer: () => Promise<void>;
  cancelTransferEntry: (sessionId: string) => Promise<void>;
  retryActiveTransfer: () => void;
  retryTransferEntry: (entryId: string) => Promise<void>;
  removeIncompleteEntry: (entryId: string) => Promise<void>;
  clearCompleted: () => void;
  tickActiveTransfer: () => void;

  // Discovery & manual IP
  addManualDevice: (ip: string, port: number) => Promise<void>;
  refreshDiscovery: () => Promise<void>;

  // Incoming request
  triggerSampleIncomingRequest: () => void;
  acceptIncomingRequest: (decisions?: Record<string, DuplicatePolicy>) => Promise<void>;
  declineIncomingRequest: () => Promise<void>;

  // Drag-and-drop, file & folder pickers
  setDraggingFiles: (dragging: boolean) => void;
  stageDroppedFiles: (files: Array<FileMeta & { localPath?: string }>) => void;
  openFilePicker: () => Promise<void>;
  openFolderPicker: () => Promise<void>;
  clearPendingDrop: () => void;
  sendPendingDropToDevice: (deviceId: string) => Promise<void>;

  // Preview scenes (delegates solely to mockBridge in web preview mode)
  applyDemoScene: (scene: DemoScene) => void;
  clearToast: () => void;
}

const emptySettings: AppSettings = {
  deviceName: '',
  deviceType: 'desktop',
  downloadDir: '',
  port: DEFAULT_PORT,
  maxConcurrentFiles: MAX_CONCURRENT_FILES,
  autoAcceptFromKnown: false,
  preserveFolders: true,
  verifySha256: true,
  minimizeToTray: true,
};

const emptyLocalDevice: LocalDeviceIdentity = {
  id: '',
  name: 'LocalDrop',
  type: 'desktop',
  os: '',
  ip: '0.0.0.0',
  port: DEFAULT_PORT,
  subnet: '',
  online: false,
};

export const useLocalDropStore = create<LocalDropState>((set, get) => ({
  initialized: false,
  isMockMode: false,
  serverStatus: { listening: false, port: DEFAULT_PORT },
  localDevice: emptyLocalDevice,

  activeTab: 'transfers',
  activeFilter: 'all',
  sortOrder: 'newest',
  settings: emptySettings,
  devices: [],
  isSearchingDevices: false,
  transfers: [],
  activeTransfer: null,
  incomingRequest: null,
  isDraggingFiles: false,
  pendingDrop: null,
  demoScene: 'default',
  toastMessage: null,

  initializeRuntime: async () => {
    const activeBridge = getBridge();
    const unsubDevices = activeBridge.onDevicesUpdated((nextDevices) => {
      set({ devices: nextDevices });
    });
    const unsubIncoming = activeBridge.onIncomingRequest((req) => {
      set({ incomingRequest: req });
    });
    const unsubTransfer = activeBridge.onTransferEvent((event) => {
      get().applyTransferEvent(event);
    });
    const unsubStatus = activeBridge.onServerStatus((status) => {
      set({ serverStatus: status });
    });

    try {
      const boot = await activeBridge.bootstrap();
      set({
        initialized: true,
        isMockMode: boot.isMock,
        localDevice: boot.localDevice,
        settings: boot.settings,
        serverStatus: boot.serverStatus,
        // Current session starts empty on every launch
        transfers: [],
      });
      if (!boot.isMock && boot.serverStatus.error) {
        set({
          toastMessage: `Server error on port ${boot.serverStatus.port}: ${boot.serverStatus.error}`,
        });
      }
    } catch (err) {
      set({
        initialized: true,
        toastMessage: err instanceof Error ? err.message : 'Unable to initialize LocalDrop.',
      });
    }

    return () => {
      unsubDevices();
      unsubIncoming();
      unsubTransfer();
      unsubStatus();
    };
  },

  applyTransferEvent: (event) =>
    set((state) => {
      const eventDate = new Date(event.timestampIso);
      const clock = formatClock(eventDate);

      const mergedFiles = event.fileSha256
        ? event.files.map((f) =>
            f.id === event.fileSha256?.fileId ? { ...f, sha256: event.fileSha256.sha256 } : f
          )
        : event.files;

      const status: TransferStatus =
        event.type === 'completed'
          ? 'completed'
          : event.type === 'incomplete'
            ? 'incomplete'
            : event.type === 'failed'
              ? 'failed'
              : event.type === 'cancelled'
                ? 'cancelled'
                : 'sending';

      const prevActive = state.activeTransfer;
      const isSameSession = prevActive?.sessionId === event.sessionId;
      const nextHistory =
        event.type === 'started'
          ? [{ time: clock, mbps: event.speedMbps }]
          : [
              ...(isSameSession ? prevActive.speedHistory : []).slice(-13),
              { time: clock, mbps: event.speedMbps },
            ];

      const updatedActive: ActiveTransfer | null =
        event.type === 'cancelled'
          ? null
          : {
              sessionId: event.sessionId,
              peerId: event.peerId,
              peerName: event.peerName,
              peerType: event.peerType,
              peerIp: event.peerIp,
              direction: event.direction,
              status,
              folderName: event.folderName,
              files: mergedFiles.map((f, idx) => {
                const oldSha = isSameSession ? prevActive.files[idx]?.sha256 : undefined;
                return { ...f, sha256: f.sha256 ?? oldSha };
              }),
              currentFileIndex: event.currentFileIndex,
              totalBytes: event.totalBytes,
              bytesTransferred: event.bytesTransferred,
              speedMbps: event.speedMbps,
              etaSeconds: event.etaSeconds,
              speedHistory: nextHistory,
              errorMessage: event.errorMessage,
              startedAtIso: isSameSession ? prevActive.startedAtIso : event.timestampIso,
            };

      const existingIdx = state.transfers.findIndex((t) => t.sessionId === event.sessionId);
      const prevEntry = existingIdx >= 0 ? state.transfers[existingIdx] : undefined;

      const entry: SessionTransferEntry = {
        id: prevEntry?.id ?? `tr-${event.sessionId}`,
        sessionId: event.sessionId,
        direction: event.direction,
        peerId: event.peerId,
        peerName: event.peerName,
        peerType: event.peerType,
        peerIp: event.peerIp,
        peerPort: event.peerPort ?? prevEntry?.peerPort ?? state.settings.port,
        dateLabel: formatDateLabel(eventDate),
        timestampIso: event.timestampIso,
        timeText: formatShortTime(eventDate),
        status,
        folderName: event.folderName ?? prevEntry?.folderName,
        files: mergedFiles.map((f) => {
          const prevFile = prevEntry?.files.find((pf) => pf.id === f.id);
          return { ...f, sha256: f.sha256 ?? prevFile?.sha256 };
        }),
        totalBytes: event.totalBytes,
        bytesTransferred: event.bytesTransferred,
        avgSpeedMbps: event.speedMbps,
        errorMessage: event.errorMessage,
        statusNote: event.statusNote,
        skippedCount: event.skippedCount,
        alreadyExistsCount: event.alreadyExistsCount,
        hasIncompletePart: event.hasIncompletePart,
        retryFilePaths: prevEntry?.retryFilePaths,
        retryFolderPath: prevEntry?.retryFolderPath,
      };

      const nextTransfers =
        existingIdx >= 0
          ? state.transfers.map((item, idx) => (idx === existingIdx ? entry : item))
          : [entry, ...state.transfers];

      let toast = state.toastMessage;
      const itemLabel = entry.folderName
        ? entry.folderName
        : `${event.files.length} ${event.files.length === 1 ? 'file' : 'files'}`;

      if (event.type === 'completed') {
        if (event.statusNote === 'Already exists') {
          toast = `${itemLabel} already exists`;
        } else {
          toast = `${event.direction === 'sending' ? 'Sent' : 'Received'} ${itemLabel} (${event.peerName})`;
        }
      } else if (event.type === 'incomplete') {
        toast = event.errorMessage ?? 'Transfer incomplete';
      } else if (event.type === 'failed') {
        toast = event.errorMessage ?? 'Transfer failed';
      } else if (event.type === 'cancelled') {
        toast = event.errorMessage ?? 'Transfer cancelled';
      }

      return {
        activeTransfer: updatedActive,
        transfers: nextTransfers,
        toastMessage: toast,
      };
    }),

  setActiveTab: (tab) => set({ activeTab: tab }),
  setActiveFilter: (filter) => set({ activeFilter: filter }),
  toggleSortOrder: () =>
    set((state) => ({
      sortOrder: state.sortOrder === 'newest' ? 'largest' : 'newest',
      toastMessage:
        state.sortOrder === 'newest' ? 'Sorted by largest transfer' : 'Sorted by newest first',
    })),
  resetFilters: () => set({ activeFilter: 'all', sortOrder: 'newest' }),

  updateSettings: async (next) => {
    const saved = await getBridge().updateSettings(next);
    set((state) => ({
      settings: saved,
      localDevice: {
        ...state.localDevice,
        name: saved.deviceName,
        type: saved.deviceType,
        port: saved.port,
      },
      toastMessage: 'Settings saved locally',
    }));
  },

  pauseActiveTransfer: () =>
    set({
      toastMessage: 'Pause and resume arrive in Stage 5. Use cancel to stop now.',
    }),

  resumeActiveTransfer: () =>
    set({
      toastMessage: 'Pause and resume arrive in Stage 5.',
    }),

  cancelActiveTransfer: async () => {
    const current = get().activeTransfer;
    if (!current) return;
    await get().cancelTransferEntry(current.sessionId);
  },

  cancelTransferEntry: async (sessionId) => {
    await getBridge().cancelTransfer(sessionId);
    set((state) => ({
      activeTransfer:
        state.activeTransfer?.sessionId === sessionId ? null : state.activeTransfer,
      transfers: state.transfers.map((item) =>
        item.sessionId === sessionId && item.status !== 'incomplete'
          ? { ...item, status: 'cancelled' as TransferStatus, avgSpeedMbps: 0 }
          : item
      ),
      toastMessage: 'Transfer cancelled',
    }));
  },

  retryActiveTransfer: () => {
    const active = get().activeTransfer;
    if (!active) return;
    const match = get().transfers.find((t) => t.sessionId === active.sessionId);
    if (match) void get().retryTransferEntry(match.id);
  },

  retryTransferEntry: async (entryId) => {
    const entry = get().transfers.find((e) => e.id === entryId);
    if (!entry) return;
    if (entry.direction !== 'sending' || !entry.retryFilePaths?.length) {
      set({
        toastMessage: 'Select the file or folder again to retry this transfer.',
      });
      return;
    }

    set({
      toastMessage: `Retrying ${entry.folderName ?? entry.files[0]?.name ?? 'transfer'}…`,
    });

    try {
      const { sessionId } = await getBridge().sendFiles({
        ip: entry.peerIp,
        port: entry.peerPort,
        peerId: entry.peerId,
        peerName: entry.peerName,
        peerType: entry.peerType,
        folderName: entry.folderName,
        folderPath: entry.retryFolderPath,
        filePaths: entry.retryFilePaths,
      });

      set((state) => ({
        transfers: state.transfers.map((t) =>
          t.sessionId === sessionId
            ? {
                ...t,
                retryFilePaths: entry.retryFilePaths,
                retryFolderPath: entry.retryFolderPath,
              }
            : t
        ),
      }));
    } catch (err) {
      set({
        toastMessage: err instanceof Error ? err.message : 'Retry failed.',
      });
    }
  },

  removeIncompleteEntry: async (entryId) => {
    const entry = get().transfers.find((e) => e.id === entryId);
    if (!entry) return;
    try {
      await getBridge().removeIncomplete(entry.sessionId);
      set((state) => ({
        transfers: state.transfers.filter((t) => t.id !== entryId),
        activeTransfer:
          state.activeTransfer?.sessionId === entry.sessionId ? null : state.activeTransfer,
        toastMessage: 'Removed incomplete download',
      }));
    } catch (err) {
      set({
        toastMessage:
          err instanceof Error ? err.message : 'Unable to remove incomplete download.',
      });
    }
  },

  clearCompleted: () =>
    set((state) => {
      const remaining = state.transfers.filter(
        (t) => t.status !== 'completed' && t.status !== 'cancelled'
      );
      const activeCleared =
        state.activeTransfer?.status === 'completed' ||
        state.activeTransfer?.status === 'cancelled';
      return {
        transfers: remaining,
        activeTransfer: activeCleared ? null : state.activeTransfer,
        toastMessage: 'Cleared completed transfers',
      };
    }),

  tickActiveTransfer: () => {
    // Progress updates come strictly from real bridge transfer events.
  },

  addManualDevice: async (ip, port) => {
    set({ isSearchingDevices: true });
    try {
      const peer = await getBridge().probeDevice(ip, port);
      set((state) => {
        const existing = state.devices.find((d) => d.id === peer.id || d.ip === peer.ip);
        const devices = existing
          ? state.devices.map((d) => (d.id === existing.id ? peer : d))
          : [peer, ...state.devices];
        return {
          devices,
          isSearchingDevices: false,
          toastMessage: `Connected to ${peer.name} (${peer.ip}:${peer.port})`,
        };
      });
    } catch (err) {
      set({
        isSearchingDevices: false,
        toastMessage: err instanceof Error ? err.message : `Could not reach ${ip}:${port}`,
      });
      throw err;
    }
  },

  refreshDiscovery: async () => {
    set({ isSearchingDevices: true });
    try {
      await getBridge().rescanDiscovery();
      set({ toastMessage: 'Announced on local network' });
    } catch (err) {
      set({
        toastMessage: err instanceof Error ? err.message : 'Unable to scan local network.',
      });
    } finally {
      window.setTimeout(() => {
        set({ isSearchingDevices: false });
      }, 900);
    }
  },

  triggerSampleIncomingRequest: () => {
    getBridge().previewTriggerIncoming?.();
  },

  acceptIncomingRequest: async (decisions) => {
    const req = get().incomingRequest;
    if (!req) return;
    await getBridge().respondIncoming(req.id, true, decisions);
    const nonIdenticalCount = (req.duplicates ?? []).filter((d) => !d.identical).length;
    const allIdentical =
      Boolean(req.duplicates?.length) &&
      req.duplicates?.length === req.files.length &&
      nonIdenticalCount === 0;
    set({
      incomingRequest: null,
      activeTab: 'transfers',
      toastMessage: allIdentical
        ? `${req.folderName ?? req.files[0]?.name ?? 'Files'} already exists`
        : req.folderName
          ? `Accepted folder ${req.folderName}`
          : `Accepted ${req.files.length} ${req.files.length === 1 ? 'file' : 'files'} from ${req.senderName}`,
    });
  },

  declineIncomingRequest: async () => {
    const req = get().incomingRequest;
    if (req) {
      await getBridge().respondIncoming(req.id, false);
    }
    set({ incomingRequest: null, toastMessage: 'Incoming transfer declined' });
  },

  setDraggingFiles: (dragging) => set({ isDraggingFiles: dragging }),

  stageDroppedFiles: (files) => {
    if (files.length === 0) return;
    const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
    set({
      isDraggingFiles: false,
      pendingDrop: { files, totalBytes },
    });
  },

  openFilePicker: async () => {
    try {
      const picked: PickedLocalFile[] = await getBridge().pickFiles();
      if (picked.length === 0) return;
      set({
        pendingDrop: {
          files: picked,
          totalBytes: picked.reduce((sum, f) => sum + f.size, 0),
        },
      });
    } catch (err) {
      set({
        toastMessage: err instanceof Error ? err.message : 'Unable to open file picker.',
      });
    }
  },

  openFolderPicker: async () => {
    try {
      const picked: PickedFolderResult | null = await getBridge().pickFolder();
      if (!picked || picked.files.length === 0) return;
      set({
        pendingDrop: {
          folderName: picked.folderName,
          folderPath: picked.folderPath,
          files: picked.files,
          totalBytes: picked.totalBytes,
        },
      });
    } catch (err) {
      set({
        toastMessage: err instanceof Error ? err.message : 'Unable to open folder picker.',
      });
    }
  },

  clearPendingDrop: () => set({ pendingDrop: null }),

  sendPendingDropToDevice: async (deviceId) => {
    const state = get();
    const pending = state.pendingDrop;
    const peer = state.devices.find((d) => d.id === deviceId);
    if (!pending || !peer) return;

    const sanitizedFiles = pending.files.map((f) => ({
      ...f,
      name: sanitizeFileName(f.name),
      category: (f.category || inferCategory(f.name, f.mime)) as FileCategory,
    }));

    const localPaths = sanitizedFiles
      .map((f) => f.localPath)
      .filter((p): p is string => Boolean(p));

    set({
      pendingDrop: null,
      activeTab: 'transfers',
      toastMessage: `Waiting for ${peer.name} to accept…`,
    });

    if (!state.isMockMode && localPaths.length === 0) {
      set({
        toastMessage: 'Could not read local file path. Please use Send files or Send folder.',
      });
      return;
    }

    const filePathsToSend =
      localPaths.length > 0 ? localPaths : sanitizedFiles.map((f) => f.name);

    try {
      const { sessionId } = await getBridge().sendFiles({
        ip: peer.ip,
        port: peer.port,
        peerId: peer.id,
        peerName: peer.name,
        peerType: peer.type,
        folderName: pending.folderName,
        folderPath: pending.folderPath,
        filePaths: filePathsToSend,
      });

      // Remember local source paths in memory only so Retry works in this session
      set((curr) => ({
        transfers: curr.transfers.map((t) =>
          t.sessionId === sessionId
            ? {
                ...t,
                retryFilePaths: filePathsToSend,
                retryFolderPath: pending.folderPath,
              }
            : t
        ),
      }));
    } catch (err) {
      set({
        toastMessage: err instanceof Error ? err.message : `Failed to send to ${peer.name}`,
      });
    }
  },

  applyDemoScene: (scene) => {
    const apply = getBridge().previewApplyScene;
    if (!apply) return;
    const next = apply(scene);
    set({
      demoScene: scene,
      transfers: next.transfers,
      activeTransfer: next.activeTransfer,
      isSearchingDevices: next.searching,
    });
  },

  clearToast: () => set({ toastMessage: null }),
}));
