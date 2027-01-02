import { type FormEvent, useEffect, useRef, useState } from 'react';
import { FolderOpen, Lock, Monitor, Moon, ShieldAlert, Sun, Trash2 } from 'lucide-react';
import { formatDateLabel } from '../../../shared/format';
import {
  DEVICE_NAME_MAX_LENGTH,
  MAX_CONCURRENT_FILES,
  SettingsSchema,
  type AutoReceiveMode,
  type DeviceType,
} from '../../../shared/protocol';
import { getBridge } from '../../bridge/runtime';
import { type ThemeMode, useLocalDropStore } from '../../store/useLocalDropStore';
import { DeviceAvatar } from '../DeviceAvatar';
import { StreamPlayerPicker } from '../StreamPlayerPicker';

const AUTO_RECEIVE_OPTIONS: Array<{
  id: AutoReceiveMode;
  label: string;
  description: string;
}> = [
  {
    id: 'off',
    label: 'Off',
    description: 'Always ask Accept or Decline for incoming files and text.',
  },
  {
    id: 'trusted',
    label: 'Trusted devices only',
    description: 'Auto-accept files and text from devices verified with a pairing token.',
  },
  {
    id: 'everyone',
    label: 'Everyone',
    description: 'Auto-accept files and text from any device on this Wi-Fi or hotspot.',
  },
];

const DEVICE_TYPE_LABEL: Record<DeviceType, string> = {
  desktop: 'Windows Desktop',
  laptop: 'Laptop',
  phone: 'Phone',
  tablet: 'Tablet',
};

const THEME_OPTIONS: Array<{ id: ThemeMode; label: string; icon: typeof Sun }> = [
  { id: 'system', label: 'System', icon: Monitor },
  { id: 'light', label: 'Light', icon: Sun },
  { id: 'dark', label: 'Dark', icon: Moon },
];

function ToggleRow({
  id,
  label,
  description,
  checked,
  onChange,
}: {
  id: string;
  label: string;
  description: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-4 py-3.5">
      <div className="min-w-0">
        <label htmlFor={id} className="block text-[14px] font-medium text-ink">
          {label}
        </label>
        <p className="text-[13px] text-muted-text">{description}</p>
      </div>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className={`relative h-7 w-12 shrink-0 rounded-full transition-colors duration-150 ${
          checked ? 'bg-ink' : 'bg-surface-dim'
        }`}
      >
        <span
          className={`absolute top-1 h-5 w-5 rounded-full transition-transform duration-150 ${
            checked ? 'left-6 bg-on-ink' : 'left-1 bg-white'
          }`}
        />
      </button>
    </div>
  );
}

