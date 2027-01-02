import { useEffect, useState } from 'react';
import { Check, Film, Music, ShieldAlert, X } from 'lucide-react';
import { formatBytes } from '../../shared/format';
import { useLocalDropStore } from '../store/useLocalDropStore';
import { DeviceAvatar } from './DeviceAvatar';
import { StreamPlayerPicker } from './StreamPlayerPicker';

export function IncomingStreamModal() {
  const request = useLocalDropStore((s) => s.incomingStreamRequest);
  const accept = useLocalDropStore((s) => s.acceptIncomingStream);
  const decline = useLocalDropStore((s) => s.declineIncomingStream);
  const streamPlayerState = useLocalDropStore((s) => s.streamPlayerState);
  const [secondsLeft, setSecondsLeft] = useState(30);

  useEffect(() => {
    if (!request) return;
    const update = () => {
      const remaining = Math.max(0, Math.ceil((request.expiresAtMs - Date.now()) / 1000));
      setSecondsLeft(remaining);
    };
    update();
    const timer = window.setInterval(update, 500);
    return () => window.clearInterval(timer);
  }, [request]);

  if (!request) return null;

  const isAudio = request.mime.startsWith('audio/');
  const MediaIcon = isAudio ? Music : Film;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="incoming-stream-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3 sm:p-5"
      onClick={() => void decline()}
    >
      <div
        className="flex max-h-[85vh] w-full max-w-md flex-col overflow-hidden rounded-[24px] bg-card p-4 sm:p-6 md:p-7"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-center gap-3.5 sm:gap-4">
          <DeviceAvatar type={request.senderType} name={request.senderName} size="md" />
          <div className="min-w-0 flex-1">
            <span className="block text-[12px] text-muted-text">Incoming stream</span>
            <h2
              id="incoming-stream-title"
              className="truncate text-[20px] font-medium leading-tight text-ink sm:text-[22px]"
            >
              {request.senderName}
            </h2>
            <p className="truncate text-[13px] text-muted-text tabular-nums">
              {request.senderIp} · Expires in {secondsLeft}s
            </p>
          </div>
        </div>

        <div className="mt-4 min-h-0 flex-1 space-y-3 overflow-y-auto overflow-x-hidden pr-0.5">
          <div className="flex items-center gap-3 rounded-[20px] bg-surface p-3.5 sm:p-4">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-bg text-ink">
              <MediaIcon className="h-5 w-5" strokeWidth={1.5} aria-hidden="true" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="truncate text-[14px] font-medium text-ink">{request.fileName}</div>
              <div className="mt-0.5 truncate text-[12px] text-muted-text tabular-nums">
                {formatBytes(request.size)} · {request.mime}
              </div>
            </div>
          </div>

          <div>
            <label
              htmlFor="incoming-stream-player"
              className="text-[13px] text-muted-text"
            >
              Play with
            </label>
            <div className="mt-1.5">
              <StreamPlayerPicker
                id="incoming-stream-player"
                ariaLabel="Play with"
                value={streamPlayerState.preference}
              />
            </div>
          </div>

          <p className="text-[12px] text-muted-text">
            Accepting opens this stream in the selected media player. System default uses a temporary playlist; no built-in player is used.
          </p>

          <div className="flex items-center gap-2 text-[12px] text-muted-text">
            <ShieldAlert className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
            <span>Accept only if you recognize this sender on your network.</span>
          </div>
        </div>

        <div className="mt-4 flex shrink-0 items-center gap-3">
          <button
            type="button"
            onClick={() => void decline()}
            className="flex h-11 flex-1 items-center justify-center gap-2 rounded-full border border-line bg-transparent px-4 text-[14px] text-ink transition-colors duration-150 hover:bg-bg"
          >
            <X className="h-4 w-4 shrink-0" strokeWidth={1.5} aria-hidden="true" />
            <span>Decline</span>
          </button>
          <button
            type="button"
            onClick={() => void accept(streamPlayerState.preference)}
            className="flex h-11 flex-1 items-center justify-center gap-2 rounded-full bg-ink px-4 text-[14px] text-on-ink transition-opacity duration-150 hover:opacity-85"
          >
            <Check className="h-4 w-4 shrink-0" strokeWidth={1.5} aria-hidden="true" />
            <span>Accept</span>
          </button>
        </div>
      </div>
    </div>
  );
}
