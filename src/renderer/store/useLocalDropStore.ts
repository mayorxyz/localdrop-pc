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
  DISCOVERY_MULTICAST_GROUP,
  DISCOVERY_PORT,
  MAX_CONCURRENT_FILES,
  type ActiveStreamSession,
  type ActiveTransfer,
  type AppSettings,
  type DiscoveryStatus,
  type DuplicatePolicy,
  type FileCategory,
  type FileMeta,
  type FirewallStatus,
  type IncomingRequest,
  type IncomingStreamRequest,
  type LocalDeviceIdentity,
  type PeerDevice,
  type PickedFolderResult,
  type PickedLocalFile,
  type SessionTransferEntry,
  type StreamEvent,
  type StreamPlayerState,
  type TextMessage,
  type TransferProgressEvent,
  type TransferStatus,
  type TrustedDevice,
} from '../../shared/protocol';
import { getBridge, isElectronRuntime } from '../bridge/runtime';

export type NavTab = 'transfers' | 'text' | 'stream' | 'devices' | 'settings';
export type ThemeMode = 'system' | 'light' | 'dark';
export type FilterKey =
  | 'all'
  | 'sending'
  | 'received'
  | 'video'
  | 'images'
  | 'documents'
  | 'other';

const THEME_STORAGE_KEY = 'localdrop-theme';
const TEXT_HISTORY_STORAGE_KEY = 'localdrop-text-history';
const MAX_TEXT_HISTORY = 200;

function readStoredTextHistory(): TextMessage[] {
  try {
    const raw = window.localStorage.getItem(TEXT_HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is TextMessage =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as TextMessage).id === 'string' &&
          typeof (item as TextMessage).text === 'string' &&
          typeof (item as TextMessage).timestampIso === 'string' &&
          ((item as TextMessage).direction === 'sending' ||
            (item as TextMessage).direction === 'received')
      )
      .slice(-MAX_TEXT_HISTORY);
  } catch {
    return [];
  }
}

function writeStoredTextHistory(messages: TextMessage[]): void {
  try {
    window.localStorage.setItem(
      TEXT_HISTORY_STORAGE_KEY,
      JSON.stringify(messages.slice(-MAX_TEXT_HISTORY))
    );
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

function readStoredTheme(): ThemeMode {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw;
  } catch {
    // Ignore storage errors
  }
  return 'system';
}

function resolveTheme(mode: ThemeMode): 'light' | 'dark' {
  if (mode === 'light' || mode === 'dark') return mode;
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches) {
    return 'dark';
  }
  return 'light';
}

function applyThemeClass(resolved: 'light' | 'dark'): void {
  if (typeof document === 'undefined') return;
  document.documentElement.classList.toggle('dark', resolved === 'dark');
}

const initialThemeMode: ThemeMode = typeof window !== 'undefined' ? readStoredTheme() : 'system';
const initialResolvedTheme: 'light' | 'dark' = resolveTheme(initialThemeMode);
applyThemeClass(initialResolvedTheme);
const initialTextMessages: TextMessage[] =
  typeof window !== 'undefined' ? readStoredTextHistory() : [];

interface PendingDrop {
  folderName?: string;
  folderPath?: string;
  files: Array<FileMeta & { localPath?: string }>;
  totalBytes: number;
}

interface LocalDropState {
  initialized: boolean;
  bridgeUnavailable: boolean;
  serverStatus: { listening: boolean; port: number; error?: string };
  discoveryStatus: DiscoveryStatus;
  firewallStatus: FirewallStatus;
  downloadDirNotice: string | null;
  localDevice: LocalDeviceIdentity;

  activeTab: NavTab;
  activeFilter: FilterKey;
  sortOrder: 'newest' | 'largest';
  theme: ThemeMode;
  resolvedTheme: 'light' | 'dark';
  settings: AppSettings;
  trustedDevices: TrustedDevice[];
  devices: PeerDevice[];
  isSearchingDevices: boolean;
  /** Current session only — never persisted to disk, cleared when the app closes */
  transfers: SessionTransferEntry[];
  /** Local plain-text message history (stored in localStorage only) */
  textMessages: TextMessage[];
  activeTransfer: ActiveTransfer | null;
  incomingRequest: IncomingRequest | null;
  selectedMediaFile: PickedLocalFile | null;
  activeStream: ActiveStreamSession | null;
  incomingStreamRequest: IncomingStreamRequest | null;
  streamPlayerError: string | null;
  streamPlayerState: StreamPlayerState;
  isDraggingFiles: boolean;
  pendingDrop: PendingDrop | null;
  toastMessage: string | null;

