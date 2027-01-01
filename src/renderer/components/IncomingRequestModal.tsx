import { useEffect, useMemo, useState } from 'react';
import { Check, MessageSquare, ShieldAlert, X } from 'lucide-react';
import { formatBytes } from '../../shared/format';
import type { DuplicatePolicy } from '../../shared/protocol';
import { useLocalDropStore } from '../store/useLocalDropStore';
import { DeviceAvatar } from './DeviceAvatar';
import { FileChip } from './FileChip';

const POLICY_OPTIONS: Array<{ value: DuplicatePolicy; label: string }> = [
  { value: 'keep-both', label: 'Keep both' },
  { value: 'skip', label: 'Skip' },
  { value: 'replace', label: 'Replace' },
];

export function IncomingRequestModal() {
  const request = useLocalDropStore((s) => s.incomingRequest);
  const accept = useLocalDropStore((s) => s.acceptIncomingRequest);
  const decline = useLocalDropStore((s) => s.declineIncomingRequest);

  const [decisions, setDecisions] = useState<Record<string, DuplicatePolicy>>({});
  const [applyToAll, setApplyToAll] = useState(false);
  const [alwaysAccept, setAlwaysAccept] = useState(false);

  const duplicates = useMemo(() => request?.duplicates ?? [], [request]);
  const nonIdenticalDuplicates = useMemo(
    () => duplicates.filter((d) => !d.identical),
    [duplicates]
  );

  useEffect(() => {
    if (!request) {
      setDecisions({});
      setApplyToAll(false);
      setAlwaysAccept(false);
      return;
    }
    const defaults: Record<string, DuplicatePolicy> = {};
    for (const dup of request.duplicates ?? []) {
      if (!dup.identical) {
        defaults[dup.fileId] = 'keep-both';
      }
    }
    setDecisions(defaults);
    setApplyToAll(false);
    setAlwaysAccept(false);
  }, [request]);

  if (!request) return null;

  const allIdentical =
    duplicates.length > 0 &&
    duplicates.length === request.files.length &&
    nonIdenticalDuplicates.length === 0;
  const isAllText = request.files.length > 0 && request.files.every((f) => f.kind === 'text');
  const hasAnyText = request.files.some((f) => f.kind === 'text');

  const handleSelectPolicy = (fileId: string, policy: DuplicatePolicy) => {
    setDecisions((prev) => {
      if (applyToAll) {
        const next = { ...prev };
        for (const dup of nonIdenticalDuplicates) {
          next[dup.fileId] = policy;
        }
        return next;
      }
      return { ...prev, [fileId]: policy };
    });
  };

  const handleAccept = () => {
    void accept(
      nonIdenticalDuplicates.length > 0 ? decisions : undefined,
      alwaysAccept || undefined
    );
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="incoming-req-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-5"
      onClick={() => void decline()}
    >
      <div
        className="w-full max-w-lg rounded-[24px] bg-card p-6 md:p-7"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-4">
          <DeviceAvatar type={request.senderType} name={request.senderName} size="md" />
          <div className="min-w-0">
            <span className="text-[12px] text-muted-text">
              {isAllText ? 'Incoming text message' : 'Incoming transfer'}
            </span>
            <h2
              id="incoming-req-title"
              className="truncate text-[22px] font-medium leading-tight text-ink"
            >
              {request.senderName}
            </h2>
            <p className="text-[13px] text-muted-text tabular-nums">
              {request.senderIp} · {formatBytes(request.totalBytes)} total
            </p>
          </div>
        </div>

        <div className="mt-5 rounded-[20px] bg-surface p-4">
          <div className="mb-2.5 text-[12px] text-muted-text">
            {isAllText
              ? 'Text message'
              : request.folderName
                ? `Folder · ${request.files.length} ${request.files.length === 1 ? 'file' : 'files'} requested`
                : `${request.files.length} ${request.files.length === 1 ? 'file' : 'files'} requested`}
          </div>
          {request.folderName && !isAllText ? (
            <FileChip
              files={request.files}
              folderName={request.folderName}
              totalBytes={request.totalBytes}
            />
          ) : (
            <ul className="space-y-2">
              {request.files.map((file) =>
                file.kind === 'text' ? (
                  <li
                    key={file.id}
                    className="flex items-center gap-3 rounded-[14px] bg-bg px-3.5 py-3"
                  >
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-surface text-ink">
                      <MessageSquare className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[14px] font-medium text-ink">
                        {file.name}
                      </div>
                      <div className="text-[12px] text-muted-text tabular-nums">
                        {formatBytes(file.size)} · Plain text
                      </div>
                    </div>
                  </li>
                ) : (
                  <li key={file.id}>
                    <FileChip files={[file]} totalBytes={file.size} />
                  </li>
                )
              )}
            </ul>
          )}
          {hasAnyText && (
            <p className="mt-3 text-[12px] text-muted-text">
              Won&apos;t be saved to Downloads · shown as plain text after you accept.
            </p>
          )}
        </div>

        {duplicates.length > 0 && (
          <div className="mt-4 rounded-[20px] bg-surface p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-[13px] font-medium text-ink">
                  {duplicates.length}{' '}
                  {duplicates.length === 1 ? 'file already exists' : 'files already exist'}
                </div>
                {request.folderName && (
                  <p className="text-[12px] text-muted-text">
                    Merges into this folder. Other existing files stay untouched.
                  </p>
                )}
              </div>
              {nonIdenticalDuplicates.length >= 2 && (
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-[12px] text-ink">
                  <input
                    type="checkbox"
                    checked={applyToAll}
                    onChange={(e) => setApplyToAll(e.target.checked)}
                    className="h-3.5 w-3.5 rounded accent-ink"
                  />
                  <span>Apply to all</span>
                </label>
              )}
            </div>

            <ul className="mt-3 max-h-44 space-y-2.5 overflow-y-auto pr-0.5">
              {duplicates.map((dup) => {
                const selected = decisions[dup.fileId] ?? 'keep-both';
                return (
                  <li
                    key={dup.fileId}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-[14px] bg-bg px-3 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] font-medium text-ink">
                        {dup.existingPath}
                      </div>
                      {dup.identical && (
                        <div className="text-[12px] text-muted-text">
                          Same size and checksum · will skip
                        </div>
                      )}
                    </div>

                    {dup.identical ? (
                      <span className="shrink-0 rounded-full border border-line/40 px-2.5 py-0.5 text-[12px] text-muted-text">
                        Already exists
                      </span>
                    ) : (
                      <div
                        role="radiogroup"
                        aria-label={`Action for ${dup.existingName}`}
                        className="flex shrink-0 items-center gap-1"
                      >
                        {POLICY_OPTIONS.map((opt) => {
                          const isSelected = selected === opt.value;
                          return (
                            <button
                              key={opt.value}
                              type="button"
                              role="radio"
                              aria-checked={isSelected}
                              onClick={() => handleSelectPolicy(dup.fileId, opt.value)}
                              className={`h-7 rounded-full px-2.5 text-[12px] transition-colors duration-150 ${
                                isSelected
                                  ? 'bg-ink text-on-ink'
                                  : 'border border-line/40 bg-transparent text-ink hover:bg-surface'
                              }`}
                            >
                              {opt.label}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        <label className="mt-4 flex cursor-pointer items-start gap-2.5 rounded-[16px] bg-surface px-3.5 py-2.5">
          <input
            type="checkbox"
            checked={alwaysAccept}
            onChange={(e) => setAlwaysAccept(e.target.checked)}
            className="mt-0.5 h-4 w-4 shrink-0 rounded accent-ink"
          />
          <span className="min-w-0">
            <span className="block text-[13px] font-medium text-ink">
              Always accept from this device
            </span>
            <span className="block text-[12px] text-muted-text">
              Pairs using a secret token. Auto-receive applies when set to Trusted devices only.
            </span>
          </span>
        </label>

        <div className="mt-3 flex items-center gap-2 text-[12px] text-muted-text">
          <ShieldAlert className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
          <span>Accept only if you recognize this sender on your network.</span>
        </div>

        <div className="mt-6 flex items-center gap-3">
          <button
            type="button"
            onClick={() => void decline()}
            className="flex h-11 flex-1 items-center justify-center gap-2 rounded-full border border-line bg-transparent px-4 text-[14px] text-ink transition-colors duration-150 hover:bg-bg"
          >
            <X className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
            <span>Decline</span>
          </button>
          <button
            type="button"
            onClick={handleAccept}
            className="flex h-11 flex-1 items-center justify-center gap-2 rounded-full bg-ink px-4 text-[14px] text-on-ink transition-opacity duration-150 hover:opacity-85"
          >
            <Check className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
            <span>{allIdentical ? 'Done' : 'Accept'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
