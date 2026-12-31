import QRCode from 'qrcode';
import { useEffect, useState } from 'react';
import {
  AlertCircle,
  Camera,
  QrCode,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  Wifi,
} from 'lucide-react';
import { APP_ID } from '../../../shared/protocol';
import { useLocalDropStore } from '../../store/useLocalDropStore';
import { DeviceAvatar } from '../DeviceAvatar';
import { QrScannerModal } from '../QrScannerModal';

export function DevicesView() {
  const devices = useLocalDropStore((s) => s.devices);
  const settings = useLocalDropStore((s) => s.settings);
  const localDevice = useLocalDropStore((s) => s.localDevice);
  const discoveryStatus = useLocalDropStore((s) => s.discoveryStatus);
  const firewallStatus = useLocalDropStore((s) => s.firewallStatus);
  const isSearching = useLocalDropStore((s) => s.isSearchingDevices);
  const refreshDiscovery = useLocalDropStore((s) => s.refreshDiscovery);
  const connectByQr = useLocalDropStore((s) => s.connectByQr);
  const allowFirewall = useLocalDropStore((s) => s.allowFirewall);
  const openFilePicker = useLocalDropStore((s) => s.openFilePicker);

  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [showQr, setShowQr] = useState(true);
  const [scannerOpen, setScannerOpen] = useState(false);

  const localIps = localDevice.ips.length > 0 ? localDevice.ips : [localDevice.ip];

  // Exact QR fallback payload:
  // {"app":"droplink","ips":[...],"port":45455,"id":"...","name":"..."}
  const pairingPayload = JSON.stringify({
    app: APP_ID,
    ips: localIps,
    port: settings.port,
    id: localDevice.id,
    name: settings.deviceName || localDevice.name,
  });

  useEffect(() => {
    let active = true;
    QRCode.toDataURL(pairingPayload, {
      margin: 1,
      width: 220,
      color: {
        dark: '#161616',
        light: '#FFFFFF',
      },
    })
      .then((url) => {
        if (active) setQrDataUrl(url);
      })
      .catch(() => {
        if (active) setQrDataUrl('');
      });
    return () => {
      active = false;
    };
  }, [pairingPayload]);

  function handleSendDirect() {
    void openFilePicker();
  }

  const onlineDevices = devices.filter((d) => d.online);

  return (
    <div className="mx-auto flex w-full max-w-[1360px] flex-col gap-6 px-5 py-6 md:px-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[28px] font-light tracking-[-0.02em] text-ink">
            Available devices
          </h1>
          <p className="mt-1 text-[14px] text-muted-text tabular-nums">
            {onlineDevices.length} online · UDP {discoveryStatus.port} / HTTP {settings.port}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setScannerOpen(true)}
            className="flex h-10 items-center gap-2 whitespace-nowrap rounded-full bg-surface px-4 text-[14px] text-ink transition-colors duration-150 hover:bg-card"
          >
            <Camera className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
            <span>Scan QR</span>
          </button>
          <button
            type="button"
            onClick={() => setShowQr((v) => !v)}
            className="flex h-10 items-center gap-2 whitespace-nowrap rounded-full bg-surface px-4 text-[14px] text-ink transition-colors duration-150 hover:bg-card"
          >
            <QrCode className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
            <span>{showQr ? 'Hide QR' : 'Show QR'}</span>
          </button>
          <button
            type="button"
            onClick={() => void refreshDiscovery()}
            disabled={isSearching}
            className="flex h-10 items-center gap-2 whitespace-nowrap rounded-full bg-ink px-4 text-[14px] text-on-ink transition-opacity duration-150 hover:opacity-85 disabled:opacity-60"
          >
            <RefreshCw
              className={`h-4 w-4 ${isSearching ? 'animate-spin' : ''}`}
              strokeWidth={1.5}
              aria-hidden="true"
            />
            <span>{isSearching ? 'Searching…' : 'Rescan network'}</span>
          </button>
        </div>
      </div>

      {/* Clear discovery error banner */}
      {discoveryStatus.error && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[24px] border border-error/40 bg-card px-5 py-4 text-[14px] text-error"
        >
          <div className="flex items-center gap-3">
            <AlertCircle className="h-4 w-4 shrink-0" strokeWidth={1.5} aria-hidden="true" />
            <span>{discoveryStatus.error}</span>
          </div>
          {firewallStatus.supported && !firewallStatus.allowed && (
            <button
              type="button"
              onClick={() => void allowFirewall()}
              className="h-8 shrink-0 rounded-full bg-ink px-4 text-[12px] text-on-ink transition-opacity duration-150 hover:opacity-85"
            >
              Allow in Firewall
            </button>
          )}
        </div>
      )}

      {/* Windows Firewall prompt when rules for Private & Public aren't yet present */}
      {!discoveryStatus.error && firewallStatus.supported && !firewallStatus.allowed && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-[24px] bg-surface px-5 py-4 text-[13px] text-ink">
          <div className="flex items-center gap-3">
            <ShieldCheck className="h-4 w-4 shrink-0 text-muted-text" strokeWidth={1.5} aria-hidden="true" />
            <span>{firewallStatus.message}</span>
          </div>
          <button
            type="button"
            onClick={() => void allowFirewall()}
            className="h-8 shrink-0 rounded-full bg-ink px-4 text-[12px] text-on-ink transition-opacity duration-150 hover:opacity-85"
          >
            Allow in Firewall
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
        {/* Automatic device list */}
        <div className="flex flex-col gap-4">
          {isSearching && (
            <div className="flex items-center gap-3 rounded-[24px] bg-card px-5 py-4 text-[14px] text-ink">
              <Search className="h-4 w-4 shrink-0" strokeWidth={1.5} aria-hidden="true" />
              <span>
                Broadcasting on {discoveryStatus.multicastGroup}:{discoveryStatus.port} and active subnets…
              </span>
            </div>
          )}

          {onlineDevices.length === 0 ? (
            <div className="rounded-[24px] bg-surface p-10 text-center">
              <h2 className="text-[18px] font-medium text-ink">No nearby devices found</h2>
              <p className="mt-1.5 text-[14px] text-muted-text">
                Open the app on another PC or phone connected to the same Wi-Fi or hotspot. If your router blocks broadcasts, tap Show QR or Scan QR.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              {onlineDevices.map((device) => (
                <article
                  key={device.id}
                  className="flex flex-col justify-between rounded-[24px] bg-surface p-5"
                >
                  <div className="flex items-start gap-4">
                    <DeviceAvatar type={device.type} name={device.name} size="md" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span
                          className="h-2 w-2 shrink-0 rounded-full bg-ink"
                          aria-hidden="true"
                        />
                        <span className="text-[12px] text-muted-text">
                          Online · {device.os}
                        </span>
                      </div>
                      <h2 className="mt-1 truncate text-[18px] font-medium text-ink">
                        {device.name}
                      </h2>
                      <p className="mt-0.5 text-[13px] text-muted-text tabular-nums">
                        {device.ip}:{device.port}
                      </p>
                    </div>
                  </div>

                  <div className="mt-5 flex items-center justify-between gap-3 border-t border-line/15 pt-4">
                    <span className="text-[12px] text-muted-text">
                      {device.source === 'qr' ? 'Paired via QR code' : 'Discovered on LAN'}
                    </span>
                    <button
                      type="button"
                      onClick={handleSendDirect}
                      className="flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-ink px-4 text-[13px] text-on-ink transition-opacity duration-150 hover:opacity-85"
                    >
                      <Send className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
                      <span>Send</span>
                    </button>
                  </div>
                </article>
              ))}
            </div>
          )}
        </div>

        {/* Side panel: QR code fallback (NO manual IP entry) */}
        <aside className="flex flex-col gap-5">
          {showQr && (
            <section className="rounded-[24px] bg-surface p-6 text-center">
              <div className="flex items-center justify-center gap-2 text-[13px] text-muted-text">
                <Wifi className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
                <span>Show QR fallback</span>
              </div>
              <div className="mx-auto mt-4 flex h-[220px] w-[220px] items-center justify-center rounded-[20px] bg-white p-3">
                {qrDataUrl ? (
                  <img
                    src={qrDataUrl}
                    alt={`QR code for ${settings.deviceName || localDevice.name}`}
                    className="h-full w-full"
                  />
                ) : (
                  <span className="text-[13px] text-muted-text">Generating QR…</span>
                )}
              </div>
              <p className="mt-4 text-[13px] text-muted-text tabular-nums">
                {localIps.join(' · ')}:{settings.port}
              </p>
              <p className="mt-1 text-[12px] text-muted-text">
                Scan from another PC or phone if Wi-Fi or a hotspot blocks automatic discovery.
              </p>
            </section>
          )}

          <section className="rounded-[24px] bg-surface p-6">
            <h2 className="text-[16px] font-medium text-ink">Scan another device</h2>
            <p className="mt-1 text-[13px] text-muted-text">
              Uses your camera to try each IP in the QR code via GET /info and then sends POST /hello so both sides list each other.
            </p>
            <button
              type="button"
              onClick={() => setScannerOpen(true)}
              className="mt-4 flex h-10 w-full items-center justify-center gap-2 rounded-full bg-ink px-4 text-[14px] text-on-ink transition-opacity duration-150 hover:opacity-85"
            >
              <Camera className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
              <span>Scan QR</span>
            </button>
          </section>
        </aside>
      </div>

      <QrScannerModal
        open={scannerOpen}
        onClose={() => setScannerOpen(false)}
        onScanned={connectByQr}
      />
    </div>
  );
}
