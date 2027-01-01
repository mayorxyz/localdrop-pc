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
  type DeviceType,
  type LocalDeviceIdentity,
  type TrustedDevice,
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

interface StoredTrustedDevice {
  id: string;
  name: string;
  type: DeviceType;
  tokenHash: string;
  addedAtIso: string;
}

interface StoredPeerTrustToken {
  token: string;
  updatedAtIso: string;
}

interface StoredStreamPlayerPrefs {
  preference: string;
  customPath?: string;
}

function hashTrustToken(token: string): Buffer {
  return crypto.createHash('sha256').update(token, 'utf8').digest();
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
  private readonly trustedDevicesPath: string;
  private readonly peerTrustTokensPath: string;
  private readonly streamPlayerPrefsPath: string;
  private readonly defaultDownloadDir: string;

  public readonly deviceId: string;
  private settings: AppSettings;
  private trustedDevices: StoredTrustedDevice[];
  private peerTrustTokens: Record<string, StoredPeerTrustToken>;
  private streamPlayerPrefs: StoredStreamPlayerPrefs;
  private downloadDirNotice?: string;

  constructor(userDataDir: string, defaultDownloadDir: string) {
    this.settingsPath = path.join(userDataDir, 'settings.json');
    this.identityPath = path.join(userDataDir, 'identity.json');
    this.trustedDevicesPath = path.join(userDataDir, 'trusted-devices.json');
    this.peerTrustTokensPath = path.join(userDataDir, 'peer-trust-tokens.json');
    this.streamPlayerPrefsPath = path.join(userDataDir, 'stream-player.json');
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
        autoReceive: 'off',
      };
      void atomicWriteJson(this.settingsPath, this.settings);
    }

    const storedTrusted = readJsonSafe<unknown>(this.trustedDevicesPath);
    this.trustedDevices = Array.isArray(storedTrusted)
      ? storedTrusted.filter(
          (item): item is StoredTrustedDevice =>
            Boolean(item) &&
            typeof item === 'object' &&
            typeof (item as StoredTrustedDevice).id === 'string' &&
            typeof (item as StoredTrustedDevice).name === 'string' &&
            typeof (item as StoredTrustedDevice).tokenHash === 'string' &&
            /^[0-9a-f]{64}$/i.test((item as StoredTrustedDevice).tokenHash) &&
            typeof (item as StoredTrustedDevice).addedAtIso === 'string'
        )
      : [];

    const storedPeerTokens = readJsonSafe<Record<string, unknown>>(this.peerTrustTokensPath);
    this.peerTrustTokens = {};
    if (storedPeerTokens && typeof storedPeerTokens === 'object') {
      for (const [peerId, entry] of Object.entries(storedPeerTokens)) {
        if (
          entry &&
          typeof entry === 'object' &&
          typeof (entry as StoredPeerTrustToken).token === 'string' &&
          (entry as StoredPeerTrustToken).token.length >= 32
        ) {
          this.peerTrustTokens[peerId] = {
            token: (entry as StoredPeerTrustToken).token,
            updatedAtIso:
              typeof (entry as StoredPeerTrustToken).updatedAtIso === 'string'
                ? (entry as StoredPeerTrustToken).updatedAtIso
                : new Date().toISOString(),
          };
        }
      }
    }

    const storedPlayerPrefs = readJsonSafe<Record<string, unknown>>(this.streamPlayerPrefsPath);
    const rawPreference = storedPlayerPrefs?.preference;
    const rawCustomPath = storedPlayerPrefs?.customPath;
    this.streamPlayerPrefs = {
      preference:
        typeof rawPreference === 'string' &&
        rawPreference.length > 0 &&
        rawPreference.length <= 64 &&
        /^[a-zA-Z0-9_-]+$/.test(rawPreference)
          ? rawPreference
          : 'system',
      customPath:
        typeof rawCustomPath === 'string' && rawCustomPath.length > 0 && rawCustomPath.length <= 1024
          ? rawCustomPath
          : undefined,
    };
  }

  getStreamPlayerPrefs(): StoredStreamPlayerPrefs {
    return {
      preference: this.streamPlayerPrefs.preference,
      ...(this.streamPlayerPrefs.customPath
        ? { customPath: this.streamPlayerPrefs.customPath }
        : {}),
    };
  }

  async setStreamPlayerPrefs(next: {
    preference: string;
    customPath?: string;
  }): Promise<StoredStreamPlayerPrefs> {
    const preference =
      typeof next.preference === 'string' &&
      next.preference.length > 0 &&
      next.preference.length <= 64 &&
      /^[a-zA-Z0-9_-]+$/.test(next.preference)
        ? next.preference
        : 'system';
    const customPath =
      typeof next.customPath === 'string' &&
      next.customPath.length > 0 &&
      next.customPath.length <= 1024
        ? next.customPath
        : undefined;
    this.streamPlayerPrefs = { preference, ...(customPath ? { customPath } : {}) };
    await atomicWriteJson(this.streamPlayerPrefsPath, this.streamPlayerPrefs);
    return this.getStreamPlayerPrefs();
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

  /** Returns trusted devices without secret hashes for safe display in the UI. */
  getTrustedDevices(): TrustedDevice[] {
    return this.trustedDevices.map(({ id, name, type, addedAtIso }) => ({
      id,
      name,
      type,
      addedAtIso,
    }));
  }

  /** Issues a new random pairing token, saves only its SHA-256 hash, and returns the raw token once. */
  async addTrustedDevice(device: {
    id: string;
    name: string;
    type: DeviceType;
  }): Promise<string> {
    const rawToken = crypto.randomBytes(32).toString('base64url');
    const tokenHash = hashTrustToken(rawToken).toString('hex');
    const nextEntry: StoredTrustedDevice = {
      id: device.id,
      name: device.name.slice(0, DEVICE_NAME_MAX_LENGTH),
      type: device.type,
      tokenHash,
      addedAtIso: new Date().toISOString(),
    };
    this.trustedDevices = [
      nextEntry,
      ...this.trustedDevices.filter((item) => item.id !== device.id),
    ];
    await atomicWriteJson(this.trustedDevicesPath, this.trustedDevices, { mode: 0o600 });
    return rawToken;
  }

  /** Verifies a sender strictly by device id + timing-safe match of its secret pairing token hash. */
  verifyTrustedDevice(deviceId: string, rawToken: string | undefined): boolean {
    if (!rawToken || rawToken.length < 32) return false;
    const entry = this.trustedDevices.find((item) => item.id === deviceId);
    if (!entry) return false;
    const expected = Buffer.from(entry.tokenHash, 'hex');
    const provided = hashTrustToken(rawToken);
    if (expected.length !== provided.length) return false;
    return crypto.timingSafeEqual(expected, provided);
  }

  async removeTrustedDevice(deviceId: string): Promise<TrustedDevice[]> {
    this.trustedDevices = this.trustedDevices.filter((item) => item.id !== deviceId);
    await atomicWriteJson(this.trustedDevicesPath, this.trustedDevices, { mode: 0o600 });
    return this.getTrustedDevices();
  }

  getPeerTrustToken(peerId: string): string | undefined {
    return this.peerTrustTokens[peerId]?.token;
  }

  async savePeerTrustToken(peerId: string, token: string): Promise<void> {
    if (!token || token.length < 32) return;
    this.peerTrustTokens[peerId] = {
      token,
      updatedAtIso: new Date().toISOString(),
    };
    await atomicWriteJson(this.peerTrustTokensPath, this.peerTrustTokens, { mode: 0o600 });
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
