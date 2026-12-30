import { Check, ShieldAlert, X } from 'lucide-react';
import { formatBytes } from '../../shared/format';
import { useLocalDropStore } from '../store/useLocalDropStore';
import { DeviceAvatar } from './DeviceAvatar';
import { FileChip } from './FileChip';

export function IncomingRequestModal() {
  const request = useLocalDropStore((s) => s.incomingRequest);
  const accept = useLocalDropStore((s) => s.acceptIncomingRequest);
  const decline = useLocalDropStore((s) => s.declineIncomingRequest);

  if (!request) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="incoming-req-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink/45 p-5"
      onClick={decline}
    >
      <div
        className="w-full max-w-md rounded-[24px] bg-white p-6 md:p-7"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-4">
          <DeviceAvatar type={request.senderType} name={request.senderName} size="md" />
          <div className="min-w-0">
            <span className="text-[12px] text-muted-text">Incoming transfer</span>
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
            {request.folderName
              ? `Folder · ${request.files.length} ${request.files.length === 1 ? 'file' : 'files'} requested`
              : `${request.files.length} ${request.files.length === 1 ? 'file' : 'files'} requested`}
          </div>
          {request.folderName ? (
            <FileChip
              files={request.files}
              folderName={request.folderName}
              totalBytes={request.totalBytes}
            />
          ) : (
            <ul className="space-y-2">
              {request.files.map((file) => (
                <li key={file.id}>
                  <FileChip files={[file]} totalBytes={file.size} />
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="mt-4 flex items-center gap-2 text-[12px] text-muted-text">
          <ShieldAlert className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
          <span>Accept only if you recognize this sender on your network.</span>
        </div>

        <div className="mt-6 flex items-center gap-3">
          <button
            type="button"
            onClick={decline}
            className="flex h-11 flex-1 items-center justify-center gap-2 rounded-full border border-line bg-transparent px-4 text-[14px] text-ink transition-colors duration-150 hover:bg-bg"
          >
            <X className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
            <span>Decline</span>
          </button>
          <button
            type="button"
            onClick={accept}
            className="flex h-11 flex-1 items-center justify-center gap-2 rounded-full bg-ink px-4 text-[14px] text-white transition-opacity duration-150 hover:opacity-85"
          >
            <Check className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
            <span>Accept</span>
          </button>
        </div>
      </div>
    </div>
  );
}
