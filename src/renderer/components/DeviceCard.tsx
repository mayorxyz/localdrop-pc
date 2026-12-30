import { FolderPlus, FolderUp, Inbox, ShieldAlert } from 'lucide-react';
import { useLocalDropStore } from '../store/useLocalDropStore';
import { DeviceAvatar } from './DeviceAvatar';

const TYPE_LABEL = {
  desktop: 'Windows Desktop',
  laptop: 'Laptop',
  phone: 'Phone',
  tablet: 'Tablet',
};

export function DeviceCard() {
  const settings = useLocalDropStore((s) => s.settings);
  const localDevice = useLocalDropStore((s) => s.localDevice);
  const isMockMode = useLocalDropStore((s) => s.isMockMode);
  const openFilePicker = useLocalDropStore((s) => s.openFilePicker);
  const openFolderPicker = useLocalDropStore((s) => s.openFolderPicker);
  const triggerSampleIncomingRequest = useLocalDropStore((s) => s.triggerSampleIncomingRequest);

  return (
    <section
      aria-label="This device"
      className="rounded-[24px] bg-surface p-6"
    >
      <div className="flex items-center gap-4">
        <DeviceAvatar type={settings.deviceType} name={settings.deviceName} size="lg" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span
              className="h-2.5 w-2.5 shrink-0 rounded-full bg-ink"
              aria-hidden="true"
            />
            <span className="text-[13px] font-normal text-muted-text">
              {TYPE_LABEL[settings.deviceType]} · {localDevice.online ? 'Online' : 'Starting'}
            </span>
          </div>
          <h2 className="mt-1 truncate text-[22px] font-medium leading-tight tracking-[-0.015em] text-ink">
            {settings.deviceName || localDevice.name}
          </h2>
          <p className="mt-1 text-[13px] text-muted-text tabular-nums">
            {localDevice.ip}:{settings.port}
            {localDevice.subnet ? ` · ${localDevice.subnet}` : ''}
          </p>
        </div>
      </div>

      <div className="mt-5 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => void openFilePicker()}
          className="flex h-10 flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-full bg-ink px-4 text-[14px] font-normal text-white transition-opacity duration-150 hover:opacity-85"
        >
          <FolderUp className="h-4 w-4 shrink-0" strokeWidth={1.5} aria-hidden="true" />
          <span>Send files</span>
        </button>
        <button
          type="button"
          onClick={() => void openFolderPicker()}
          className="flex h-10 flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-full border border-line bg-transparent px-4 text-[14px] font-normal text-ink transition-colors duration-150 hover:bg-bg"
        >
          <FolderPlus className="h-4 w-4 shrink-0" strokeWidth={1.5} aria-hidden="true" />
          <span>Send folder</span>
        </button>
      </div>

      {isMockMode && (
        <button
          type="button"
          onClick={triggerSampleIncomingRequest}
          className="mt-2 flex h-9 w-full items-center justify-center gap-2 whitespace-nowrap rounded-full bg-bg px-4 text-[13px] font-normal text-ink transition-colors duration-150 hover:bg-white"
        >
          <Inbox className="h-4 w-4 shrink-0" strokeWidth={1.5} aria-hidden="true" />
          <span>Preview incoming request</span>
        </button>
      )}

      <div className="mt-5 flex items-center gap-2 border-t border-line/20 pt-4 text-[12px] text-muted-text">
        <ShieldAlert className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
        <span>Trusted networks only · HTTP until Stage 6</span>
      </div>
    </section>
  );
}
