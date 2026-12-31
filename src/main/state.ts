import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_PORT,
  DEVICE_NAME_MAX_LENGTH,
  MAX_CONCURRENT_FILES,
  SettingsSchema,
  type AppSettings,
  type LocalDeviceIdentity,
} from '../shared/protocol';
import {
  atomicWriteJson,
  formatOsLabel,
  getAllLocalIpv4s,
  getLocalIpv4,
  readJsonSafe,
} from './storage';

interface IdentityFile {
  id: string;
}

function getDefaultDeviceName(): string {
  const host = os.hostname().trim().slice(0, DEVICE_NAME_MAX_LENGTH).trim();
  return host || 'localdrop-PC';
}

function isWritableDirectory(dirPath: string): boolean {
  try {
    const stat = fs.statSync(dirPath);
    if (!stat.isDirectory()) return false;
    fs.accessSync(dirPath, fs.constants.R_OK | fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function ensureDefaultFolder(defaultDir: string): void {
  try {
    fs.mkdirSync(defaultDir, { recursive: true });
  } catch {
    // Caller checks writability
  }
}

/**
 * Persists only device identity and user settings.
 * Transfer history is never saved; any legacy history.json is deleted on startup.
 */
export class MainStateStore {
  private readonly settingsPath: string;
  private readonly identityPath: string;
  private readonly defaultDownloadDir: string;

  public readonly deviceId: string;
  private settings: AppSettings;
  private downloadDirNotice?: string;

  constructor(userDataDir: string, defaultDownloadDir: string) {
    this.settingsPath = path.join(userDataDir, 'settings.json');
    this.identityPath = path.join(userDataDir, 'identity.json');
    this.defaultDownloadDir = defaultDownloadDir;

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
      this.deviceId = crypto.randomUUID();
      void atomicWriteJson(this.identityPath, { id: this.deviceId });
    }

    // Create or reuse Downloads/LocalDrop on first launch and every launch
    ensureDefaultFolder(this.defaultDownloadDir);

    const rawStored = readJsonSafe<Record<string, unknown>>(this.settingsPath);
    const normalizedStored =
      rawStored && typeof rawStored === 'object'
        ? {
            ...rawStored,
            deviceName:
              typeof rawStored.deviceName === 'string' && rawStored.deviceName.trim().length > 0
                ? rawStored.deviceName.trim().slice(0, DEVICE_NAME_MAX_LENGTH).trim()
                : getDefaultDeviceName(),
            downloadDir:
              typeof rawStored.downloadDir === 'string' && rawStored.downloadDir.trim().length > 0
                ? rawStored.downloadDir.trim()
                : this.defaultDownloadDir,
          }
        : null;

    const parsedSettings = SettingsSchema.safeParse(normalizedStored);
    if (parsedSettings.success) {
      this.settings = parsedSettings.data;
      this.ensureSaveLocation();
    } else {
      this.settings = {
        deviceName: getDefaultDeviceName(),
        deviceType: 'desktop',
        downloadDir: this.defaultDownloadDir,
        port: DEFAULT_PORT,
        maxConcurrentFiles: MAX_CONCURRENT_FILES,
        preserveFolders: true,
        verifySha256: true,
      };
      void atomicWriteJson(this.settingsPath, this.settings);
    }
  }

  /**
   * Verifies the configured save location is still an accessible, writable directory.
   * If not, falls back to Downloads/LocalDrop, persists the change, and records a notice.
   * Never moves existing files.
   */
  ensureSaveLocation(): { dir: string; fallbackNotice?: string } {
    const current = this.settings.downloadDir;
    if (current === this.defaultDownloadDir) {
      ensureDefaultFolder(this.defaultDownloadDir);
      if (isWritableDirectory(this.defaultDownloadDir)) {
        return { dir: this.defaultDownloadDir };
      }
    }

    if (isWritableDirectory(current)) {
      return { dir: current };
    }

    // Chosen folder is unavailable — fall back to Downloads/LocalDrop
    ensureDefaultFolder(this.defaultDownloadDir);
    const prevFolder = current;
    this.settings = { ...this.settings, downloadDir: this.defaultDownloadDir };
    const notice = `Save location "${prevFolder}" is unavailable. Falling back to "${this.defaultDownloadDir}".`;
    this.downloadDirNotice = notice;
    void atomicWriteJson(this.settingsPath, this.settings);
    return { dir: this.defaultDownloadDir, fallbackNotice: notice };
  }

  getDownloadDirNotice(): string | undefined {
    return this.downloadDirNotice;
  }

  clearDownloadDirNotice(): void {
    this.downloadDirNotice = undefined;
  }

  getSettings(): AppSettings {
    return { ...this.settings };
  }

  async updateSettings(next: AppSettings): Promise<AppSettings> {
    const validated = SettingsSchema.parse(next);

    // Ensure the requested save location is usable before saving it
    let finalDir = validated.downloadDir;
    let fallbackNotice: string | undefined;
    try {
      fs.mkdirSync(finalDir, { recursive: true });
      if (!isWritableDirectory(finalDir)) {
        throw new Error('Folder is not writable.');
      }
    } catch {
      ensureDefaultFolder(this.defaultDownloadDir);
      fallbackNotice = `Save location "${finalDir}" is unavailable. Falling back to "${this.defaultDownloadDir}".`;
      finalDir = this.defaultDownloadDir;
    }

    this.settings = { ...validated, downloadDir: finalDir };
    this.downloadDirNotice = fallbackNotice;
    await atomicWriteJson(this.settingsPath, this.settings);
    return this.getSettings();
  }

  getLocalDevice(): LocalDeviceIdentity {
    const net = getLocalIpv4();
    const allIps = getAllLocalIpv4s();
    return {
      id: this.deviceId,
      name: this.settings.deviceName,
      type: this.settings.deviceType,
      os: formatOsLabel(),
      ip: net.ip,
      ips: allIps.length > 0 ? allIps : [net.ip],
      port: this.settings.port,
      subnet: net.subnet,
      online: true,
    };
  }
}
