import { useState } from 'react';
import { AlertCircle, Film, FolderOpen, Music, Play, Square, X } from 'lucide-react';
import { formatBytes } from '../../../shared/format';
import { useLocalDropStore } from '../../store/useLocalDropStore';
import { DeviceAvatar } from '../DeviceAvatar';
import { StreamPlayerPicker } from '../StreamPlayerPicker';

function formatStreamStatusLabel(status: string, direction: 'sending' | 'receiving', peerName: string): string {
  switch (status) {
    case 'waiting':
      return `Waiting for ${peerName} to accept…`;
    case 'active':
      return direction === 'sending'
        ? `Streaming to ${peerName}`
        : `Opened in default player from ${peerName}`;
    case 'declined':
      return `${peerName} declined the stream`;
    case 'expired':
      return 'Stream request expired after 30s';
    case 'stopped':
      return 'Stream stopped';
    case 'error':
      return 'Could not stream';
    default:
      return status;
  }
}

export function StreamView() {
  const devices = useLocalDropStore((s) => s.devices);
  const selectedMediaFile = useLocalDropStore((s) => s.selectedMediaFile);
  const activeStream = useLocalDropStore((s) => s.activeStream);
  const streamPlayerError = useLocalDropStore((s) => s.streamPlayerError);
  const streamPlayerState = useLocalDropStore((s) => s.streamPlayerState);
  const settings = useLocalDropStore((s) => s.settings);
  const bridgeUnavailable = useLocalDropStore((s) => s.bridgeUnavailable);
  const [showPlayerMenu, setShowPlayerMenu] = useState(false);

  const pickMediaFile = useLocalDropStore((s) => s.pickMediaFile);
  const clearMediaFile = useLocalDropStore((s) => s.clearMediaFile);
  const startStreamToDevice = useLocalDropStore((s) => s.startStreamToDevice);
  const stopActiveStream = useLocalDropStore((s) => s.stopActiveStream);
  const reopenStreamWithPlayer = useLocalDropStore((s) => s.reopenStreamWithPlayer);
  const clearStreamError = useLocalDropStore((s) => s.clearStreamError);
  const setActiveTab = useLocalDropStore((s) => s.setActiveTab);

  const onlineDevices = devices.filter((d) => d.online);
  const isMediaAudio = selectedMediaFile?.mime.startsWith('audio/') ?? false;
  const SelectedIcon = isMediaAudio ? Music : Film;
  const streamRunning = activeStream?.status === 'waiting' || activeStream?.status === 'active';

  return (
    <div className="mx-auto flex w-full max-w-[1360px] flex-col gap-6 px-5 py-6 md:px-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[28px] font-light tracking-[-0.02em] text-ink">Stream media</h1>
          <p className="mt-1 text-[14px] text-muted-text tabular-nums">
            Stream video or audio directly on HTTP {settings.port} · opens in the other device&apos;s own player
          </p>
        </div>

        <button
          type="button"
          onClick={() => void pickMediaFile()}
          disabled={bridgeUnavailable}
          className="flex h-10 items-center gap-2 whitespace-nowrap rounded-full bg-ink px-4 text-[14px] text-on-ink transition-opacity duration-150 hover:opacity-85 disabled:opacity-50"
        >
          <FolderOpen className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
          <span>{selectedMediaFile ? 'Change media file' : 'Choose media file'}</span>
        </button>
      </div>

      {/* Player launch error (suggests VLC when no default player handles .m3u) */}
      {streamPlayerError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[24px] border border-error/40 bg-card px-5 py-4 text-[14px] text-error"
        >
          <div className="flex items-center gap-3">
            <AlertCircle className="h-4 w-4 shrink-0" strokeWidth={1.5} aria-hidden="true" />
            <span>{streamPlayerError}</span>
          </div>
          <button
            type="button"
            onClick={clearStreamError}
            className="h-8 shrink-0 rounded-full border border-line/40 px-3 text-[12px] text-ink hover:bg-surface"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Active or recent stream card with Stop button */}
      {activeStream && (
        <section className="rounded-[24px] bg-card p-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex min-w-0 items-center gap-4">
              <DeviceAvatar type={activeStream.peerType} name={activeStream.peerName} size="md" />
              <div className="min-w-0">
                <div className="text-[12px] text-muted-text">
                  {activeStream.direction === 'sending' ? 'Outgoing stream' : 'Incoming stream'} ·{' '}
                  {formatStreamStatusLabel(activeStream.status, activeStream.direction, activeStream.peerName)}
                </div>
                <h2 className="truncate text-[18px] font-medium text-ink">
                  {activeStream.fileName}
                </h2>
                <p className="text-[13px] text-muted-text tabular-nums">
                  {formatBytes(activeStream.size)} · {activeStream.mime}
                  {activeStream.errorMessage && activeStream.status !== 'error'
                    ? ` · ${activeStream.errorMessage}`
                    : ''}
                </p>
              </div>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {activeStream.direction === 'receiving' && activeStream.status === 'active' && (
                <button
                  type="button"
                  onClick={() => setShowPlayerMenu((open) => !open)}
                  aria-expanded={showPlayerMenu}
                  className="flex h-10 items-center gap-2 rounded-full border border-line px-4 text-[14px] text-ink transition-colors duration-150 hover:bg-surface"
                >
                  <span>Open with another player</span>
                </button>
              )}
              {streamRunning && (
                <button
                  type="button"
                  onClick={() => void stopActiveStream()}
                  className="flex h-10 shrink-0 items-center gap-2 rounded-full bg-ink px-5 text-[14px] text-on-ink transition-opacity duration-150 hover:opacity-85"
                >
                  <Square className="h-3.5 w-3.5 fill-current" strokeWidth={1.5} aria-hidden="true" />
                  <span>Stop</span>
                </button>
              )}
            </div>
          </div>

          {showPlayerMenu &&
            activeStream.direction === 'receiving' &&
            activeStream.status === 'active' && (
              <div className="mt-4 flex flex-wrap items-end gap-3 border-t border-line/15 pt-4">
                <div className="min-w-[220px] max-w-sm flex-1">
                  <label
                    htmlFor="active-stream-player"
                    className="text-[13px] text-muted-text"
                  >
                    Open with another player
                  </label>
                  <div className="mt-1.5">
                    <StreamPlayerPicker
                      id="active-stream-player"
                      ariaLabel="Open with another player"
                      value={streamPlayerState.preference}
                    />
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    void reopenStreamWithPlayer(streamPlayerState.preference);
                    setShowPlayerMenu(false);
                  }}
                  className="h-10 shrink-0 rounded-full bg-ink px-5 text-[14px] text-on-ink transition-opacity duration-150 hover:opacity-85"
                >
                  Open
                </button>
              </div>
            )}
        </section>
      )}

      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,380px)_minmax(0,1fr)]">
        {/* Step 1: Pick a video or audio file */}
        <section className="rounded-[24px] bg-surface p-6">
          <div className="text-[12px] text-muted-text">Step 1</div>
          <h2 className="mt-0.5 text-[18px] font-medium text-ink">Pick a video or audio file</h2>
          <p className="mt-1 text-[13px] text-muted-text">
            Only this selected file is served over your local Wi-Fi or hotspot with a random key and HTTP Range seeking.
          </p>

          {selectedMediaFile ? (
            <div className="mt-5 flex items-center gap-3 rounded-[20px] bg-bg p-4">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-card text-ink">
                <SelectedIcon className="h-5 w-5" strokeWidth={1.5} aria-hidden="true" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[14px] font-medium text-ink">
                  {selectedMediaFile.name}
                </div>
                <div className="text-[12px] text-muted-text tabular-nums">
                  {formatBytes(selectedMediaFile.size)} · {selectedMediaFile.mime}
                </div>
              </div>
              <button
                type="button"
                onClick={clearMediaFile}
                aria-label="Clear selected media file"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted-text transition-colors hover:bg-card hover:text-ink"
              >
                <X className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => void pickMediaFile()}
              disabled={bridgeUnavailable}
              className="mt-5 flex w-full flex-col items-center justify-center gap-2 rounded-[20px] border border-dashed border-line/40 bg-bg px-4 py-8 text-center transition-colors hover:border-line disabled:opacity-50"
            >
              <Film className="h-6 w-6 text-muted-text" strokeWidth={1.5} aria-hidden="true" />
              <span className="text-[14px] font-medium text-ink">Choose video or audio</span>
              <span className="text-[12px] text-muted-text">MP4, MKV, MOV, WebM, MP3, WAV, FLAC…</span>
            </button>
          )}
        </section>

        {/* Step 2: Pick a discovered device */}
        <section className="flex flex-col gap-4">
          <div className="px-1">
            <div className="text-[12px] text-muted-text">Step 2</div>
            <h2 className="mt-0.5 text-[18px] font-medium text-ink">Pick a device to stream to</h2>
          </div>

          {onlineDevices.length === 0 ? (
            <div className="rounded-[24px] bg-surface p-10 text-center">
              <h3 className="text-[16px] font-medium text-ink">No nearby devices found</h3>
              <p className="mt-1.5 text-[14px] text-muted-text">
                Devices discovered over Wi-Fi, hotspot, or QR code appear here automatically.
              </p>
              <button
                type="button"
                onClick={() => setActiveTab('devices')}
                className="mt-4 inline-flex h-9 items-center rounded-full border border-line px-4 text-[13px] text-ink transition-colors hover:bg-card"
              >
                Open Devices
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              {onlineDevices.map((device) => (
                <article
                  key={device.id}
                  className="flex items-center justify-between gap-4 rounded-[24px] bg-surface p-5"
                >
                  <div className="flex min-w-0 items-center gap-3.5">
                    <DeviceAvatar type={device.type} name={device.name} size="md" />
                    <div className="min-w-0">
                      <h3 className="truncate text-[16px] font-medium text-ink">{device.name}</h3>
                      <p className="truncate text-[13px] text-muted-text tabular-nums">
                        {device.os} · {device.ip}:{device.port}
                      </p>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => void startStreamToDevice(device.id)}
                    disabled={!selectedMediaFile || bridgeUnavailable}
                    className="flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-ink px-4 text-[13px] text-on-ink transition-opacity duration-150 hover:opacity-85 disabled:opacity-40"
                  >
                    <Play className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
                    <span>Stream</span>
                  </button>
                </article>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
