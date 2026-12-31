import QRCode from 'qrcode';
import { type FormEvent, useEffect, useState } from 'react';
import {
  Plus,
  QrCode,
  RefreshCw,
  Search,
  Send,
  Wifi,
} from 'lucide-react';
import { ManualIpInputSchema, PROTOCOL_VERSION } from '../../../shared/protocol';
import { useLocalDropStore } from '../../store/useLocalDropStore';
import { DeviceAvatar } from '../DeviceAvatar';

export function DevicesView() {
  const devices = useLocalDropStore((s) => s.devices);
  const settings = useLocalDropStore((s) => s.settings);
  const localDevice = useLocalDropStore((s) => s.localDevice);
  const isSearching = useLocalDropStore((s) => s.isSearchingDevices);
  const refreshDiscovery = useLocalDropStore((s) => s.refreshDiscovery);
  const addManualDevice = useLocalDropStore((s) => s.addManualDevice);
  const openFilePicker = useLocalDropStore((s) => s.openFilePicker);

  const [manualIp, setManualIp] = useState('');
  const [manualPort, setManualPort] = useState(String(settings.port));
  const [formError, setFormError] = useState<string | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [showQr, setShowQr] = useState(true);

  const pairingPayload = JSON.stringify({
    app: 'localdrop',
    v: PROTOCOL_VERSION,
    id: localDevice.id,
    name: settings.deviceName,
    type: settings.deviceType,
    ip: localDevice.ip,
    port: settings.port,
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

  async function handleManualSubmit(e: FormEvent) {
    e.preventDefault();
    const parsed = ManualIpInputSchema.safeParse({
      ip: manualIp,
      port: Number(manualPort),
    });
    if (!parsed.success) {
      setFormError(parsed.error.issues[0]?.message ?? 'Check the IP address and port.');
      return;
    }
    setFormError(null);
    try {
      await addManualDevice(parsed.data.ip, parsed.data.port);
      setManualIp('');
    } catch (err) {
      setFormError(
        err instanceof Error ? err.message : 'Unable to reach device at that address.'
      );
    }
  }

  function handleSendDirect() {
    void openFilePicker();
  }

  const onlineDevices = devices.filter((d) => d.online);

  return (
    <div className="mx-auto flex w-full max-w-[1360px] flex-col gap-6 px-5 py-6 md:px-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[28px] font-light tracking-[-0.02em] text-ink">
            Nearby devices
          </h1>
          <p className="mt-1 text-[14px] text-muted-text">
            {onlineDevices.length} online on {localDevice.subnet} · Port {settings.port}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setShowQr((v) => !v)}
            className="flex h-10 items-center gap-2 whitespace-nowrap rounded-full bg-surface px-4 text-[14px] text-ink transition-colors duration-150 hover:bg-white"
          >
            <QrCode className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
            <span>{showQr ? 'Hide QR code' : 'Show QR code'}</span>
          </button>
          <button
            type="button"
            onClick={() => void refreshDiscovery()}
            disabled={isSearching}
            className="flex h-10 items-center gap-2 whitespace-nowrap rounded-full bg-ink px-4 text-[14px] text-white transition-opacity duration-150 hover:opacity-85 disabled:opacity-60"
          >
            <RefreshCw
              className={`h-4 w-4 ${isSearching ? 'animate-spin' : ''}`}
              strokeWidth={1.5}
              aria-hidden="true"
            />
            <span>{isSearching ? 'Scanning…' : 'Rescan network'}</span>
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
        {/* Device cards list */}
        <div className="flex flex-col gap-4">
          {isSearching && (
            <div className="flex items-center gap-3 rounded-[24px] bg-white px-5 py-4 text-[14px] text-ink">
              <Search className="h-4 w-4 shrink-0" strokeWidth={1.5} aria-hidden="true" />
              <span>Checking LAN device on port {settings.port}…</span>
            </div>
          )}

          {devices.length === 0 ? (
            <div className="rounded-[24px] bg-surface p-10 text-center">
              <h2 className="text-[18px] font-medium text-ink">No nearby devices found</h2>
              <p className="mt-1.5 text-[14px] text-muted-text">
                Make sure the other device is on the same Wi-Fi or hotspot and has LocalDrop open, or add a device by IP address on the right.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              {devices.map((device) => (
                <article
                  key={device.id}
                  className="flex flex-col justify-between rounded-[24px] bg-surface p-5"
                >
                  <div className="flex items-start gap-4">
                    <DeviceAvatar type={device.type} name={device.name} size="md" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span
                          className={`h-2 w-2 shrink-0 rounded-full ${
                            device.online ? 'bg-ink' : 'bg-muted'
                          }`}
                          aria-hidden="true"
                        />
                        <span className="text-[12px] text-muted-text">
                          {device.online ? 'Online' : 'Offline'} · {device.os}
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
                      {device.source === 'multicast'
                        ? 'Discovered automatically'
                        : device.source === 'qr'
                          ? 'Paired via QR code'
                          : 'Added manually'}
                    </span>
                    <button
                      type="button"
                      disabled={!device.online}
                      onClick={handleSendDirect}
                      className="flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-ink px-4 text-[13px] text-white transition-opacity duration-150 hover:opacity-85 disabled:bg-surface-dim disabled:text-muted-text"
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

        {/* Side panel: Manual IP fallback + QR code */}
        <aside className="flex flex-col gap-5">
          {showQr && (
            <section className="rounded-[24px] bg-surface p-6 text-center">
              <div className="flex items-center justify-center gap-2 text-[13px] text-muted-text">
                <Wifi className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
                <span>Quick pair from phone</span>
              </div>
              <div className="mx-auto mt-4 flex h-[220px] w-[220px] items-center justify-center rounded-[20px] bg-white p-3">
                {qrDataUrl ? (
                  <img
                    src={qrDataUrl}
                    alt={`QR code to pair with ${settings.deviceName} at ${localDevice.ip}:${settings.port}`}
                    className="h-full w-full"
                  />
                ) : (
                  <span className="text-[13px] text-muted-text">Generating QR…</span>
                )}
              </div>
              <p className="mt-4 text-[13px] text-muted-text tabular-nums">
                {localDevice.ip}:{settings.port}
              </p>
              <p className="mt-1 text-[12px] text-muted-text">
                Scan with LocalDrop Android when multicast is blocked by a router or hotspot.
              </p>
            </section>
          )}

          <section className="rounded-[24px] bg-surface p-6">
            <h2 className="text-[16px] font-medium text-ink">Add by IP address</h2>
            <p className="mt-1 text-[13px] text-muted-text">
              Calls GET /info on the target device to verify it is running LocalDrop.
            </p>

            <form
              onSubmit={(e) => void handleManualSubmit(e)}
              className="mt-4 flex flex-col gap-3"
              noValidate
            >
              <div>
                <label htmlFor="manual-ip" className="text-[12px] text-muted-text">
                  IPv4 address
                </label>
                <input
                  id="manual-ip"
                  type="text"
                  value={manualIp}
                  onChange={(e) => setManualIp(e.target.value)}
                  placeholder="192.168.1.48"
                  className="mt-1 h-10 w-full rounded-full border border-line/40 bg-white px-4 text-[14px] text-ink tabular-nums placeholder:text-muted-text"
                />
              </div>
              <div>
                <label htmlFor="manual-port" className="text-[12px] text-muted-text">
                  Port
                </label>
                <input
                  id="manual-port"
                  type="number"
                  value={manualPort}
                  onChange={(e) => setManualPort(e.target.value)}
                  min={1024}
                  max={65535}
                  className="mt-1 h-10 w-full rounded-full border border-line/40 bg-white px-4 text-[14px] text-ink tabular-nums"
                />
              </div>
              {formError && (
                <p role="alert" className="text-[12px] text-error">
                  {formError}
                </p>
              )}
              <button
                type="submit"
                disabled={isSearching}
                className="mt-1 flex h-10 items-center justify-center gap-2 rounded-full bg-ink px-4 text-[14px] text-white transition-opacity duration-150 hover:opacity-85 disabled:opacity-60"
              >
                <Plus className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
                <span>{isSearching ? 'Connecting…' : 'Add device'}</span>
              </button>
            </form>
          </section>
        </aside>
      </div>
    </div>
  );
}
