import { type ChangeEvent, useRef } from 'react';
import { Send, Upload, X } from 'lucide-react';
import { formatBytes, inferCategory, sanitizeFileName } from '../../shared/format';
import { getBridge } from '../bridge/runtime';
import { useLocalDropStore } from '../store/useLocalDropStore';
import { DeviceAvatar } from './DeviceAvatar';
import { FileChip } from './FileChip';

export function DropOverlay() {
  const isDraggingFiles = useLocalDropStore((s) => s.isDraggingFiles);
  const isMockMode = useLocalDropStore((s) => s.isMockMode);
  const pendingDrop = useLocalDropStore((s) => s.pendingDrop);
  const devices = useLocalDropStore((s) => s.devices);
  const clearPendingDrop = useLocalDropStore((s) => s.clearPendingDrop);
  const stageDroppedFiles = useLocalDropStore((s) => s.stageDroppedFiles);
  const openFilePicker = useLocalDropStore((s) => s.openFilePicker);
  const sendPendingDropToDevice = useLocalDropStore((s) => s.sendPendingDropToDevice);

  const fileInputRef = useRef<HTMLInputElement>(null);

  function handlePickLocalFiles(e: ChangeEvent<HTMLInputElement>) {
    const list = e.target.files;
    if (!list || list.length === 0) return;
    const bridge = getBridge();
    const files = Array.from(list).map((file, idx) => ({
      id: `local-${Date.now()}-${idx}`,
      name: sanitizeFileName(file.name),
      size: file.size,
      mime: file.type || 'application/octet-stream',
      category: inferCategory(file.name, file.type),
      localPath: bridge.getPathForFile(file) ?? undefined,
    }));
    stageDroppedFiles(files);
    e.target.value = '';
  }

  const onlineDevices = devices.filter((d) => d.online);

  return (
    <>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        onChange={handlePickLocalFiles}
        className="hidden"
        aria-hidden="true"
      />

      {/* Full-window drag target with dashed #EFFF4F accent outline */}
      {isDraggingFiles && (
        <div
          aria-live="polite"
          className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-ink/40 p-6"
        >
          <div className="flex h-full w-full flex-col items-center justify-center rounded-[24px] border-[3px] border-dashed border-accent bg-bg/95 text-center">
            <div className="flex h-16 w-16 items-center justify-center rounded-full bg-accent text-ink">
              <Upload className="h-7 w-7" strokeWidth={1.5} aria-hidden="true" />
            </div>
            <h2 className="mt-5 text-[28px] font-light tracking-[-0.02em] text-ink">
              Drop files to send
            </h2>
            <p className="mt-1.5 text-[15px] text-muted-text">
              Release anywhere to choose a nearby device on your Wi-Fi
            </p>
          </div>
        </div>
      )}

      {/* Device picker dialog after dropping or choosing files */}
      {pendingDrop && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="drop-picker-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-ink/45 p-5"
          onClick={clearPendingDrop}
        >
          <div
            className="w-full max-w-lg rounded-[24px] bg-white p-6 md:p-7"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2
                  id="drop-picker-title"
                  className="text-[22px] font-medium tracking-[-0.01em] text-ink"
                >
                  Choose a device
                </h2>
                <p className="mt-1 text-[13px] text-muted-text tabular-nums">
                  {pendingDrop.files.length}{' '}
                  {pendingDrop.files.length === 1 ? 'file' : 'files'} ·{' '}
                  {formatBytes(pendingDrop.totalBytes)} ready to send
                </p>
              </div>
              <button
                type="button"
                onClick={clearPendingDrop}
                aria-label="Close device picker"
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-surface text-ink transition-colors duration-150 hover:bg-bg"
              >
                <X className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
              </button>
            </div>

            <div className="mt-4 flex flex-wrap gap-2 rounded-[20px] bg-surface p-3.5">
              <FileChip
                files={pendingDrop.files}
                folderName={pendingDrop.folderName}
                totalBytes={pendingDrop.totalBytes}
              />
              <button
                type="button"
                onClick={() =>
                  isMockMode ? fileInputRef.current?.click() : void openFilePicker()
                }
                className="ml-auto inline-flex h-8 items-center rounded-full border border-line/40 px-3 text-[12px] text-ink transition-colors duration-150 hover:bg-white"
              >
                Change files
              </button>
            </div>

            <div className="mt-5 space-y-2">
              {onlineDevices.length === 0 ? (
                <p className="rounded-[20px] bg-surface p-4 text-center text-[14px] text-muted-text">
                  No online devices found yet. Try adding one by IP on the Devices tab.
                </p>
              ) : (
                onlineDevices.map((device) => (
                  <button
                    key={device.id}
                    type="button"
                    onClick={() => void sendPendingDropToDevice(device.id)}
                    className="flex w-full items-center gap-3.5 rounded-[20px] bg-surface p-3 text-left transition-colors duration-150 hover:bg-bg"
                  >
                    <DeviceAvatar type={device.type} name={device.name} size="sm" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[15px] font-medium text-ink">
                        {device.name}
                      </div>
                      <div className="text-[12px] text-muted-text tabular-nums">
                        {device.os} · {device.ip}
                      </div>
                    </div>
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-ink text-white">
                      <Send className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
                    </span>
                  </button>
                ))
              )}
            </div>

            <div className="mt-5 flex justify-end">
              <button
                type="button"
                onClick={clearPendingDrop}
                className="h-10 rounded-full border border-line px-5 text-[14px] text-ink transition-colors duration-150 hover:bg-bg"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
