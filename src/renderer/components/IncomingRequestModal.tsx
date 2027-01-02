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
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3 sm:p-5"
      onClick={() => void decline()}
    >
      <div
        className="flex max-h-[85vh] w-full max-w-lg flex-col overflow-hidden rounded-[24px] bg-card p-3.5 sm:p-6 md:p-7"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Fixed header: sender, file count, total size */}
        <div className="flex shrink-0 items-center gap-3 sm:gap-4">
          <DeviceAvatar type={request.senderType} name={request.senderName} size="md" />
          <div className="min-w-0 flex-1">
            <span className="block text-[12px] text-muted-text">
              {isAllText ? 'Incoming text message' : 'Incoming transfer'}
            </span>
            <h2
              id="incoming-req-title"
              className="truncate text-[19px] font-medium leading-tight text-ink sm:text-[22px]"
            >
              {request.senderName}
            </h2>
            <p className="truncate text-[13px] text-muted-text tabular-nums">
              {request.senderIp} ·{' '}
              {isAllText
                ? 'Text message'
                : `${request.files.length} ${request.files.length === 1 ? 'file' : 'files'}`}{' '}
              · {formatBytes(request.totalBytes)} total
            </p>
          </div>
        </div>

        {/* Middle section: only the file list (and duplicates list if present) scrolls */}
        <div
          className={`mt-3 flex min-h-0 flex-1 flex-col gap-2.5 sm:mt-4 sm:gap-3 ${
            duplicates.length > 0 ? 'overflow-y-auto overflow-x-hidden pr-0.5' : ''
          }`}
        >
          <div
            className={`flex flex-col rounded-[20px] bg-surface p-3 sm:p-4 ${
              duplicates.length > 0 ? 'shrink-0' : 'min-h-0 flex-1'
            }`}
          >
            <div className="mb-2 shrink-0 truncate text-[12px] text-muted-text">
              {isAllText
                ? 'Text message'
                : request.folderName
                  ? `Folder · ${request.folderName} · ${request.files.length} ${request.files.length === 1 ? 'file' : 'files'}`
                  : `${request.files.length} ${request.files.length === 1 ? 'file' : 'files'} requested`}
            </div>
            <div
              className={`min-h-0 overflow-y-auto overflow-x-hidden pr-1 ${
                duplicates.length > 0 ? 'max-h-[160px]' : 'flex-1'
              }`}
            >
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
                        className="flex min-w-0 items-center gap-3 rounded-[14px] bg-bg px-3.5 py-2.5"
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
                      <li key={file.id} className="min-w-0 max-w-full">
                        <FileChip files={[file]} totalBytes={file.size} />
                      </li>
                    )
                  )}
                </ul>
              )}
            </div>
            {hasAnyText && (
              <p className="mt-2 shrink-0 text-[12px] text-muted-text">
                Won&apos;t be saved to Downloads · shown as plain text after you accept.
              </p>
            )}
          </div>

          {duplicates.length > 0 && (
            <div className="flex shrink-0 flex-col rounded-[20px] bg-surface p-3 sm:p-4">
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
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

              <ul className="mt-2.5 max-h-[180px] space-y-2 overflow-y-auto overflow-x-hidden pr-1">
                {duplicates.map((dup) => {
                  const selected = decisions[dup.fileId] ?? 'keep-both';
                  return (
                    <li
                      key={dup.fileId}
                      className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-[14px] bg-bg px-3 py-2"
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
                          className="flex shrink-0 flex-wrap items-center gap-1"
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
        </div>

        {/* Fixed footer: trust option + notice + Accept/Decline buttons */}
        <div className="mt-2.5 shrink-0 sm:mt-4">
          <label className="flex cursor-pointer items-start gap-2.5 rounded-[16px] bg-surface px-3 py-1.5 sm:px-3.5 sm:py-2.5">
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
              <span className="block text-[11px] leading-snug text-muted-text sm:text-[12px]">
                Pairs using a secret token. Auto-receive applies when set to Trusted devices only.
              </span>
            </span>
          </label>

          <div className="mt-2 flex items-center gap-2 text-[12px] text-muted-text sm:mt-2.5">
            <ShieldAlert className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
            <span>Accept only if you recognize this sender on your network.</span>
          </div>

          <div className="mt-2.5 flex items-center gap-3 sm:mt-4">
            <button
              type="button"
              onClick={() => void decline()}
              className="flex h-10 flex-1 items-center justify-center gap-2 rounded-full border border-line bg-transparent px-4 text-[14px] text-ink transition-colors duration-150 hover:bg-bg sm:h-11"
            >
              <X className="h-4 w-4 shrink-0" strokeWidth={1.5} aria-hidden="true" />
              <span>Decline</span>
            </button>
            <button
              type="button"
              onClick={handleAccept}
              className="flex h-10 flex-1 items-center justify-center gap-2 rounded-full bg-ink px-4 text-[14px] text-on-ink transition-opacity duration-150 hover:opacity-85 sm:h-11"
            >
              <Check className="h-4 w-4 shrink-0" strokeWidth={1.5} aria-hidden="true" />
              <span>{allIdentical ? 'Done' : 'Accept'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
