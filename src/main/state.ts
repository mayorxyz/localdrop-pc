import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_PORT,
  MAX_CONCURRENT_FILES,
  SettingsSchema,
  type AppSettings,
  type LocalDeviceIdentity,
} from '../shared/protocol';
import {
  atomicWriteJson,
  formatOsLabel,
  getLocalIpv4,
  readJsonSafe,
} from './storage';

interface IdentityFile {
  id: string;
}

/**
 * Persists only device identity and user settings.
 * Transfer history is never saved; any legacy history.json is deleted on startup.
 */
export class MainStateStore {
  private readonly settingsPath: string;
  private readonly identityPath: string;

  public readonly deviceId: string;
  private settings: AppSettings;

  constructor(userDataDir: string, defaultDownloadDir: string) {
    this.settingsPath = path.join(userDataDir, 'settings.json');
    this.identityPath = path.join(userDataDir, 'identity.json');

    // Remove legacy saved history file from earlier builds if present
    const legacyHistoryPath = path.join(userDataDir, 'history.json');
    try {
      if (fs.existsSync(legacyHistoryPath)) {
        fs.unlinkSync(legacyHistoryPath);
      }
    } catch {
      // Ignore cleanup error if file is locked
    }

    const storedId = readJsonSafe<IdentityFile>(this.identityPath);
    if (storedId?.id && /^[a-zA-Z0-9_-]{8,64}$/.test(storedId.id)) {
      this.deviceId = storedId.id;
    } else {
      this.deviceId = `ld-${crypto.randomBytes(8).toString('hex')}`;
      void atomicWriteJson(this.identityPath, { id: this.deviceId });
    }

    const storedSettings = readJsonSafe<unknown>(this.settingsPath);
    const parsedSettings = SettingsSchema.safeParse(storedSettings);
    if (parsedSettings.success) {
      this.settings = parsedSettings.data;
    } else {
      this.settings = {
        deviceName: os.hostname().slice(0, 48) || 'LocalDrop-PC',
        deviceType: 'desktop',
        downloadDir: defaultDownloadDir,
        port: DEFAULT_PORT,
        maxConcurrentFiles: MAX_CONCURRENT_FILES,
        autoAcceptFromKnown: false,
        preserveFolders: true,
        verifySha256: true,
        minimizeToTray: true,
      };
    }
  }

  getSettings(): AppSettings {
    return { ...this.settings };
  }

  async updateSettings(next: AppSettings): Promise<AppSettings> {
    const validated = SettingsSchema.parse(next);
    this.settings = validated;
    await atomicWriteJson(this.settingsPath, validated);
    return this.getSettings();
  }

  getLocalDevice(): LocalDeviceIdentity {
    const net = getLocalIpv4();
    return {
      id: this.deviceId,
      name: this.settings.deviceName,
      type: this.settings.deviceType,
      os: formatOsLabel(),
      ip: net.ip,
      port: this.settings.port,
      subnet: net.subnet,
      online: true,
    };
  }
}
