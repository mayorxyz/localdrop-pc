import { type FormEvent, useEffect, useState } from 'react';
import { FolderOpen, Lock, ShieldAlert } from 'lucide-react';
import {
  MAX_CONCURRENT_FILES,
  SettingsSchema,
  type DeviceType,
} from '../../../shared/protocol';
import { useLocalDropStore } from '../../store/useLocalDropStore';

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
          className={`absolute top-1 h-5 w-5 rounded-full bg-white transition-transform duration-150 ${
            checked ? 'left-6' : 'left-1'
          }`}
        />
      </button>
    </div>
  );
}

export function SettingsView() {
  const settings = useLocalDropStore((s) => s.settings);
  const updateSettings = useLocalDropStore((s) => s.updateSettings);

  const [draft, setDraft] = useState(settings);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(settings);
  }, [settings]);

  async function handleSave(e: FormEvent) {
    e.preventDefault();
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
          Stored locally in browser storage for Stage 1 (atomic Electron userData JSON arrives in Stage 4).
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
              <label htmlFor="device-name" className="text-[13px] text-muted-text">
                Device name
              </label>
              <input
                id="device-name"
                type="text"
                value={draft.deviceName}
                onChange={(e) => setDraft({ ...draft, deviceName: e.target.value })}
                className="mt-1.5 h-10 w-full rounded-full border border-line/35 bg-white px-4 text-[14px] text-ink"
              />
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
                className="mt-1.5 h-10 w-full rounded-full border border-line/35 bg-white px-4 text-[14px] text-ink"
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
              Download folder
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
                  className="h-10 w-full rounded-full border border-line/35 bg-white pl-10 pr-4 text-[14px] text-ink"
                />
              </div>
            </div>
            <p className="mt-1.5 text-[12px] text-muted-text">
              Writes stay inside this folder and append (1), (2) rather than overwriting.
            </p>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="server-port" className="text-[13px] text-muted-text">
                HTTP & discovery port
              </label>
              <input
                id="server-port"
                type="number"
                value={draft.port}
                onChange={(e) => setDraft({ ...draft, port: Number(e.target.value) })}
                min={1024}
                max={65535}
                className="mt-1.5 h-10 w-full rounded-full border border-line/35 bg-white px-4 text-[14px] text-ink tabular-nums"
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
                className="mt-1.5 h-10 w-full rounded-full border border-line/35 bg-white px-4 text-[14px] text-ink tabular-nums"
              />
            </div>
          </div>

          <div className="divide-y divide-line/15 border-t border-line/15 pt-2">
            <ToggleRow
              id="toggle-auto-accept"
              label="Auto-accept from known devices"
              description="Off by default. Incoming transfers require explicit Accept until Stage 6 PIN pairing."
              checked={draft.autoAcceptFromKnown}
              onChange={(next) => setDraft({ ...draft, autoAcceptFromKnown: next })}
            />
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
            <ToggleRow
              id="toggle-tray"
              label="Keep running in system tray"
              description="Continue listening for nearby devices when the window closes."
              checked={draft.minimizeToTray}
              onChange={(next) => setDraft({ ...draft, minimizeToTray: next })}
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
              className="h-10 rounded-full bg-ink px-6 text-[14px] text-white transition-opacity duration-150 hover:opacity-85"
            >
              Save settings
            </button>
          </div>
        </form>

        <aside className="flex flex-col gap-5">
          <section className="rounded-[24px] bg-surface p-6">
            <div className="flex items-center gap-2 text-ink">
              <ShieldAlert className="h-4 w-4 shrink-0" strokeWidth={1.5} aria-hidden="true" />
              <h2 className="text-[16px] font-medium">Trusted networks only</h2>
            </div>
            <p className="mt-2 text-[13px] leading-relaxed text-muted-text">
              Until Stage 6 adds self-signed HTTPS certificates and PIN pairing, transfers run over plain HTTP on your local subnet. Only use LocalDrop on home, office, or hotspot Wi-Fi you trust.
            </p>
          </section>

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
