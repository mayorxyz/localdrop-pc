import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Check,
  Copy,
  MessageSquare,
  Send,
  Trash2,
} from 'lucide-react';
import { formatBytes, formatShortTime } from '../../../shared/format';
import { MAX_TEXT_MESSAGE_BYTES } from '../../../shared/protocol';
import { useLocalDropStore } from '../../store/useLocalDropStore';
import { DeviceAvatar } from '../DeviceAvatar';

const utf8Encoder = new TextEncoder();

export function TextView() {
  const devices = useLocalDropStore((s) => s.devices);
  const textMessages = useLocalDropStore((s) => s.textMessages);
  const bridgeUnavailable = useLocalDropStore((s) => s.bridgeUnavailable);
  const sendTextToDevice = useLocalDropStore((s) => s.sendTextToDevice);
  const clearTextHistory = useLocalDropStore((s) => s.clearTextHistory);
  const setActiveTab = useLocalDropStore((s) => s.setActiveTab);

  const [draft, setDraft] = useState('');
  const [sendingToId, setSendingToId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const onlineDevices = devices.filter((d) => d.online);
  const byteLength = useMemo(() => utf8Encoder.encode(draft).byteLength, [draft]);
  const isOverLimit = byteLength > MAX_TEXT_MESSAGE_BYTES;
  const isEmpty = draft.trim().length === 0;
  const canSend = !isEmpty && !isOverLimit && !bridgeUnavailable && !sendingToId;

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [textMessages.length]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopy = async (id: string, text: string) => {
    let copied = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {
      try {
        const el = document.createElement('textarea');
        el.value = text;
        el.style.position = 'fixed';
        el.style.opacity = '0';
        document.body.appendChild(el);
        el.select();
        copied = document.execCommand('copy');
        document.body.removeChild(el);
      } catch {
        copied = false;
      }
    }
    if (!copied) return;
    setCopiedId(id);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => setCopiedId(null), 1600);
  };

  const handleSend = async (deviceId: string) => {
    if (!canSend) return;
    setErrorMsg(null);
    setSendingToId(deviceId);
    try {
      await sendTextToDevice(deviceId, draft);
      setDraft('');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to send text message.');
    } finally {
      setSendingToId(null);
    }
  };

  return (
    <div className="mx-auto flex w-full max-w-[1360px] flex-col gap-5 px-4 py-5 sm:px-5 md:px-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <button
            type="button"
            onClick={() => setActiveTab('transfers')}
            className="mb-2 inline-flex items-center gap-1.5 text-[13px] text-muted-text transition-colors hover:text-ink"
          >
            <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
            <span>Back to Transfers</span>
          </button>
          <h1 className="text-[28px] font-light tracking-[-0.02em] text-ink">Text</h1>
          <p className="mt-1 text-[13px] text-muted-text">
            Plain text only · max 64 KB · sent as message.txt without saving to Downloads
          </p>
        </div>

        <button
          type="button"
          onClick={clearTextHistory}
          disabled={textMessages.length === 0}
          className="flex h-10 shrink-0 items-center gap-2 whitespace-nowrap rounded-full border border-line bg-transparent px-4 text-[13px] text-ink transition-colors duration-150 hover:bg-surface disabled:opacity-40"
        >
          <Trash2 className="h-4 w-4 shrink-0" strokeWidth={1.5} aria-hidden="true" />
          <span>Clear</span>
        </button>
      </div>

      {/* Chat-style plain-text thread */}
      <section
        aria-label="Text message history"
        className="flex min-h-[240px] max-h-[420px] flex-col rounded-[24px] bg-card p-4 sm:p-5"
      >
        {textMessages.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 py-12 text-center">
            <div className="flex h-11 w-11 items-center justify-center rounded-full bg-surface text-muted-text">
              <MessageSquare className="h-5 w-5" strokeWidth={1.5} aria-hidden="true" />
            </div>
            <p className="text-[14px] text-ink">No messages yet</p>
            <p className="max-w-xs text-[13px] text-muted-text">
              Type or paste a message below and pick an online device to send it.
            </p>
          </div>
        ) : (
          <div className="flex flex-1 flex-col gap-3 overflow-y-auto overflow-x-hidden pr-1">
            {textMessages.map((msg) => {
              const isSent = msg.direction === 'sending';
              const isCopied = copiedId === msg.id;
              const timeLabel = formatShortTime(new Date(msg.timestampIso));

              return (
                <article
                  key={msg.id}
                  className={`flex min-w-0 flex-col ${isSent ? 'items-end' : 'items-start'}`}
                >
                  <div className="mb-1 flex max-w-full flex-wrap items-center gap-1.5 px-1 text-[11px] text-muted-text">
                    <span className="truncate font-medium text-ink/80">
                      {isSent ? `To ${msg.peerName}` : msg.peerName}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">{timeLabel}</span>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">{formatBytes(msg.size)}</span>
                  </div>
                  <div
                    className={`w-full min-w-0 max-w-[92%] sm:max-w-[78%] rounded-[20px] px-4 py-3 ${
                      isSent
                        ? 'rounded-tr-[6px] bg-ink text-on-ink'
                        : 'rounded-tl-[6px] bg-surface text-ink'
                    }`}
                  >
                    <p className="whitespace-pre-wrap break-words text-[14px] leading-relaxed">
                      {msg.text}
                    </p>
                    <div className="mt-2 flex justify-end">
                      <button
                        type="button"
                        onClick={() => void handleCopy(msg.id, msg.text)}
                        className={`inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-[12px] transition-colors duration-150 ${
                          isSent
                            ? 'bg-on-ink/15 text-on-ink hover:bg-on-ink/25'
                            : 'bg-bg text-ink hover:bg-card'
                        }`}
                      >
                        {isCopied ? (
                          <>
                            <Check className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                            <span>Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                </article>
              );
            })}
            <div ref={endRef} />
          </div>
        )}
      </section>

      {/* Composer + device picker */}
      <section className="rounded-[24px] bg-card p-4 sm:p-5">
        <label htmlFor="text-message-input" className="sr-only">
          Message text
        </label>
        <textarea
          id="text-message-input"
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            if (errorMsg) setErrorMsg(null);
          }}
          placeholder="Type or paste text to share…"
          rows={4}
          className="w-full resize-y rounded-[16px] border border-line/40 bg-surface px-4 py-3 text-[14px] leading-relaxed text-ink placeholder:text-muted-text focus:border-ink focus:outline-none"
        />

        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[12px]">
          <span className={isOverLimit ? 'font-medium text-error' : 'text-muted-text'}>
            {isOverLimit
              ? 'Message exceeds the 64 KB limit. Shorten it to send.'
              : errorMsg ?? 'Recipient must accept before the message is delivered.'}
          </span>
          <span
            className={`tabular-nums ${
              isOverLimit ? 'font-medium text-error' : 'text-muted-text'
            }`}
          >
            {formatBytes(byteLength)} / 64 KB
          </span>
        </div>

        <div className="mt-4 border-t border-line/20 pt-4">
          <div className="mb-2.5 text-[12px] text-muted-text">
            Send to an online device
          </div>
          {onlineDevices.length === 0 ? (
            <p className="text-[13px] text-muted-text">
              No nearby devices online right now. Make sure the other device is open on the same Wi-Fi or hotspot.
            </p>
          ) : (
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              {onlineDevices.map((device) => {
                const isSendingHere = sendingToId === device.id;
                return (
                  <div
                    key={device.id}
                    className="flex items-center justify-between gap-3 rounded-[18px] bg-surface px-3.5 py-2.5"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <DeviceAvatar type={device.type} name={device.name} size="sm" />
                      <div className="min-w-0">
                        <div className="truncate text-[14px] font-medium text-ink">
                          {device.name}
                        </div>
                        <div className="truncate text-[12px] text-muted-text tabular-nums">
                          {device.ip}:{device.port}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={!canSend}
                      onClick={() => void handleSend(device.id)}
                      className="flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-ink px-3.5 text-[13px] text-on-ink transition-opacity duration-150 hover:opacity-85 disabled:opacity-40"
                    >
                      <Send className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
                      <span>{isSendingHere ? 'Sending…' : 'Send'}</span>
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
