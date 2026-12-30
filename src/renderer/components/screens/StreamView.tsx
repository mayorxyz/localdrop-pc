import { MonitorPlay, Radio, ShieldCheck } from 'lucide-react';
import { useLocalDropStore } from '../../store/useLocalDropStore';

export function StreamView() {
  const setActiveTab = useLocalDropStore((s) => s.setActiveTab);

  return (
    <div className="mx-auto flex w-full max-w-[1360px] flex-col gap-6 px-5 py-6 md:px-8">
      <div>
        <h1 className="text-[28px] font-light tracking-[-0.02em] text-ink">
          Stream
        </h1>
        <p className="mt-1 text-[14px] text-muted-text">
          Reserved for Stage 7 after file transfer, security, and Windows packaging are complete.
        </p>
      </div>

      <section className="rounded-[24px] bg-surface p-8 md:p-12">
        <div className="mx-auto flex max-w-xl flex-col items-center text-center">
          <div className="flex h-14 w-14 items-center justify-center rounded-full bg-white text-ink">
            <Radio className="h-6 w-6" strokeWidth={1.5} aria-hidden="true" />
          </div>
          <h2 className="mt-5 text-[22px] font-medium tracking-[-0.01em] text-ink">
            Local screen and media streaming comes in Stage 7
          </h2>
          <p className="mt-2.5 text-[15px] leading-relaxed text-muted-text">
            Once peer discovery, resumable file streams, HTTPS certificates, and PIN pairing are verified on your Wi-Fi network, this screen will host direct low-latency media and screen sharing without cloud relays.
          </p>

          <div className="mt-8 grid w-full grid-cols-1 gap-4 text-left sm:grid-cols-2">
            <div className="rounded-[20px] bg-bg p-4">
              <MonitorPlay className="h-4 w-4 text-ink" strokeWidth={1.5} aria-hidden="true" />
              <h3 className="mt-2 text-[14px] font-medium text-ink">
                Direct LAN playback
              </h3>
              <p className="mt-1 text-[13px] text-muted-text">
                Same subnet discovery with zero external servers or accounts.
              </p>
            </div>
            <div className="rounded-[20px] bg-bg p-4">
              <ShieldCheck className="h-4 w-4 text-ink" strokeWidth={1.5} aria-hidden="true" />
              <h3 className="mt-2 text-[14px] font-medium text-ink">
                Built on Stage 6 trust
              </h3>
              <p className="mt-1 text-[13px] text-muted-text">
                Requires self-signed HTTPS and PIN-paired devices before streaming.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setActiveTab('transfers')}
            className="mt-8 h-10 rounded-full bg-ink px-5 text-[14px] text-white transition-opacity duration-150 hover:opacity-85"
          >
            Return to Transfers
          </button>
        </div>
      </section>
    </div>
  );
}
