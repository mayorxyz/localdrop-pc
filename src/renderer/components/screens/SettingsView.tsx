import { type FormEvent, useEffect, useRef, useState } from 'react';
import { FolderOpen, Lock, Monitor, Moon, ShieldAlert, Sun } from 'lucide-react';
import {
  DEVICE_NAME_MAX_LENGTH,
  MAX_CONCURRENT_FILES,
  SettingsSchema,
  type DeviceType,
} from '../../../shared/protocol';
import { getBridge } from '../../bridge/runtime';
import { type ThemeMode, useLocalDropStore } from '../../store/useLocalDropStore';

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
  const bridgeUnavailable = useLocalDropStore((s) => s.bridgeUnavailable);
  const firewallStatus = useLocalDropStore((s) => s.firewallStatus);
  const downloadDirNotice = useLocalDropStore((s) => s.downloadDirNotice);
  const theme = useLocalDropStore((s) => s.theme);
  const setTheme = useLocalDropStore((s) => s.setTheme);
  const updateSettings = useLocalDropStore((s) => s.updateSettings);
  const allowFirewall = useLocalDropStore((s) => s.allowFirewall);

  const [draft, setDraft] = useState(settings);
  const [error, setError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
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
              <li>Session tokens are issued only after manual acceptance</li>
              <li>Node streams cap memory even on 2 GB+ files</li>
            </ul>
          </section>
        </aside>
      </div>
    </div>
  );
}
