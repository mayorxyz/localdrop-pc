import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { IPC_CHANNELS } from '../shared/ipc';
import type {
  ActiveStreamSession,
  AppBootstrap,
  AppSettings,
  AutoAcceptedEvent,
  DiscoveryStatus,
  DuplicatePolicy,
  FirewallStatus,
  IncomingRequest,
  IncomingStreamRequest,
  LocalDropBridge,
  OpenStreamWithPlayerInput,
  PeerDevice,
  PickedFolderResult,
  PickedLocalFile,
  SendFilesRequest,
  SendTextRequest,
  StartStreamInput,
  StreamEvent,
  StreamOpenResult,
  StreamPlayerState,
  TextMessage,
  TransferProgressEvent,
  TrustedDevice,
} from '../shared/protocol';

const bridge: LocalDropBridge = {
  bootstrap(): Promise<AppBootstrap> {
    return ipcRenderer.invoke(IPC_CHANNELS.bootstrap);
  },

  connectByQr(raw: string): Promise<PeerDevice> {
    return ipcRenderer.invoke(IPC_CHANNELS.connectByQr, { raw });
  },

  rescanDiscovery(): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.rescanDiscovery);
  },

  pickFiles(): Promise<PickedLocalFile[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.pickFiles);
  },

  pickFolder(): Promise<PickedFolderResult | null> {
    return ipcRenderer.invoke(IPC_CHANNELS.pickFolder);
  },

  pickMediaFile(): Promise<PickedLocalFile | null> {
    return ipcRenderer.invoke(IPC_CHANNELS.pickMediaFile);
  },

  pickDirectory(defaultPath?: string): Promise<string | null> {
    return ipcRenderer.invoke(IPC_CHANNELS.pickDirectory, defaultPath);
  },

  inspectPaths(paths: string[]): Promise<PickedLocalFile[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.inspectPaths, paths);
  },

  getPathForFile(file: File): string | null {
    try {
      const p = webUtils.getPathForFile(file);
      return p && p.length > 0 ? p : null;
    } catch {
      return null;
    }
  },

  sendFiles(input: SendFilesRequest): Promise<{ sessionId: string }> {
    return ipcRenderer.invoke(IPC_CHANNELS.sendFiles, input);
  },

  sendText(input: SendTextRequest): Promise<{ sessionId: string; message: TextMessage }> {
    return ipcRenderer.invoke(IPC_CHANNELS.sendText, input);
  },

  cancelTransfer(sessionId: string, fileId?: string): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.cancelTransfer, fileId ? { sessionId, fileId } : { sessionId });
  },

  removeIncomplete(sessionId: string, fileId?: string): Promise<{ removedCount: number }> {
    return ipcRenderer.invoke(
      IPC_CHANNELS.removeIncomplete,
      fileId ? { sessionId, fileId } : { sessionId }
    );
  },

  respondIncoming(
    requestId: string,
    accepted: boolean,
    decisions?: Record<string, DuplicatePolicy>,
    trustSender?: boolean
  ): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.respondIncoming, {
      requestId,
      accepted,
      decisions,
      trustSender,
    });
  },

  startStream(input: StartStreamInput): Promise<ActiveStreamSession> {
    return ipcRenderer.invoke(IPC_CHANNELS.startStream, input);
  },

  stopStream(streamId: string): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.stopStream, { streamId });
  },

  respondIncomingStream(
    streamId: string,
    accepted: boolean,
    playerId?: string
  ): Promise<StreamOpenResult> {
    return ipcRenderer.invoke(IPC_CHANNELS.respondIncomingStream, {
      streamId,
      accepted,
      playerId,
    });
  },

  getStreamPlayerState(): Promise<StreamPlayerState> {
    return ipcRenderer.invoke(IPC_CHANNELS.getStreamPlayerState);
  },

  setStreamPlayerPreference(playerId: string): Promise<StreamPlayerState> {
    return ipcRenderer.invoke(IPC_CHANNELS.setStreamPlayerPreference, { playerId });
  },

  pickStreamPlayerExecutable(): Promise<StreamPlayerState | null> {
    return ipcRenderer.invoke(IPC_CHANNELS.pickStreamPlayerExecutable);
  },

  openStreamWithPlayer(input: OpenStreamWithPlayerInput): Promise<StreamOpenResult> {
    return ipcRenderer.invoke(IPC_CHANNELS.openStreamWithPlayer, input);
  },

  updateSettings(settings: AppSettings): Promise<AppSettings> {
    return ipcRenderer.invoke(IPC_CHANNELS.updateSettings, settings);
  },

  removeTrustedDevice(deviceId: string): Promise<TrustedDevice[]> {
    return ipcRenderer.invoke(IPC_CHANNELS.removeTrustedDevice, { deviceId });
  },

  checkFirewall(): Promise<FirewallStatus> {
    return ipcRenderer.invoke(IPC_CHANNELS.checkFirewall);
  },

  allowFirewall(): Promise<FirewallStatus> {
    return ipcRenderer.invoke(IPC_CHANNELS.allowFirewall);
  },

  onDevicesUpdated(callback: (devices: PeerDevice[]) => void): () => void {
    const listener = (_event: Electron.IpcRendererEvent, devices: PeerDevice[]) =>
      callback(devices);
    ipcRenderer.on(IPC_CHANNELS.onDevicesUpdated, listener);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.onDevicesUpdated, listener);
  },

  onTrustedDevicesUpdated(callback: (devices: TrustedDevice[]) => void): () => void {
    const listener = (_event: Electron.IpcRendererEvent, devices: TrustedDevice[]) =>
      callback(devices);
    ipcRenderer.on(IPC_CHANNELS.onTrustedDevicesUpdated, listener);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.onTrustedDevicesUpdated, listener);
  },

  onIncomingRequest(callback: (req: IncomingRequest) => void): () => void {
    const listener = (_event: Electron.IpcRendererEvent, req: IncomingRequest) => callback(req);
    ipcRenderer.on(IPC_CHANNELS.onIncomingRequest, listener);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.onIncomingRequest, listener);
  },

  onAutoAccepted(callback: (event: AutoAcceptedEvent) => void): () => void {
    const listener = (_event: Electron.IpcRendererEvent, event: AutoAcceptedEvent) =>
      callback(event);
    ipcRenderer.on(IPC_CHANNELS.onAutoAccepted, listener);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.onAutoAccepted, listener);
  },

  onTransferEvent(callback: (event: TransferProgressEvent) => void): () => void {
    const listener = (_event: Electron.IpcRendererEvent, payload: TransferProgressEvent) =>
      callback(payload);
    ipcRenderer.on(IPC_CHANNELS.onTransferEvent, listener);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.onTransferEvent, listener);
  },

  onTextMessage(callback: (message: TextMessage) => void): () => void {
    const listener = (_event: Electron.IpcRendererEvent, message: TextMessage) =>
      callback(message);
    ipcRenderer.on(IPC_CHANNELS.onTextMessage, listener);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.onTextMessage, listener);
  },

  onIncomingStreamRequest(callback: (req: IncomingStreamRequest) => void): () => void {
    const listener = (_event: Electron.IpcRendererEvent, req: IncomingStreamRequest) =>
      callback(req);
    ipcRenderer.on(IPC_CHANNELS.onIncomingStreamRequest, listener);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.onIncomingStreamRequest, listener);
  },

  onStreamEvent(callback: (event: StreamEvent) => void): () => void {
    const listener = (_event: Electron.IpcRendererEvent, event: StreamEvent) => callback(event);
    ipcRenderer.on(IPC_CHANNELS.onStreamEvent, listener);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.onStreamEvent, listener);
  },

  onServerStatus(
    callback: (status: { listening: boolean; port: number; error?: string }) => void
  ): () => void {
    const listener = (
      _event: Electron.IpcRendererEvent,
      status: { listening: boolean; port: number; error?: string }
    ) => callback(status);
    ipcRenderer.on(IPC_CHANNELS.onServerStatus, listener);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.onServerStatus, listener);
  },

  onDiscoveryStatus(callback: (status: DiscoveryStatus) => void): () => void {
    const listener = (_event: Electron.IpcRendererEvent, status: DiscoveryStatus) =>
      callback(status);
    ipcRenderer.on(IPC_CHANNELS.onDiscoveryStatus, listener);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.onDiscoveryStatus, listener);
  },

  onSaveLocationNotice(
    callback: (payload: { downloadDir: string; notice: string }) => void
  ): () => void {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: { downloadDir: string; notice: string }
    ) => callback(payload);
    ipcRenderer.on(IPC_CHANNELS.onSaveLocationNotice, listener);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.onSaveLocationNotice, listener);
  },
};

try {
  contextBridge.exposeInMainWorld('localdrop', bridge);
} catch (err) {
  console.error('[LocalDrop preload] Failed to expose window.localdrop bridge:', err);
  throw err;
}
