import fs from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, session, shell } from 'electron';
import { z } from 'zod';
import {
  CancelTransferSchema,
  DEFAULT_PORT,
  DISCOVERY_MULTICAST_GROUP,
  DISCOVERY_PORT,
  IPC_CHANNELS,
  IncomingDecisionSchema,
  QrConnectInputSchema,
  RemoveIncompleteSchema,
  SendFilesRequestSchema,
  SettingsSchema,
  type AppBootstrap,
  type DiscoveryStatus,
  type FirewallStatus,
  type IncomingRequest,
  type PeerDevice,
  type TransferProgressEvent,
} from '../shared/protocol';
import { LocalDropClient } from './client';
import { LocalDropDiscovery } from './discovery';
import { allowWindowsFirewall, checkWindowsFirewall } from './firewall';
import { LocalDropServer } from './server';
import { MainStateStore } from './state';

let mainWindow: BrowserWindow | null = null;
let stateStore: MainStateStore;
let server: LocalDropServer;
let discovery: LocalDropDiscovery;
const client = new LocalDropClient();
let serverStatus: AppBootstrap['serverStatus'] = { listening: false, port: DEFAULT_PORT };
let discoveryStatus: DiscoveryStatus = {
  active: false,
  port: DISCOVERY_PORT,
  multicastGroup: DISCOVERY_MULTICAST_GROUP,
  interfaceCount: 0,
};
let firewallStatus: FirewallStatus = {
  platform: process.platform,
  supported: process.platform === 'win32',
  allowed: process.platform !== 'win32',
  message: '',
};
let isCleaningUp = false;
let cleanupDone = false;

function sendToRenderer<T>(channel: string, payload: T): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send(channel, payload);
}