  initializeRuntime: () => Promise<() => void>;
  applyTransferEvent: (event: TransferProgressEvent) => void;

  setActiveTab: (tab: NavTab) => void;
  setActiveFilter: (filter: FilterKey) => void;
  toggleSortOrder: () => void;
  resetFilters: () => void;
  setTheme: (mode: ThemeMode) => void;
  toggleTheme: () => void;
  syncSystemTheme: () => void;
  updateSettings: (next: AppSettings, toastOverride?: string) => Promise<AppSettings>;
  removeTrustedDevice: (deviceId: string) => Promise<void>;

  // Current-session transfer actions
  cancelActiveTransfer: () => Promise<void>;
  cancelTransferEntry: (sessionId: string, fileId?: string) => Promise<void>;
  retryActiveTransfer: () => void;
  retryTransferEntry: (entryId: string) => Promise<void>;
  removeIncompleteEntry: (entryId: string) => Promise<void>;
  clearCompleted: () => void;

  // Discovery, QR pairing & Windows Firewall
  connectByQr: (raw: string) => Promise<void>;
  refreshDiscovery: () => Promise<void>;
  allowFirewall: () => Promise<void>;

  // Incoming request
  acceptIncomingRequest: (
    decisions?: Record<string, DuplicatePolicy>,
    trustSender?: boolean
  ) => Promise<void>;
  declineIncomingRequest: () => Promise<void>;

  // Plain-text sharing
  sendTextToDevice: (deviceId: string, text: string) => Promise<void>;
  clearTextHistory: () => void;

  // LAN media streaming (no built-in player)
  pickMediaFile: () => Promise<void>;
  clearMediaFile: () => void;
  startStreamToDevice: (deviceId: string) => Promise<void>;
  stopActiveStream: () => Promise<void>;
  acceptIncomingStream: (playerId?: string) => Promise<void>;
  declineIncomingStream: () => Promise<void>;
  clearStreamError: () => void;
  refreshStreamPlayerState: () => Promise<void>;
  setStreamPlayerPreference: (playerId: string) => Promise<StreamPlayerState | null>;
  chooseCustomStreamPlayer: () => Promise<StreamPlayerState | null>;
  reopenStreamWithPlayer: (playerId?: string) => Promise<void>;

  // Drag-and-drop, file & folder pickers
  setDraggingFiles: (dragging: boolean) => void;
  stageDroppedFiles: (files: Array<FileMeta & { localPath?: string }>) => void;
  openFilePicker: () => Promise<void>;
  openFolderPicker: () => Promise<void>;
  pickAndSendToDevice: (device: PeerDevice) => Promise<void>;
  clearPendingDrop: () => void;
  sendPendingDropToDevice: (deviceId: string) => Promise<void>;

  clearToast: () => void;
}

const emptySettings: AppSettings = {
  deviceName: '',
  deviceType: 'desktop',
  downloadDir: '',
  port: DEFAULT_PORT,
  maxConcurrentFiles: MAX_CONCURRENT_FILES,
  preserveFolders: true,
  verifySha256: true,
  autoReceive: 'off',
};

const emptyLocalDevice: LocalDeviceIdentity = {
  id: '',
  name: 'localdrop',
  type: 'desktop',
  os: '',
  ip: '0.0.0.0',
  ips: [],
  port: DEFAULT_PORT,
  subnet: '',
  online: false,
};

