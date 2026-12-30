import {
  AlertCircle,
  Check,
  Pause,
  Play,
  RotateCcw,
  X,
} from 'lucide-react';
import {
  Area,
  AreaChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { formatBytes, formatEta, middleTruncate } from '../../shared/format';
import { useLocalDropStore } from '../store/useLocalDropStore';

interface SpeedTooltipProps {
  active?: boolean;
  payload?: Array<{ value: number }>;
  label?: string;
}

function SpeedTooltip({ active, payload, label }: SpeedTooltipProps) {
  if (!active || !payload || payload.length === 0) return null;
  return (
    <div className="rounded-full bg-ink px-3 py-1 text-[12px] font-medium text-white tabular-nums">
      {payload[0].value.toFixed(1)} MB/s · {label?.slice(3)}
    </div>
  );
}

export function TransferCard() {
  const active = useLocalDropStore((s) => s.activeTransfer);
  const pause = useLocalDropStore((s) => s.pauseActiveTransfer);
  const resume = useLocalDropStore((s) => s.resumeActiveTransfer);
  const cancel = useLocalDropStore((s) => s.cancelActiveTransfer);
  const retry = useLocalDropStore((s) => s.retryActiveTransfer);
  const openFilePicker = useLocalDropStore((s) => s.openFilePicker);

  if (!active) {
    return (
      <section
        aria-label="Active transfer"
        className="rounded-[24px] bg-surface p-6"
      >
        <div className="text-[13px] text-muted-text">Active transfer</div>
        <h3 className="mt-1 text-[18px] font-medium text-ink">
          No file moving right now
        </h3>
        <p className="mt-1.5 text-[14px] leading-relaxed text-muted-text">
          Drag files into this window or choose a nearby device to watch live speed here.
        </p>
        <button
          type="button"
          onClick={() => void openFilePicker()}
          className="mt-4 h-9 rounded-full border border-line px-4 text-[13px] text-ink transition-colors duration-150 hover:bg-bg"
        >
          Choose files
        </button>
      </section>
    );
  }

  const percent =
    active.totalBytes > 0
      ? Math.min(100, Math.round((active.bytesTransferred / active.totalBytes) * 100))
      : 0;
  const currentFile = active.files[active.currentFileIndex] ?? active.files[0];
  const isSending = active.status === 'sending';
  const isPaused = active.status === 'paused';
  const isFailed = active.status === 'failed';
  const isCompleted = active.status === 'completed';

  return (
    <section
      aria-label="Active transfer"
      className="rounded-[24px] bg-surface p-6"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[13px] text-muted-text">
            {active.direction === 'sending' ? 'Sending to' : 'Receiving from'}
          </div>
          <h3 className="mt-0.5 truncate text-[20px] font-medium leading-snug text-ink">
            {active.peerName}
          </h3>
          {active.folderName ? (
            <p className="mt-0.5 truncate text-[13px] text-muted-text">
              {middleTruncate(active.folderName, 22)} · {active.files.length}{' '}
              {active.files.length === 1 ? 'file' : 'files'}
            </p>
          ) : (
            currentFile && (
              <p className="mt-0.5 truncate text-[13px] text-muted-text">
                {middleTruncate(currentFile.name, 26)}
                {active.files.length > 1 ? ` +${active.files.length - 1} more` : ''}
              </p>
            )
          )}
        </div>

        {/* Status controls */}
        <div className="flex shrink-0 items-center gap-1.5">
          {isSending && (
            <button
              type="button"
              onClick={pause}
              aria-label="Pause transfer"
              title="Pause"
              className="flex h-9 w-9 items-center justify-center rounded-full bg-white text-ink transition-colors duration-150 hover:bg-ink hover:text-white"
            >
              <Pause className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
            </button>
          )}
          {isPaused && (
            <button
              type="button"
              onClick={resume}
              aria-label="Resume transfer"
              title="Resume"
              className="flex h-9 w-9 items-center justify-center rounded-full bg-ink text-white transition-opacity duration-150 hover:opacity-85"
            >
              <Play className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
            </button>
          )}
          {isFailed && (
            <button
              type="button"
              onClick={retry}
              aria-label="Retry transfer"
              title="Retry"
              className="flex h-9 w-9 items-center justify-center rounded-full bg-ink text-white transition-opacity duration-150 hover:opacity-85"
            >
              <RotateCcw className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
            </button>
          )}
          {!isCompleted && (
            <button
              type="button"
              onClick={cancel}
              aria-label="Cancel transfer"
              title="Cancel"
              className="flex h-9 w-9 items-center justify-center rounded-full border border-line text-ink transition-colors duration-150 hover:border-error hover:bg-error hover:text-white"
            >
              <X className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {/* State readout */}
      <div className="mt-5 flex items-baseline justify-between gap-2 tabular-nums">
        <div className="flex items-baseline gap-1.5">
          <span className="text-[36px] font-light leading-none tracking-[-0.025em] text-ink">
            {isSending ? active.speedMbps.toFixed(1) : percent}
          </span>
          <span className="text-[13px] text-muted-text">
            {isSending ? 'MB/s' : '%'}
          </span>
        </div>

        <div className="text-right text-[13px] text-muted-text">
          {isSending && <span>{formatEta(active.etaSeconds)}</span>}
          {isPaused && (
            <span className="inline-flex items-center gap-1 font-medium text-ink">
              <Pause className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
              Paused
            </span>
          )}
          {isFailed && (
            <span className="inline-flex items-center gap-1 font-medium text-error">
              <AlertCircle className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
              Failed
            </span>
          )}
          {isCompleted && (
            <span className="inline-flex items-center gap-1 font-medium text-ink">
              <Check className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
              Complete
            </span>
          )}
        </div>
      </div>

      {/* Flat progress bar */}
      <div className="mt-3">
        <div className="h-2 w-full overflow-hidden rounded-full bg-surface-dim">
          <div
            className={`h-full rounded-full transition-all duration-150 ${
              isFailed ? 'bg-error' : 'bg-ink'
            }`}
            style={{ width: `${percent}%` }}
          />
        </div>
        <div className="mt-1.5 flex items-center justify-between text-[12px] text-muted-text tabular-nums">
          <span>
            {formatBytes(active.bytesTransferred)} of {formatBytes(active.totalBytes)}
          </span>
          <span>{percent}%</span>
        </div>
      </div>

      {isFailed && active.errorMessage && (
        <p className="mt-3 rounded-[16px] bg-bg px-3 py-2 text-[12px] text-error">
          {active.errorMessage}
        </p>
      )}

      {/* Recharts wavy area chart with solid #EFFF4F accent fill (no gradients) */}
      <div className="mt-5 h-[132px] w-full" aria-label="Live transfer speed chart">
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart
            data={active.speedHistory}
            margin={{ top: 8, right: 4, left: 4, bottom: 0 }}
          >
            <XAxis dataKey="time" hide />
            <YAxis domain={[0, 120]} hide />
            <Tooltip
              content={<SpeedTooltip />}
              cursor={{ stroke: '#3A3A36', strokeWidth: 1, strokeDasharray: '3 3' }}
            />
            <Area
              type="monotone"
              dataKey="mbps"
              stroke="#161616"
              strokeWidth={1.5}
              fill="#EFFF4F"
              fillOpacity={1}
              isAnimationActive={false}
            />
          </AreaChart>
        </ResponsiveContainer>
      </div>
    </section>
  );
}