function createWindow(): void {
  const iconPath = path.join(__dirname, '../../assets/icon.ico');
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#E0E0D8',
    title: 'LocalDrop',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    const devUrl = process.env.ELECTRON_RENDERER_URL;
    const isAllowedDev = devUrl ? url.startsWith(devUrl) : false;
    const isLocalFile = url.startsWith('file://');
    if (!isAllowedDev && !isLocalFile) {
      event.preventDefault();
    }
  });

  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function registerIpcHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.bootstrap, (): AppBootstrap => {
    const { fallbackNotice } = stateStore.ensureSaveLocation();
    return {
      localDevice: stateStore.getLocalDevice(),
      settings: stateStore.getSettings(),
      serverStatus,
      discoveryStatus,
      firewallStatus,
      downloadDirNotice: fallbackNotice ?? stateStore.getDownloadDirNotice(),
    };
  });

  ipcMain.handle(IPC_CHANNELS.connectByQr, async (_event, rawInput: unknown) => {
    const { raw } = QrConnectInputSchema.parse(rawInput);
    const peer = await client.connectByQr(raw, stateStore.getLocalDevice());
    discovery?.upsertQrDevice(peer);
    return peer;
  });

  ipcMain.handle(IPC_CHANNELS.rescanDiscovery, () => {
    discovery?.announce();
  });

  ipcMain.handle(IPC_CHANNELS.checkFirewall, async () => {
    firewallStatus = await checkWindowsFirewall(stateStore.getSettings().port);
    return firewallStatus;
  });

  ipcMain.handle(IPC_CHANNELS.allowFirewall, async () => {
    firewallStatus = await allowWindowsFirewall(stateStore.getSettings().port);
    return firewallStatus;
  });

  ipcMain.handle(IPC_CHANNELS.pickFiles, async () => {
    if (!mainWindow) return [];
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose files to send',
      properties: ['openFile', 'multiSelections'],
    });
    if (result.canceled || result.filePaths.length === 0) return [];
    return client.inspectLocalPaths(result.filePaths);
  });

  ipcMain.handle(IPC_CHANNELS.pickFolder, async () => {
    if (!mainWindow) return null;
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose folder to send',
      properties: ['openDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return client.inspectFolderPath(result.filePaths[0]);
  });

  ipcMain.handle(IPC_CHANNELS.pickDirectory, async (_event, rawDefaultPath: unknown) => {
    if (!mainWindow) return null;
    const defaultPath =
      typeof rawDefaultPath === 'string' && rawDefaultPath.trim().length > 0
        ? rawDefaultPath
        : app.getPath('downloads');
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose save location',
      defaultPath,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  ipcMain.handle(IPC_CHANNELS.inspectPaths, async (_event, rawPaths: unknown) => {
    const paths = z.array(z.string().min(1).max(1024)).min(1).max(5000).parse(rawPaths);
    return client.inspectLocalPaths(paths);
  });

  ipcMain.handle(IPC_CHANNELS.sendFiles, async (_event, rawInput: unknown) => {
    const input = SendFilesRequestSchema.parse(rawInput);
    const settings = stateStore.getSettings();
    return client.sendFiles({
      input,
      localDevice: stateStore.getLocalDevice(),
      maxConcurrentFiles: settings.maxConcurrentFiles,
      verifySha256: settings.verifySha256,
      onEvent: (event: TransferProgressEvent) => {
        sendToRenderer(IPC_CHANNELS.onTransferEvent, event);
      },
    });
  });

  ipcMain.handle(IPC_CHANNELS.cancelTransfer, async (_event, rawInput: unknown) => {
    const { sessionId } = CancelTransferSchema.parse(rawInput);
    const cancelledSend = await client.cancelSession(sessionId);
    if (!cancelledSend) {
      server.cancelLocalReceive(sessionId);
    }
  });

  ipcMain.handle(IPC_CHANNELS.removeIncomplete, async (_event, rawInput: unknown) => {
    const { sessionId } = RemoveIncompleteSchema.parse(rawInput);
    return server.removeIncomplete(sessionId);
  });

  ipcMain.handle(IPC_CHANNELS.respondIncoming, (_event, rawInput: unknown) => {
    const { requestId, accepted, decisions } = IncomingDecisionSchema.parse(rawInput);
    server.resolveIncomingDecision(requestId, accepted, decisions);
  });

  ipcMain.handle(IPC_CHANNELS.updateSettings, async (_event, rawSettings: unknown) => {
    const prevPort = stateStore.getSettings().port;
    const validated = SettingsSchema.parse(rawSettings);
    const saved = await stateStore.updateSettings(validated);
    const notice = stateStore.getDownloadDirNotice();
    if (notice) {
      sendToRenderer(IPC_CHANNELS.onSaveLocationNotice, {
        downloadDir: saved.downloadDir,
        notice,
      });
    }
    if (saved.port !== prevPort) {
      serverStatus = await server.start(saved.port);
      sendToRenderer(IPC_CHANNELS.onServerStatus, serverStatus);
      firewallStatus = await checkWindowsFirewall(saved.port);
    }
    discovery?.announce();
    return saved;
  });
}

const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    // Allow camera permission strictly for QR scanning inside the renderer
    session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
      if (permission === 'media') {
        callback(true);
        return;
      }
      callback(false);
    });

    const defaultDownloadDir = path.join(app.getPath('downloads'), 'LocalDrop');
    stateStore = new MainStateStore(app.getPath('userData'), defaultDownloadDir);

    server = new LocalDropServer({
      getIdentity: () => {
        const id = stateStore.getLocalDevice();
        return { id: id.id, name: id.name, type: id.type, os: id.os, port: id.port };
      },
      getSettings: () => {
        const { dir, fallbackNotice } = stateStore.ensureSaveLocation();
        if (fallbackNotice) {
          sendToRenderer(IPC_CHANNELS.onSaveLocationNotice, {
            downloadDir: dir,
            notice: fallbackNotice,
          });
        }
        return stateStore.getSettings();
      },
      onIncomingRequest: (req: IncomingRequest) => {
        sendToRenderer(IPC_CHANNELS.onIncomingRequest, req);
      },
      onTransferEvent: (event: TransferProgressEvent) => {
        sendToRenderer(IPC_CHANNELS.onTransferEvent, event);
      },
      onPeerHello: (peer: PeerDevice) => {
        discovery?.upsertQrDevice(peer);
      },
      onStatusChange: (status) => {
        serverStatus = status;
        sendToRenderer(IPC_CHANNELS.onServerStatus, status);
      },
    });

    discovery = new LocalDropDiscovery({
      getIdentity: () => {
        const id = stateStore.getLocalDevice();
        return { id: id.id, name: id.name, type: id.type, port: id.port };
      },
      onDevicesUpdated: (devices: PeerDevice[]) => {
        sendToRenderer(IPC_CHANNELS.onDevicesUpdated, devices);
      },
      onStatusChange: (status: DiscoveryStatus) => {
        discoveryStatus = status;
        sendToRenderer(IPC_CHANNELS.onDiscoveryStatus, status);
      },
    });

    registerIpcHandlers();
    createWindow();

    firewallStatus = await checkWindowsFirewall(stateStore.getSettings().port);
    serverStatus = await server.start(stateStore.getSettings().port);
    sendToRenderer(IPC_CHANNELS.onServerStatus, serverStatus);

    try {
      discoveryStatus = await discovery.start();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Discovery unavailable';
      discoveryStatus = {
        active: false,
        port: DISCOVERY_PORT,
        multicastGroup: DISCOVERY_MULTICAST_GROUP,
        interfaceCount: 0,
        error: msg,
      };
    }
    sendToRenderer(IPC_CHANNELS.onDiscoveryStatus, discoveryStatus);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('before-quit', (event) => {
    if (cleanupDone) return;
    event.preventDefault();
    if (isCleaningUp) return;
    isCleaningUp = true;
    void (async () => {
      try {
        client.close();
        await Promise.all([discovery?.stop(), server?.stop()]);
      } finally {
        cleanupDone = true;
        app.quit();
      }
    })();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