export const useLocalDropStore = create<LocalDropState>((set, get) => ({
  initialized: false,
  bridgeUnavailable: false,
  serverStatus: { listening: false, port: DEFAULT_PORT },
  discoveryStatus: {
    active: false,
    port: DISCOVERY_PORT,
    multicastGroup: DISCOVERY_MULTICAST_GROUP,
    interfaceCount: 0,
  },
  firewallStatus: {
    platform: '',
    supported: false,
    allowed: true,
    message: '',
  },
  downloadDirNotice: null,
  localDevice: emptyLocalDevice,

  activeTab: 'transfers',
  activeFilter: 'all',
  sortOrder: 'newest',
  theme: initialThemeMode,
  resolvedTheme: initialResolvedTheme,
  settings: emptySettings,
  trustedDevices: [],
  devices: [],
  isSearchingDevices: false,
  transfers: [],
  textMessages: initialTextMessages,
  activeTransfer: null,
  incomingRequest: null,
  selectedMediaFile: null,
  activeStream: null,
  incomingStreamRequest: null,
  streamPlayerError: null,
  streamPlayerState: {
    preference: 'system',
    players: [
      { id: 'system', name: 'System default', kind: 'system', available: true },
    ],
  },
  isDraggingFiles: false,
  pendingDrop: null,
  toastMessage: null,

  initializeRuntime: async () => {
    if (!isElectronRuntime()) {
      set({
        initialized: true,
        bridgeUnavailable: true,
        toastMessage: null,
      });
      return () => {};
    }
    const activeBridge = getBridge();
    const unsubDevices = activeBridge.onDevicesUpdated((nextDevices) => {
      set({ devices: nextDevices });
    });
    const unsubTrusted = activeBridge.onTrustedDevicesUpdated((nextTrusted) => {
      set({ trustedDevices: nextTrusted });
    });
    const unsubIncoming = activeBridge.onIncomingRequest((req) => {
      set({ incomingRequest: req });
    });
    const unsubAutoAccepted = activeBridge.onAutoAccepted((event) => {
      const label = event.isText
        ? `Auto-received text from ${event.senderName}`
        : event.folderName
          ? `Auto-received folder ${event.folderName} from ${event.senderName}`
          : `Auto-received ${event.fileCount} ${event.fileCount === 1 ? 'file' : 'files'} from ${event.senderName}`;
      set({ toastMessage: label });
    });
    const unsubTransfer = activeBridge.onTransferEvent((event) => {
      get().applyTransferEvent(event);
    });
    const unsubTextMessage = activeBridge.onTextMessage((message) => {
      set((state) => {
        if (state.textMessages.some((m) => m.id === message.id)) {
          return {};
        }
        const next = [...state.textMessages, message].slice(-MAX_TEXT_HISTORY);
        writeStoredTextHistory(next);
        if (message.direction === 'received') {
          return {
            textMessages: next,
            activeTab: 'text',
            toastMessage: `Message received from ${message.peerName}`,
          };
        }
        return { textMessages: next };
      });
    });
    const unsubStatus = activeBridge.onServerStatus((status) => {
      set({ serverStatus: status });
    });
    const unsubDiscoveryStatus = activeBridge.onDiscoveryStatus((status) => {
      set({ discoveryStatus: status });
    });
    const unsubSaveNotice = activeBridge.onSaveLocationNotice(({ downloadDir, notice }) => {
      set((state) => ({
        settings: { ...state.settings, downloadDir },
        downloadDirNotice: notice,
        toastMessage: notice,
      }));
    });
    const unsubIncomingStream = activeBridge.onIncomingStreamRequest((req) => {
      set({ incomingStreamRequest: req, streamPlayerError: null });
    });
    const unsubStreamEvent = activeBridge.onStreamEvent((event: StreamEvent) => {
      set((state) => {
        if (event.type === 'outgoing-updated' && event.session) {
          const isTerminal =
            event.session.status === 'declined' ||
            event.session.status === 'expired' ||
            event.session.status === 'stopped' ||
            event.session.status === 'error';
          return {
            activeStream: event.session,
            toastMessage: isTerminal
              ? (event.message ?? `Stream ${event.session.status}`)
              : event.session.status === 'active'
                ? `Streaming to ${event.session.peerName}`
                : state.toastMessage,
          };
        }
        if (event.type === 'outgoing-stopped') {
          const matches = state.activeStream?.streamId === event.streamId;
          return {
            activeStream:
              matches && state.activeStream
                ? { ...state.activeStream, status: 'stopped', errorMessage: event.message }
                : state.activeStream,
            toastMessage: event.message ?? 'Stream stopped',
          };
        }
        if (event.type === 'incoming-stopped' || event.type === 'incoming-expired') {
          const clearingModal = state.incomingStreamRequest?.streamId === event.streamId;
          const matchesActive = state.activeStream?.streamId === event.streamId;
          return {
            incomingStreamRequest: clearingModal ? null : state.incomingStreamRequest,
            activeStream:
              matchesActive && state.activeStream
                ? {
                    ...state.activeStream,
                    status: event.type === 'incoming-expired' ? 'expired' : 'stopped',
                    errorMessage: event.message,
                  }
                : state.activeStream,
            toastMessage: event.message ?? (event.type === 'incoming-expired' ? 'Stream request expired' : 'Stream stopped'),
          };
        }
        if (event.type === 'open-player-error') {
          const message = event.message ?? 'No media player could open this stream. Try installing VLC.';
          return {
            streamPlayerError: message,
            toastMessage: message,
          };
        }
        return {};
      });
    });

    try {
      const boot = await activeBridge.bootstrap();
      set({
        initialized: true,
        localDevice: boot.localDevice,
        settings: boot.settings,
        trustedDevices: boot.trustedDevices ?? [],
        serverStatus: boot.serverStatus,
        discoveryStatus: boot.discoveryStatus,
        firewallStatus: boot.firewallStatus,
        downloadDirNotice: boot.downloadDirNotice ?? null,
        // Current session starts empty on every launch
        transfers: [],
      });
      try {
        const playerState = await activeBridge.getStreamPlayerState();
        set({ streamPlayerState: playerState });
      } catch {
        // Keep the default System default option if detection fails
      }
      if (boot.downloadDirNotice) {
        set({ toastMessage: boot.downloadDirNotice });
      } else if (boot.serverStatus.error) {
        set({
          toastMessage: `Server error on port ${boot.serverStatus.port}: ${boot.serverStatus.error}`,
        });
      } else if (boot.discoveryStatus.error) {
        set({
          toastMessage: boot.discoveryStatus.error,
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
      unsubTrusted();
      unsubIncoming();
      unsubAutoAccepted();
      unsubTransfer();
      unsubTextMessage();
      unsubStatus();
      unsubDiscoveryStatus();
      unsubSaveNotice();
      unsubIncomingStream();
      unsubStreamEvent();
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
          : event.type === 'paused'
            ? 'paused'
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

      const fileStateById = new Map(
        (event.fileStates ?? []).map((fs) => [fs.fileId, fs])
      );

      let nextEntriesForSession: SessionTransferEntry[] = [];
      if (event.folderName) {
        const existingIdx = state.transfers.findIndex(
          (t) => t.sessionId === event.sessionId && !t.fileId
        );
        const prevEntry = existingIdx >= 0 ? state.transfers[existingIdx] : undefined;
        const completedCount =
          event.completedFilesCount ??
          (event.fileStates
            ? event.fileStates.filter((fs) => fs.status === 'completed').length
            : status === 'completed'
              ? mergedFiles.length
              : 0);

        nextEntriesForSession = [
          {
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
            completedFilesCount: completedCount,
            files: mergedFiles.map((f) => {
              const prevFile = prevEntry?.files.find((pf) => pf.id === f.id);
              const fs = fileStateById.get(f.id);
              return { ...f, sha256: fs?.sha256 ?? f.sha256 ?? prevFile?.sha256 };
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
          },
        ];
      } else {
        nextEntriesForSession = mergedFiles.map((file, idx) => {
          const entryId = `tr-${event.sessionId}:${file.id}`;
          const prevEntry = state.transfers.find((t) => t.id === entryId);
          const prevFile = prevEntry?.files[0];
          const fs = fileStateById.get(file.id);
          const isSingleFallback = mergedFiles.length === 1;

          const rowStatus: TransferStatus = fs
            ? fs.status
            : isSingleFallback
              ? status
              : status === 'completed' || idx < event.currentFileIndex
                ? 'completed'
                : idx === event.currentFileIndex && (status === 'sending' || status === 'paused')
                  ? status
                  : status;
          const rowBytes = fs
            ? fs.bytesTransferred
            : isSingleFallback
              ? event.bytesTransferred
              : rowStatus === 'completed'
                ? file.size
                : 0;
          const rowSpeed = fs
            ? fs.speedMbps
            : isSingleFallback
              ? event.speedMbps
              : idx === event.currentFileIndex
                ? event.speedMbps
                : 0;

          return {
            id: entryId,
            sessionId: event.sessionId,
            fileId: file.id,
            direction: event.direction,
            peerId: event.peerId,
            peerName: event.peerName,
            peerType: event.peerType,
            peerIp: event.peerIp,
            peerPort: event.peerPort ?? prevEntry?.peerPort ?? state.settings.port,
            dateLabel: formatDateLabel(eventDate),
            timestampIso: event.timestampIso,
            timeText: formatShortTime(eventDate),
            status: rowStatus,
            files: [{ ...file, sha256: fs?.sha256 ?? file.sha256 ?? prevFile?.sha256 }],
            totalBytes: file.size,
            bytesTransferred: rowBytes,
            avgSpeedMbps: rowSpeed,
            errorMessage: fs ? fs.errorMessage : isSingleFallback ? event.errorMessage : undefined,
            statusNote: fs ? fs.statusNote : isSingleFallback ? event.statusNote : undefined,
            hasIncompletePart: fs
              ? fs.hasIncompletePart
              : isSingleFallback
                ? event.hasIncompletePart
                : false,
            retryFilePaths: prevEntry?.retryFilePaths,
          };
        });
      }

      const nextById = new Map(nextEntriesForSession.map((e) => [e.id, e]));
      const hasExistingSessionRows = state.transfers.some(
        (t) => t.sessionId === event.sessionId
      );
      const nextTransfers = hasExistingSessionRows
        ? state.transfers.map((item) => nextById.get(item.id) ?? item)
        : [...nextEntriesForSession, ...state.transfers];

      let toast = state.toastMessage;
      const completedNonFolderCount =
        event.fileStates?.filter((fs) => fs.status === 'completed').length ?? event.files.length;
      const itemLabel = event.folderName
        ? event.folderName
        : completedNonFolderCount <= 1 && event.files.length === 1
          ? (event.files[0]?.name ?? '1 file')
          : `${completedNonFolderCount} ${completedNonFolderCount === 1 ? 'file' : 'files'}`;

      if (event.type === 'completed') {
        if (event.statusNote === 'Already exists') {
          toast = `${itemLabel} already exists`;
        } else {
          toast = `${event.direction === 'sending' ? 'Sent' : 'Received'} ${itemLabel} (${event.peerName})`;
        }
      } else if (event.type === 'paused') {
        toast = 'Waiting for connection…';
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

  setTheme: (mode) => {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, mode);
    } catch {
      // Ignore storage errors
    }
    const resolved = resolveTheme(mode);
    applyThemeClass(resolved);
    set({ theme: mode, resolvedTheme: resolved });
  },

  toggleTheme: () => {
    const next: ThemeMode = get().resolvedTheme === 'dark' ? 'light' : 'dark';
    get().setTheme(next);
  },

  syncSystemTheme: () => {
    const mode = get().theme;
    if (mode !== 'system') return;
    const resolved = resolveTheme('system');
    applyThemeClass(resolved);
    set({ resolvedTheme: resolved });
  },

  updateSettings: async (next, toastOverride) => {
    if (!isElectronRuntime()) {
      const err = new Error('Open the LocalDrop desktop app (Electron) to save PC settings.');
      set({ toastMessage: err.message });
      throw err;
    }
    const saved = await getBridge().updateSettings(next);
    const fellBack = saved.downloadDir !== next.downloadDir.trim();
    set((state) => ({
      settings: saved,
      downloadDirNotice: fellBack
        ? state.downloadDirNotice
        : null,
      localDevice: {
        ...state.localDevice,
        name: saved.deviceName,
        type: saved.deviceType,
        port: saved.port,
      },
      toastMessage: fellBack
        ? state.toastMessage
        : (toastOverride ?? 'Settings saved locally'),
    }));
    return saved;
  },

  removeTrustedDevice: async (deviceId) => {
    if (!isElectronRuntime()) {
      set({ toastMessage: 'Open the LocalDrop desktop app (Electron) to manage trusted devices.' });
      return;
    }
    const updated = await getBridge().removeTrustedDevice(deviceId);
    set({
      trustedDevices: updated,
      toastMessage: 'Trusted device removed',
    });
  },

  cancelActiveTransfer: async () => {
    const current = get().activeTransfer;
    if (!current) return;
    await get().cancelTransferEntry(current.sessionId);
  },

  cancelTransferEntry: async (sessionId, fileId) => {
    await getBridge().cancelTransfer(sessionId, fileId);
    set((state) => {
      const nextTransfers = state.transfers.map((item) => {
        if (item.sessionId !== sessionId) return item;
        if (fileId && item.fileId !== fileId) return item;
        if (item.status === 'incomplete' || item.status === 'completed') return item;
        return {
          ...item,
          status: 'cancelled' as TransferStatus,
          avgSpeedMbps: 0,
          bytesTransferred: 0,
          errorMessage: 'Transfer cancelled.',
        };
      });
      const hasRemainingActive = nextTransfers.some(
        (item) =>
          item.sessionId === sessionId &&
          (item.status === 'sending' || item.status === 'pending' || item.status === 'paused')
      );
      return {
        activeTransfer:
          state.activeTransfer?.sessionId === sessionId && (!fileId || !hasRemainingActive)
            ? null
            : state.activeTransfer,
        transfers: nextTransfers,
        toastMessage: 'Transfer cancelled',
      };
    });
  },

  retryActiveTransfer: () => {
    const active = get().activeTransfer;
    if (!active) return;
    const retryable = get().transfers.filter(
      (t) =>
        t.sessionId === active.sessionId &&
        (t.status === 'failed' || t.status === 'incomplete' || t.status === 'cancelled')
    );
    if (retryable.length > 0) {
      for (const match of retryable) {
        void get().retryTransferEntry(match.id);
      }
      return;
    }
    const first = get().transfers.find((t) => t.sessionId === active.sessionId);
    if (first) void get().retryTransferEntry(first.id);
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

      set((state) => {
        let fileCursor = 0;
        return {
          transfers: state.transfers.map((t) => {
            if (t.sessionId !== sessionId) return t;
            if (t.folderName) {
              return {
                ...t,
                retryFilePaths: entry.retryFilePaths,
                retryFolderPath: entry.retryFolderPath,
              };
            }
            const filePath = entry.retryFilePaths?.[fileCursor];
            fileCursor += 1;
            return filePath ? { ...t, retryFilePaths: [filePath] } : t;
          }),
        };
      });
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
      await getBridge().removeIncomplete(entry.sessionId, entry.fileId);
      set((state) => {
        const nextTransfers = state.transfers.filter((t) => t.id !== entryId);
        const stillHasSessionRows = nextTransfers.some((t) => t.sessionId === entry.sessionId);
        return {
          transfers: nextTransfers,
          activeTransfer:
            state.activeTransfer?.sessionId === entry.sessionId && !stillHasSessionRows
              ? null
              : state.activeTransfer,
          toastMessage: 'Removed incomplete download',
        };
      });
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

  connectByQr: async (raw) => {
    set({ isSearchingDevices: true });
    try {
      const peer = await getBridge().connectByQr(raw);
      set((state) => {
        const existing = state.devices.find((d) => d.id === peer.id);
        const devices = existing
          ? state.devices.map((d) => (d.id === peer.id ? peer : d))
          : [peer, ...state.devices];
        return {
          devices,
          isSearchingDevices: false,
          toastMessage: `Paired with ${peer.name} via QR code`,
        };
      });
    } catch (err) {
      set({
        isSearchingDevices: false,
        toastMessage: err instanceof Error ? err.message : 'Unable to connect via QR code.',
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

  allowFirewall: async () => {
    try {
      const status = await getBridge().allowFirewall();
      set({
        firewallStatus: status,
        toastMessage: status.allowed ? 'Windows Firewall rules added' : status.message,
      });
    } catch (err) {
      set({
        toastMessage:
          err instanceof Error ? err.message : 'Unable to update Windows Firewall rules.',
      });
    }
  },

  acceptIncomingRequest: async (decisions, trustSender) => {
    const req = get().incomingRequest;
    if (!req) return;
    await getBridge().respondIncoming(req.id, true, decisions, trustSender);
    const isAllText = req.files.length > 0 && req.files.every((f) => f.kind === 'text');
    if (isAllText) {
      set({
        incomingRequest: null,
        activeTab: 'text',
        toastMessage: trustSender
          ? `Accepted text from ${req.senderName} and marked as trusted`
          : `Accepted text message from ${req.senderName}`,
      });
      return;
    }
    const nonIdenticalCount = (req.duplicates ?? []).filter((d) => !d.identical).length;
    const allIdentical =
      Boolean(req.duplicates?.length) &&
      req.duplicates?.length === req.files.length &&
      nonIdenticalCount === 0;
    set({
      incomingRequest: null,
      activeTab: 'transfers',
      toastMessage: trustSender
        ? `Accepted from ${req.senderName} and marked as trusted`
        : allIdentical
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

  sendTextToDevice: async (deviceId, text) => {
    if (!isElectronRuntime()) {
      const err = new Error('Open the LocalDrop desktop app (Electron) to send text.');
      set({ toastMessage: err.message });
      throw err;
    }
    const peer = get().devices.find((d) => d.id === deviceId);
    if (!peer) {
      const err = new Error('Device is no longer available.');
      set({ toastMessage: err.message });
      throw err;
    }

    set({ toastMessage: `Waiting for ${peer.name} to accept…` });
    try {
      const { message } = await getBridge().sendText({
        ip: peer.ip,
        port: peer.port,
        peerId: peer.id,
        peerName: peer.name,
        peerType: peer.type,
        text,
      });
      set((state) => {
        const next = state.textMessages.some((m) => m.id === message.id)
          ? state.textMessages
          : [...state.textMessages, message].slice(-MAX_TEXT_HISTORY);
        writeStoredTextHistory(next);
        return {
          textMessages: next,
          toastMessage: `Sent message to ${peer.name}`,
        };
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : `Failed to send text to ${peer.name}`;
      set({ toastMessage: msg });
      throw err;
    }
  },

  clearTextHistory: () => {
    writeStoredTextHistory([]);
    set({
      textMessages: [],
      toastMessage: 'Cleared text history',
    });
  },

  pickMediaFile: async () => {
    if (!isElectronRuntime()) {
      set({ toastMessage: 'Open the LocalDrop desktop app (Electron) to choose a media file.' });
      return;
    }
    try {
      const picked = await getBridge().pickMediaFile();
      if (!picked) return;
      set({ selectedMediaFile: picked, streamPlayerError: null });
    } catch (err) {
      set({
        toastMessage: err instanceof Error ? err.message : 'Unable to pick media file.',
      });
    }
  },

  clearMediaFile: () => set({ selectedMediaFile: null }),

  startStreamToDevice: async (deviceId) => {
    if (!isElectronRuntime()) {
      set({ toastMessage: 'Open the LocalDrop desktop app (Electron) to stream media.' });
      return;
    }
    const { selectedMediaFile, devices, activeStream } = get();
    const peer = devices.find((d) => d.id === deviceId);
    if (!selectedMediaFile || !peer) return;

    // Stop any existing hosted stream cleanly before starting a new one
    if (activeStream && (activeStream.status === 'waiting' || activeStream.status === 'active')) {
      try {
        await getBridge().stopStream(activeStream.streamId);
      } catch {
        // Proceed with starting new stream
      }
    }

    set({
      activeTab: 'stream',
      streamPlayerError: null,
      toastMessage: `Waiting for ${peer.name} to accept stream…`,
    });

    try {
      const session = await getBridge().startStream({
        ip: peer.ip,
        port: peer.port,
        peerId: peer.id,
        peerName: peer.name,
        peerType: peer.type,
        filePath: selectedMediaFile.localPath,
      });
      set({ activeStream: session });
    } catch (err) {
      set({
        toastMessage: err instanceof Error ? err.message : `Unable to start stream to ${peer.name}.`,
      });
    }
  },

  stopActiveStream: async () => {
    const active = get().activeStream;
    if (!active || !isElectronRuntime()) {
      set({ activeStream: null });
      return;
    }
    try {
      await getBridge().stopStream(active.streamId);
    } catch {
      // Ignore stop error if already closed
    }
    set({
      activeStream: { ...active, status: 'stopped' },
      toastMessage: 'Stream stopped',
    });
  },

  acceptIncomingStream: async (playerId) => {
    const req = get().incomingStreamRequest;
    if (!req || !isElectronRuntime()) return;

    const selectedPlayerId = playerId ?? get().streamPlayerState.preference;
    const selectedPlayer = get().streamPlayerState.players.find(
      (player) => player.id === selectedPlayerId
    );

    const session: ActiveStreamSession = {
      streamId: req.streamId,
      direction: 'receiving',
      peerId: req.senderId,
      peerName: req.senderName,
      peerType: req.senderType,
      peerIp: req.senderIp,
      peerPort: 0,
      fileName: req.fileName,
      size: req.size,
      mime: req.mime,
      url: req.url,
      status: 'active',
      startedAtIso: new Date().toISOString(),
    };

    set({
      incomingStreamRequest: null,
      activeStream: session,
      activeTab: 'stream',
      streamPlayerError: null,
    });

    try {
      const res = await getBridge().respondIncomingStream(req.streamId, true, selectedPlayerId);
      if (!res.opened) {
        const msg = res.error ?? 'Unable to open stream in the selected media player.';
        set({
          streamPlayerError: msg,
          activeStream: session,
          toastMessage: msg,
        });
      } else {
        set({
          toastMessage: `Opened ${req.fileName} in ${selectedPlayer?.name ?? 'your media player'}`,
        });
      }
      await get().refreshStreamPlayerState();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to open stream in media player.';
      set({
        streamPlayerError: msg,
        activeStream: session,
        toastMessage: msg,
      });
    }
  },

  declineIncomingStream: async () => {
    const req = get().incomingStreamRequest;
    if (req && isElectronRuntime()) {
      try {
        await getBridge().respondIncomingStream(req.streamId, false);
      } catch {
        // Ignore if request already expired
      }
    }
    set({ incomingStreamRequest: null, toastMessage: 'Incoming stream declined' });
  },

  clearStreamError: () => set({ streamPlayerError: null }),

  refreshStreamPlayerState: async () => {
    if (!isElectronRuntime()) return;
    try {
      const playerState = await getBridge().getStreamPlayerState();
      set({ streamPlayerState: playerState });
    } catch {
      // Keep previous player options if detection fails
    }
  },

  setStreamPlayerPreference: async (playerId) => {
    if (!isElectronRuntime()) return null;
    try {
      const playerState = await getBridge().setStreamPlayerPreference(playerId);
      set({ streamPlayerState: playerState, streamPlayerError: null });
      return playerState;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to select media player.';
      set({ streamPlayerError: msg, toastMessage: msg });
      return null;
    }
  },

  chooseCustomStreamPlayer: async () => {
    if (!isElectronRuntime()) return null;
    try {
      const playerState = await getBridge().pickStreamPlayerExecutable();
      if (!playerState) return null;
      set({ streamPlayerState: playerState, streamPlayerError: null });
      return playerState;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to choose media player program.';
      set({ streamPlayerError: msg, toastMessage: msg });
      return null;
    }
  },

  reopenStreamWithPlayer: async (playerId) => {
    const active = get().activeStream;
    if (!active || active.direction !== 'receiving' || !isElectronRuntime()) return;

    const selectedPlayerId = playerId ?? get().streamPlayerState.preference;
    const selectedPlayer = get().streamPlayerState.players.find(
      (player) => player.id === selectedPlayerId
    );
    set({ streamPlayerError: null });

    try {
      const res = await getBridge().openStreamWithPlayer({
        url: active.url,
        fileName: active.fileName,
        streamId: active.streamId,
        player: selectedPlayerId,
      });
      if (!res.opened) {
        const msg = res.error ?? 'Unable to open stream in the selected media player.';
        set({ streamPlayerError: msg, toastMessage: msg });
      } else {
        set({
          toastMessage: `Opened ${active.fileName} in ${selectedPlayer?.name ?? 'your media player'}`,
        });
      }
      await get().refreshStreamPlayerState();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to open stream in media player.';
      set({ streamPlayerError: msg, toastMessage: msg });
    }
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

  pickAndSendToDevice: async (device) => {
    try {
      const picked: PickedLocalFile[] = await getBridge().pickFiles();
      if (picked.length === 0) return;

      const latestPeer = get().devices.find((d) => d.id === device.id) ?? device;
      const filePathsToSend = picked.map((f) => f.localPath).filter(Boolean);

      set({
        pendingDrop: null,
        activeTab: 'transfers',
        toastMessage: `Waiting for ${latestPeer.name} to accept…`,
      });

      if (filePathsToSend.length === 0) {
        set({
          toastMessage: 'Could not read local file path. Please try again.',
        });
        return;
      }

      const { sessionId } = await getBridge().sendFiles({
        ip: latestPeer.ip,
        port: latestPeer.port,
        peerId: latestPeer.id,
        peerName: latestPeer.name,
        peerType: latestPeer.type,
        filePaths: filePathsToSend,
      });

      set((curr) => {
        let fileCursor = 0;
        return {
          transfers: curr.transfers.map((t) => {
            if (t.sessionId !== sessionId) return t;
            const filePath = filePathsToSend[fileCursor];
            fileCursor += 1;
            return filePath ? { ...t, retryFilePaths: [filePath] } : t;
          }),
        };
      });
    } catch (err) {
      set({
        toastMessage: err instanceof Error ? err.message : `Failed to send to ${device.name}`,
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

    if (localPaths.length === 0) {
      set({
        toastMessage: 'Could not read local file path. Please use Send files or Send folder.',
      });
      return;
    }

    const filePathsToSend = localPaths;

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
      set((curr) => {
        let fileCursor = 0;
        return {
          transfers: curr.transfers.map((t) => {
            if (t.sessionId !== sessionId) return t;
            if (t.folderName) {
              return {
                ...t,
                retryFilePaths: filePathsToSend,
                retryFolderPath: pending.folderPath,
              };
            }
            const filePath = filePathsToSend[fileCursor];
            fileCursor += 1;
            return filePath ? { ...t, retryFilePaths: [filePath] } : t;
          }),
        };
      });
    } catch (err) {
      set({
        toastMessage: err instanceof Error ? err.message : `Failed to send to ${peer.name}`,
      });
    }
  },

  clearToast: () => set({ toastMessage: null }),
}));
