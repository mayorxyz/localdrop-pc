import { contextBridge, ipcRenderer, webUtils } from 'electron';
import {
  IPC_CHANNELS,
  type AppBootstrap,
  type AppSettings,
  type DiscoveryStatus,
  type DuplicatePolicy,
  type FirewallStatus,
  type IncomingRequest,
  type LocalDropBridge,
  type PeerDevice,
  type PickedFolderResult,
  type PickedLocalFile,
  type SendFilesRequest,
  type TransferProgressEvent,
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

  cancelTransfer(sessionId: string): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.cancelTransfer, { sessionId });
  },

  removeIncomplete(sessionId: string): Promise<{ removedCount: number }> {
    return ipcRenderer.invoke(IPC_CHANNELS.removeIncomplete, { sessionId });
  },

  respondIncoming(
    requestId: string,
    accepted: boolean,
    decisions?: Record<string, DuplicatePolicy>
  ): Promise<void> {
    return ipcRenderer.invoke(IPC_CHANNELS.respondIncoming, { requestId, accepted, decisions });
  },

  updateSettings(settings: AppSettings): Promise<AppSettings> {
    return ipcRenderer.invoke(IPC_CHANNELS.updateSettings, settings);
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

  onIncomingRequest(callback: (req: IncomingRequest) => void): () => void {
    const listener = (_event: Electron.IpcRendererEvent, req: IncomingRequest) => callback(req);
    ipcRenderer.on(IPC_CHANNELS.onIncomingRequest, listener);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.onIncomingRequest, listener);
  },

  onTransferEvent(callback: (event: TransferProgressEvent) => void): () => void {
    const listener = (_event: Electron.IpcRendererEvent, payload: TransferProgressEvent) =>
      callback(payload);
    ipcRenderer.on(IPC_CHANNELS.onTransferEvent, listener);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.onTransferEvent, listener);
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

contextBridge.exposeInMainWorld('localdrop', bridge);