export function SettingsView() {
  const settings = useLocalDropStore((s) => s.settings);
  const trustedDevices = useLocalDropStore((s) => s.trustedDevices);
  const bridgeUnavailable = useLocalDropStore((s) => s.bridgeUnavailable);
  const firewallStatus = useLocalDropStore((s) => s.firewallStatus);
  const downloadDirNotice = useLocalDropStore((s) => s.downloadDirNotice);
  const streamPlayerState = useLocalDropStore((s) => s.streamPlayerState);
  const theme = useLocalDropStore((s) => s.theme);
  const setTheme = useLocalDropStore((s) => s.setTheme);
  const updateSettings = useLocalDropStore((s) => s.updateSettings);
  const removeTrustedDevice = useLocalDropStore((s) => s.removeTrustedDevice);
  const allowFirewall = useLocalDropStore((s) => s.allowFirewall);

  const [draft, setDraft] = useState(settings);
  const [error, setError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  const [showEveryoneWarning, setShowEveryoneWarning] = useState(false);
  const nameSaveTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setDraft(settings);
  }, [settings]);

  useEffect(() => {
    return () => {
      if (nameSaveTimerRef.current !== null) {
        window.clearTimeout(nameSaveTimerRef.current);
      }
    };
  }, []);

  function commitDeviceNameImmediately(rawName: string) {
    const trimmed = rawName.trim();
    if (!trimmed) {
      setNameError('Device name cannot be empty.');
      return;
    }
    if (trimmed.length > DEVICE_NAME_MAX_LENGTH) {
      setNameError(`Device name must be ${DEVICE_NAME_MAX_LENGTH} characters or fewer.`);
      return;
    }
    setNameError(null);
    if (trimmed === settings.deviceName || bridgeUnavailable) return;
    void updateSettings(
      { ...settings, deviceName: trimmed },
      `Device name updated to "${trimmed}"`
    ).catch((err) => {
      setNameError(err instanceof Error ? err.message : 'Unable to update device name.');
    });
  }

  function handleDeviceNameChange(value: string) {
    const capped = value.slice(0, DEVICE_NAME_MAX_LENGTH);
    setDraft((prev) => ({ ...prev, deviceName: capped }));
    if (nameSaveTimerRef.current !== null) {
      window.clearTimeout(nameSaveTimerRef.current);
    }
    if (!capped.trim()) {
      setNameError('Device name cannot be empty.');
      return;
    }
    setNameError(null);
    nameSaveTimerRef.current = window.setTimeout(() => {
      commitDeviceNameImmediately(capped);
    }, 300);
  }

  async function handleBrowseDownloadDir() {
    if (bridgeUnavailable) {
      setError('Open the LocalDrop desktop app (Electron) to choose a save location.');
      return;
    }
    try {
      const picked = await getBridge().pickDirectory(draft.downloadDir || undefined);
      if (!picked) return;
      setDraft((prev) => ({ ...prev, downloadDir: picked }));
      setError(null);
      const saved = await updateSettings(
        { ...settings, deviceName: draft.deviceName.trim() || settings.deviceName, downloadDir: picked },
        'Save location updated. Existing files stay in the previous folder.'
      );
      setDraft((prev) => ({ ...prev, downloadDir: saved.downloadDir }));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to choose save location.');
    }
  }

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    if (nameSaveTimerRef.current !== null) {
      window.clearTimeout(nameSaveTimerRef.current);
      nameSaveTimerRef.current = null;
    }
    const parsed = SettingsSchema.safeParse({
      ...draft,
      port: Number(draft.port),
      maxConcurrentFiles: Number(draft.maxConcurrentFiles),
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Please review the settings fields.');
      return;
    }
    setError(null);
    setNameError(null);
    try {
      await updateSettings(parsed.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save settings.');
    }
  }

  async function applyAutoReceiveMode(mode: AutoReceiveMode) {
    setDraft((prev) => ({ ...prev, autoReceive: mode }));
    if (bridgeUnavailable) return;
    try {
      const saved = await updateSettings(
        { ...settings, autoReceive: mode },
        mode === 'off'
          ? 'Auto-receive turned off'
          : mode === 'trusted'
            ? 'Auto-receive set to trusted devices only'
            : 'Auto-receive enabled for everyone'
      );
      setDraft((prev) => ({ ...prev, autoReceive: saved.autoReceive }));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update auto-receive.');
    }
  }

  function handleSelectAutoReceive(mode: AutoReceiveMode) {
    if (mode === draft.autoReceive) return;
    if (mode === 'everyone') {
      setShowEveryoneWarning(true);
      return;
    }
    void applyAutoReceiveMode(mode);
  }

  return (
    <div className="mx-auto flex w-full max-w-[1360px] flex-col gap-6 px-5 py-6 md:px-8">
      <div>
        <h1 className="text-[28px] font-light tracking-[-0.02em] text-ink">
          Settings
        </h1>
        <p className="mt-1 text-[14px] text-muted-text">
          Saved locally in this PC's LocalDrop app data folder.
        </p>
      </div>

      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
        <form
          onSubmit={handleSave}
          className="flex flex-col gap-5 rounded-[24px] bg-surface p-6 md:p-7"
          noValidate
        >
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="device-name" className="text-[13px] text-muted-text">
                  Device name
                </label>
                <span className="text-[12px] text-muted-text tabular-nums">
                  {draft.deviceName.length}/{DEVICE_NAME_MAX_LENGTH}
                </span>
              </div>
              <input
                id="device-name"
                type="text"
                maxLength={DEVICE_NAME_MAX_LENGTH}
                value={draft.deviceName}
                onChange={(e) => handleDeviceNameChange(e.target.value)}
                onBlur={() => {
                  if (nameSaveTimerRef.current !== null) {
                    window.clearTimeout(nameSaveTimerRef.current);
                    nameSaveTimerRef.current = null;
                  }
                  commitDeviceNameImmediately(draft.deviceName);
                }}
                aria-invalid={Boolean(nameError)}
                className="mt-1.5 h-10 w-full rounded-full border border-line/35 bg-card px-4 text-[14px] text-ink"
              />
              {nameError ? (
                <p role="alert" className="mt-1.5 text-[12px] text-error">
                  {nameError}
                </p>
              ) : (
                <p className="mt-1.5 text-[12px] text-muted-text">
                  Applies immediately and appears to other devices during discovery and transfers.
                </p>
              )}
            </div>

            <div>
              <label htmlFor="device-type" className="text-[13px] text-muted-text">
                Device type
              </label>
              <select
                id="device-type"
                value={draft.deviceType}
                onChange={(e) =>
                  setDraft({ ...draft, deviceType: e.target.value as DeviceType })
                }
                className="mt-1.5 h-10 w-full rounded-full border border-line/35 bg-card px-4 text-[14px] text-ink"
              >
                <option value="desktop">Windows Desktop</option>
                <option value="laptop">Laptop</option>
                <option value="phone">Phone</option>
                <option value="tablet">Tablet</option>
              </select>
            </div>
          </div>

          <div>
            <label htmlFor="download-dir" className="text-[13px] text-muted-text">
              Save location
            </label>
            <div className="mt-1.5 flex items-center gap-2">
              <div className="relative flex-1">
                <FolderOpen
                  className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-text"
                  strokeWidth={1.5}
                  aria-hidden="true"
                />
                <input
                  id="download-dir"
                  type="text"
                  value={draft.downloadDir}
                  onChange={(e) => setDraft({ ...draft, downloadDir: e.target.value })}
                  className="h-10 w-full rounded-full border border-line/35 bg-card pl-10 pr-4 text-[14px] text-ink"
                />
              </div>
              <button
                type="button"
                onClick={() => void handleBrowseDownloadDir()}
                className="h-10 shrink-0 whitespace-nowrap rounded-full border border-line px-4 text-[13px] text-ink transition-colors duration-150 hover:bg-bg"
              >
                Choose folder…
              </button>
            </div>
            {downloadDirNotice && (
              <p role="alert" className="mt-1.5 text-[12px] text-error">
                {downloadDirNotice}
              </p>
            )}
            <p className="mt-1.5 text-[12px] text-muted-text">
              Defaults to Downloads/LocalDrop. Changing it never moves old files, and writes append (1), (2) rather than overwriting.
            </p>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="server-port" className="text-[13px] text-muted-text">
                HTTP transfer port (UDP discovery: 45454)
              </label>
              <input
                id="server-port"
                type="number"
                value={draft.port}
                onChange={(e) => setDraft({ ...draft, port: Number(e.target.value) })}
                min={1024}
                max={65535}
                className="mt-1.5 h-10 w-full rounded-full border border-line/35 bg-card px-4 text-[14px] text-ink tabular-nums"
              />
            </div>

            <div>
              <label htmlFor="max-files" className="text-[13px] text-muted-text">
                Simultaneous file streams (1–{MAX_CONCURRENT_FILES})
              </label>
              <input
                id="max-files"
                type="number"
                value={draft.maxConcurrentFiles}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    maxConcurrentFiles: Number(e.target.value),
                  })
                }
                min={1}
                max={MAX_CONCURRENT_FILES}
                className="mt-1.5 h-10 w-full rounded-full border border-line/35 bg-card px-4 text-[14px] text-ink tabular-nums"
              />
            </div>
          </div>

          <div className="divide-y divide-line/15 border-t border-line/15 pt-2">
            <ToggleRow
              id="toggle-folders"
              label="Preserve folder structure"
              description="Recreate nested subfolders safely after stripping traversal paths."
              checked={draft.preserveFolders}
              onChange={(next) => setDraft({ ...draft, preserveFolders: next })}
            />
            <ToggleRow
              id="toggle-sha"
              label="Verify SHA-256 after transfer"
              description="Stream-hash each received file to confirm bit-exact delivery."
              checked={draft.verifySha256}
              onChange={(next) => setDraft({ ...draft, verifySha256: next })}
            />
          </div>

          <div className="border-t border-line/15 pt-5">
            <label htmlFor="default-stream-player" className="text-[13px] text-muted-text">
              Default stream player
            </label>
            <div className="mt-1.5 max-w-sm">
              <StreamPlayerPicker
                id="default-stream-player"
                ariaLabel="Default stream player"
                value={streamPlayerState.preference}
                disabled={bridgeUnavailable}
              />
            </div>
            <p className="mt-1.5 text-[12px] text-muted-text">
              Used when you accept an incoming stream. The last player you choose is remembered here.
              System default opens a temporary playlist in Windows&apos; default media player; detected
              players and Choose program… launch that player with the stream URL.
            </p>
          </div>

          <div className="border-t border-line/15 pt-5">
            <h2 className="text-[15px] font-medium text-ink">Auto-receive</h2>
            <p className="mt-1 text-[13px] text-muted-text">
              Automatically accept incoming files and text without prompting. Free space is still checked, names are sanitized, existing files are never overwritten, files are never auto-opened, and streaming always asks.
            </p>
            <div
              role="radiogroup"
              aria-label="Auto-receive"
              className="mt-3 grid grid-cols-1 gap-2"
            >
              {AUTO_RECEIVE_OPTIONS.map((option) => {
                const selected = draft.autoReceive === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => handleSelectAutoReceive(option.id)}
                    className={`flex w-full flex-col items-start rounded-[18px] border px-4 py-3 text-left transition-colors duration-150 ${
                      selected
                        ? 'border-ink bg-card'
                        : 'border-line/30 bg-transparent hover:bg-card/60'
                    }`}
                  >
                    <span className="flex w-full items-center justify-between gap-2">
                      <span className="text-[14px] font-medium text-ink">
                        {option.label}
                      </span>
                      <span
                        aria-hidden="true"
                        className={`h-4 w-4 shrink-0 rounded-full border ${
                          selected
                            ? 'border-[5px] border-ink bg-card'
                            : 'border-line/60 bg-transparent'
                        }`}
                      />
                    </span>
                    <span className="mt-0.5 text-[12px] text-muted-text">
                      {option.description}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="border-t border-line/15 pt-5">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-[15px] font-medium text-ink">Trusted devices</h2>
              <span className="text-[12px] text-muted-text tabular-nums">
                {trustedDevices.length}
              </span>
            </div>
            <p className="mt-1 text-[13px] text-muted-text">
              Devices marked &ldquo;Always accept&rdquo; are verified with a secret pairing token, not just their name or ID.
            </p>
            {trustedDevices.length === 0 ? (
              <p className="mt-3 rounded-[16px] bg-card px-4 py-3 text-[13px] text-muted-text">
                No trusted devices yet. Check &ldquo;Always accept from this device&rdquo; when accepting a transfer.
              </p>
            ) : (
              <ul className="mt-3 space-y-2">
                {trustedDevices.map((device) => (
                  <li
                    key={device.id}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-[16px] bg-card px-3.5 py-2.5"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <DeviceAvatar type={device.type} name={device.name} size="sm" />
                      <div className="min-w-0">
                        <div className="truncate text-[14px] font-medium text-ink">
                          {device.name}
                        </div>
                        <div className="truncate text-[12px] text-muted-text">
                          {DEVICE_TYPE_LABEL[device.type]} · Added {formatDateLabel(new Date(device.addedAtIso))}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void removeTrustedDevice(device.id)}
                      className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-line/50 px-3 text-[12px] text-ink transition-colors duration-150 hover:bg-bg"
                    >
                      <Trash2 className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
                      <span>Remove</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {error && (
            <p role="alert" className="text-[13px] text-error">
              {error}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => {
                setDraft(settings);
                setError(null);
              }}
              className="h-10 rounded-full border border-line px-5 text-[14px] text-ink transition-colors duration-150 hover:bg-bg"
            >
              Reset
            </button>
            <button
              type="submit"
              className="h-10 rounded-full bg-ink px-6 text-[14px] text-on-ink transition-opacity duration-150 hover:opacity-85"
            >
              Save settings
            </button>
          </div>
        </form>

        <aside className="flex flex-col gap-5">
          <section className="rounded-[24px] bg-surface p-6">
            <h2 className="text-[16px] font-medium text-ink">Appearance</h2>
            <p className="mt-1 text-[13px] text-muted-text">
              Choose how LocalDrop looks on this device.
            </p>
            <div
              role="radiogroup"
              aria-label="Appearance"
              className="mt-4 grid grid-cols-3 gap-2"
            >
              {THEME_OPTIONS.map(({ id, label, icon: Icon }) => {
                const selected = theme === id;
                return (
                  <button
                    key={id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => setTheme(id)}
                    className={`flex h-9 items-center justify-center gap-1.5 rounded-full text-[13px] transition-colors duration-150 ${
                      selected
                        ? 'bg-ink font-medium text-on-ink'
                        : 'border border-line/35 bg-card text-ink hover:bg-bg'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>
          </section>

          <section className="rounded-[24px] bg-surface p-6">
            <div className="flex items-center gap-2 text-ink">
              <ShieldAlert className="h-4 w-4 shrink-0" strokeWidth={1.5} aria-hidden="true" />
              <h2 className="text-[16px] font-medium">Trusted networks only</h2>
            </div>
            <p className="mt-2 text-[13px] leading-relaxed text-muted-text">
              Transfers run over plain HTTP directly on your local subnet without cloud relays. Only use LocalDrop on home, office, or hotspot Wi-Fi you trust.
            </p>
          </section>

          {firewallStatus.supported && (
            <section className="rounded-[24px] bg-surface p-6">
              <h2 className="text-[16px] font-medium text-ink">Windows Firewall</h2>
              <p className="mt-2 text-[13px] leading-relaxed text-muted-text">
                {firewallStatus.message}
              </p>
              {!firewallStatus.allowed && (
                <button
                  type="button"
                  onClick={() => void allowFirewall()}
                  className="mt-4 h-9 w-full rounded-full bg-ink px-4 text-[13px] text-on-ink transition-opacity duration-150 hover:opacity-85"
                >
                  Allow Private & Public networks
                </button>
              )}
            </section>
          )}

          <section className="rounded-[24px] bg-surface p-6">
            <div className="flex items-center gap-2 text-ink">
              <Lock className="h-4 w-4 shrink-0" strokeWidth={1.5} aria-hidden="true" />
              <h2 className="text-[16px] font-medium">Protocol safeguards</h2>
            </div>
            <ul className="mt-3 space-y-2 text-[13px] text-muted-text">
              <li>Shared Zod schemas validate every network and IPC message</li>
              <li>File names are sanitized and blocked from path traversal</li>
              <li>Trusted devices verify a secret pairing token, never name or ID alone</li>
              <li>Node streams cap memory even on 2 GB+ files</li>
            </ul>
          </section>
        </aside>
      </div>

      {showEveryoneWarning && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="auto-receive-everyone-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3 sm:p-4"
          onClick={() => setShowEveryoneWarning(false)}
        >
          <div
            className="flex max-h-[85vh] w-full max-w-md flex-col overflow-hidden rounded-[24px] bg-card p-4 sm:p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex shrink-0 items-center gap-2.5 text-ink">
              <ShieldAlert className="h-5 w-5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
              <h2 id="auto-receive-everyone-title" className="text-[18px] font-medium">
                Auto-receive from everyone?
              </h2>
            </div>
            <div className="mt-3 min-h-0 flex-1 space-y-2 overflow-y-auto overflow-x-hidden pr-0.5">
              <p className="text-[13px] leading-relaxed text-muted-text">
                Any device on your current Wi-Fi or hotspot will be able to send files and text messages to this PC without asking first. Only use this on networks you fully trust.
              </p>
              <p className="text-[12px] leading-relaxed text-muted-text">
                Free storage is still checked, names are sanitized, existing files are never overwritten, files and APKs are never opened automatically, and streaming still asks Accept or Decline.
              </p>
            </div>
            <div className="mt-4 flex shrink-0 flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowEveryoneWarning(false)}
                className="h-10 rounded-full border border-line px-5 text-[13px] text-ink transition-colors duration-150 hover:bg-bg"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowEveryoneWarning(false);
                  void applyAutoReceiveMode('everyone');
                }}
                className="h-10 rounded-full bg-ink px-5 text-[13px] text-on-ink transition-opacity duration-150 hover:opacity-85"
              >
                Enable for everyone
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
