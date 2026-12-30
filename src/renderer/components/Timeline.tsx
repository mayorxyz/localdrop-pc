import {
  AlertCircle,
  Check,
  Clock,
  Pause,
  RotateCcw,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { formatBytes } from '../../shared/format';
import type { SessionTransferEntry, TransferDirection, TransferStatus } from '../../shared/protocol';
import { useLocalDropStore } from '../store/useLocalDropStore';
import { FileChip } from './FileChip';

interface TimelineProps {
  entries: SessionTransferEntry[];
}

function StatusLabel({
  status,
  direction,
  statusNote,
}: {
  status: TransferStatus;
  direction: TransferDirection;
  statusNote?: string;
}) {
  switch (status) {
    case 'sending':
      return (
        <span className="inline-flex items-center gap-1 text-[12px] font-medium text-ink">
          <span className="h-1.5 w-1.5 rounded-full bg-ink" aria-hidden="true" />
          {direction === 'sending' ? 'Sending' : 'Receiving'}
        </span>
      );
    case 'pending':
      return (
        <span className="inline-flex items-center gap-1 text-[12px] font-normal text-muted-text">
          <Clock className="h-3 w-3" strokeWidth={1.5} aria-hidden="true" />
          Queued
        </span>
      );
    case 'paused':
      return (
        <span className="inline-flex items-center gap-1 text-[12px] font-medium text-muted-text">
          <Pause className="h-3 w-3" strokeWidth={1.5} aria-hidden="true" />
          Paused
        </span>
      );
    case 'incomplete':
      return (
        <span className="inline-flex items-center gap-1 text-[12px] font-medium text-error">
          <AlertCircle className="h-3 w-3" strokeWidth={1.5} aria-hidden="true" />
          Incomplete
        </span>
      );
    case 'failed':
      return (
        <span className="inline-flex items-center gap-1 text-[12px] font-medium text-error">
          <AlertCircle className="h-3 w-3" strokeWidth={1.5} aria-hidden="true" />
          Failed
        </span>
      );
    case 'cancelled':
      return (
        <span className="text-[12px] font-normal text-muted-text">
          Cancelled
        </span>
      );
    default:
      return (
        <span className="inline-flex items-center gap-1 text-[12px] font-normal text-muted-text">
          <Check className="h-3 w-3" strokeWidth={1.5} aria-hidden="true" />
          {statusNote === 'Already exists' ? 'Already exists' : 'Completed'}
        </span>
      );
  }
}

function TimelineItemCard({
  entry,
  onRetry,
  onCancel,
  onRemoveIncomplete,
}: {
  entry: SessionTransferEntry;
  onRetry: (id: string) => void;
  onCancel: (sessionId: string) => void;
  onRemoveIncomplete: (id: string) => void;
}) {
  const isSending = entry.direction === 'sending';
  const isActive = entry.status === 'sending' || entry.status === 'pending' || entry.status === 'paused';
  const isIncomplete = entry.status === 'incomplete';
  const canRetry = isIncomplete || entry.status === 'failed' || entry.status === 'cancelled';
  const canRemovePart = isIncomplete || Boolean(entry.hasIncompletePart && !isActive);
  const pct =
    entry.totalBytes > 0
      ? Math.min(100, Math.round((entry.bytesTransferred / entry.totalBytes) * 100))
      : entry.status === 'completed'
        ? 100
        : 0;

  return (
    <article
      className={`w-full rounded-[24px] p-4 transition-colors duration-150 ${
        entry.status === 'sending' ? 'bg-white' : 'bg-surface'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <span className="text-[12px] text-muted-text">
            {isSending ? 'Sending' : 'Received'} · {entry.peerName}
          </span>
          <h3 className="truncate text-[16px] font-medium leading-snug text-ink">
            {entry.folderName ?? entry.files[0]?.name ?? 'Transfer'}
          </h3>
        </div>
        <div className="shrink-0 text-right">
          <StatusLabel
            status={entry.status}
            direction={entry.direction}
            statusNote={entry.statusNote}
          />
          <div className="text-[12px] text-muted-text tabular-nums">
            {formatBytes(entry.totalBytes)} · {entry.timeText}
          </div>
        </div>
      </div>

      <div className="mt-3">
        <FileChip
          files={entry.files}
          folderName={entry.folderName}
          totalBytes={entry.totalBytes}
        />
      </div>

      {/* Overall progress bar on every row */}
      <div className="mt-3">
        <div className="flex items-center justify-between text-[12px] text-muted-text tabular-nums">
          <span>
            {formatBytes(entry.bytesTransferred)} of {formatBytes(entry.totalBytes)}
          </span>
          <span>{pct}%</span>
        </div>
        <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-surface-dim">
          <div
            className={`h-full rounded-full transition-all duration-150 ${
              entry.status === 'failed' || isIncomplete ? 'bg-error' : 'bg-ink'
            }`}
            style={{ width: `${pct}%` }}
          />
        </div>
        {entry.status === 'completed' &&
          entry.statusNote &&
          entry.statusNote !== 'Already exists' && (
            <div className="mt-1.5 text-[12px] text-muted-text">{entry.statusNote}</div>
          )}
      </div>

      {/* Cancel / Retry actions */}
      {isActive && (
        <div className="mt-3 flex justify-end">
          <button
            type="button"
            onClick={() => onCancel(entry.sessionId)}
            className="inline-flex h-7 items-center gap-1 rounded-full border border-line/50 px-3 text-[12px] text-ink transition-colors duration-150 hover:border-error hover:bg-error hover:text-white"
          >
            <X className="h-3 w-3" strokeWidth={1.5} aria-hidden="true" />
            <span>Cancel</span>
          </button>
        </div>
      )}

      {canRetry && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-[16px] bg-bg px-3 py-2">
          <span
            className={`text-[12px] ${
              entry.status === 'failed' || isIncomplete ? 'text-error' : 'text-muted-text'
            }`}
          >
            {entry.errorMessage ??
              (isIncomplete
                ? 'Incomplete download saved as .part.'
                : entry.status === 'cancelled'
                  ? 'Transfer cancelled.'
                  : 'Transfer interrupted.')}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            {canRemovePart && (
              <button
                type="button"
                onClick={() => onRemoveIncomplete(entry.id)}
                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-line/50 px-3 text-[12px] font-normal text-ink transition-colors duration-150 hover:border-error hover:bg-error hover:text-white"
              >
                <Trash2 className="h-3 w-3" strokeWidth={1.5} aria-hidden="true" />
                <span>Remove</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => onRetry(entry.id)}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-ink px-3 text-[12px] font-normal text-white transition-opacity duration-150 hover:opacity-85"
            >
              <RotateCcw className="h-3 w-3" strokeWidth={1.5} aria-hidden="true" />
              <span>Retry</span>
            </button>
          </div>
        </div>
      )}
    </article>
  );
}

export function Timeline({ entries }: TimelineProps) {
  const isSearching = useLocalDropStore((s) => s.isSearchingDevices);
  const resetFilters = useLocalDropStore((s) => s.resetFilters);
  const activeFilter = useLocalDropStore((s) => s.activeFilter);
  const retryTransferEntry = useLocalDropStore((s) => s.retryTransferEntry);
  const cancelTransferEntry = useLocalDropStore((s) => s.cancelTransferEntry);
  const removeIncompleteEntry = useLocalDropStore((s) => s.removeIncompleteEntry);
  const openFilePicker = useLocalDropStore((s) => s.openFilePicker);
  const isMockMode = useLocalDropStore((s) => s.isMockMode);
  const applyDemoScene = useLocalDropStore((s) => s.applyDemoScene);

  return (
    <section aria-label="Current session transfers" className="relative pt-2">
      {/* Top horizontal hairline rule with centered round #EFFF4F accent node */}
      <div className="relative flex h-6 items-center">
        <div className="h-px w-full bg-line" />
        <span
          aria-hidden="true"
          className="absolute left-5 h-3.5 w-3.5 -translate-x-1/2 rounded-full border border-line bg-accent lg:left-1/2"
        />
      </div>

      {/* Empty state */}
      {entries.length === 0 ? (
        <div className="relative pl-12 pt-8 pb-6 lg:pl-0">
          <div
            aria-hidden="true"
            className="absolute left-5 top-0 bottom-0 w-px -translate-x-1/2 bg-line/40 lg:left-1/2"
          />
          <div className="relative mx-auto max-w-md rounded-[24px] bg-surface p-8 text-center">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-white text-ink">
              {isSearching ? (
                <Search className="h-5 w-5" strokeWidth={1.5} aria-hidden="true" />
              ) : (
                <Upload className="h-5 w-5" strokeWidth={1.5} aria-hidden="true" />
              )}
            </div>
            <h3 className="mt-4 text-[18px] font-medium text-ink">
              {isSearching
                ? 'Searching your local network'
                : activeFilter !== 'all'
                  ? 'No matching transfers'
                  : 'No transfers in this session'}
            </h3>
            <p className="mt-2 text-[14px] leading-relaxed text-muted-text">
              {isSearching
                ? 'Listening on 224.0.0.167:53318 for nearby LocalDrop devices.'
                : activeFilter !== 'all'
                  ? 'Try switching back to All to see active session items.'
                  : 'Transfers appear here while LocalDrop is open and clear automatically when you close the app.'}
            </p>
            <div className="mt-5 flex flex-wrap justify-center gap-2">
              {activeFilter !== 'all' ? (
                <button
                  type="button"
                  onClick={resetFilters}
                  className="h-10 rounded-full bg-ink px-5 text-[14px] font-normal text-white transition-opacity duration-150 hover:opacity-85"
                >
                  Show all
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => void openFilePicker()}
                    className="h-10 rounded-full bg-ink px-5 text-[14px] font-normal text-white transition-opacity duration-150 hover:opacity-85"
                  >
                    Send files
                  </button>
                  {isMockMode && (
                    <button
                      type="button"
                      onClick={() => applyDemoScene('default')}
                      className="h-10 rounded-full border border-line px-5 text-[14px] font-normal text-ink transition-colors duration-150 hover:bg-bg"
                    >
                      Load preview
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className="relative pt-4 pb-6">
          <div
            aria-hidden="true"
            className="absolute bottom-0 left-5 top-0 w-px -translate-x-1/2 bg-line lg:left-1/2"
          />

          {isSearching && (
            <div className="relative z-10 mb-6 flex justify-start pl-12 lg:justify-center lg:pl-0">
              <div className="inline-flex items-center gap-2 rounded-full bg-white px-4 py-1.5 text-[13px] text-ink">
                <Search className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
                <span>Searching nearby devices on 224.0.0.167:53318…</span>
              </div>
            </div>
          )}

          <div className="relative mb-3 hidden grid-cols-[1fr_64px_1fr] items-center text-[12px] text-muted-text lg:grid">
            <div className="pr-2 text-right">Sending</div>
            <div />
            <div className="pl-2 text-left">Received</div>
          </div>

          <ul className="space-y-5">
            {entries.map((entry, idx) => {
              const showDate = idx === 0 || entries[idx - 1].dateLabel !== entry.dateLabel;
              const isSending = entry.direction === 'sending';

              return (
                <li key={entry.id} className="relative">
                  {showDate && (
                    <div className="relative z-10 mb-3 flex items-center pl-12 lg:justify-center lg:pl-0">
                      <span className="rounded-full bg-bg px-3 py-0.5 text-[12px] font-medium text-muted-text">
                        {entry.dateLabel}
                      </span>
                    </div>
                  )}

                  {/* Desktop 2-column branched row */}
                  <div className="hidden grid-cols-[1fr_64px_1fr] items-start lg:grid">
                    <div className="relative flex justify-end">
                      {isSending ? (
                        <div className="relative w-full max-w-[380px]">
                          <TimelineItemCard
                            entry={entry}
                            onRetry={(id) => void retryTransferEntry(id)}
                            onCancel={(sid) => void cancelTransferEntry(sid)}
                            onRemoveIncomplete={(id) => void removeIncompleteEntry(id)}
                          />
                          <span
                            aria-hidden="true"
                            className="pointer-events-none absolute -right-8 top-6 h-5 w-8 rounded-tr-[14px] border-r border-t border-line"
                          />
                        </div>
                      ) : null}
                    </div>

                    <div className="relative flex justify-center pt-[21px]">
                      <span
                        aria-hidden="true"
                        className={`h-2.5 w-2.5 rounded-full border border-line ${
                          entry.status === 'sending'
                            ? 'bg-accent'
                            : entry.status === 'failed'
                              ? 'border-error bg-error'
                              : entry.status === 'incomplete'
                                ? 'border-error bg-bg'
                                : 'bg-bg'
                        }`}
                      />
                    </div>

                    <div className="relative flex justify-start">
                      {!isSending ? (
                        <div className="relative w-full max-w-[380px]">
                          <span
                            aria-hidden="true"
                            className="pointer-events-none absolute -left-8 top-6 h-5 w-8 rounded-tl-[14px] border-l border-t border-line"
                          />
                          <TimelineItemCard
                            entry={entry}
                            onRetry={(id) => void retryTransferEntry(id)}
                            onCancel={(sid) => void cancelTransferEntry(sid)}
                            onRemoveIncomplete={(id) => void removeIncompleteEntry(id)}
                          />
                        </div>
                      ) : null}
                    </div>
                  </div>

                  {/* Narrow single-column row (< lg) */}
                  <div className="relative pl-12 lg:hidden">
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute left-5 top-6 h-4 w-7 rounded-tl-[12px] border-l border-t border-line"
                    />
                    <span
                      aria-hidden="true"
                      className={`absolute left-5 top-[20px] h-2.5 w-2.5 -translate-x-1/2 rounded-full border border-line ${
                        entry.status === 'sending'
                          ? 'bg-accent'
                          : entry.status === 'failed'
                            ? 'border-error bg-error'
                            : entry.status === 'incomplete'
                              ? 'border-error bg-bg'
                              : 'bg-bg'
                      }`}
                    />
                    <TimelineItemCard
                      entry={entry}
                      onRetry={(id) => void retryTransferEntry(id)}
                      onCancel={(sid) => void cancelTransferEntry(sid)}
                      onRemoveIncomplete={(id) => void removeIncompleteEntry(id)}
                    />
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}
