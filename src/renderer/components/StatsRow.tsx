import { useLocalDropStore } from '../store/useLocalDropStore';

export function StatsRow() {
  const activeTransfer = useLocalDropStore((s) => s.activeTransfer);
  const devices = useLocalDropStore((s) => s.devices);

  const liveSpeed =
    activeTransfer && activeTransfer.status === 'sending'
      ? activeTransfer.speedMbps.toFixed(1)
      : '0.0';

  const onlineCount = devices.filter((d) => d.online).length;

  const stats = [
    { label: 'Speed', value: liveSpeed, unit: 'MB/s' },
    { label: 'Devices online', value: String(onlineCount), unit: `of ${devices.length}` },
  ];

  return (
    <section
      aria-label="Transfer summary"
      className="flex flex-wrap items-end gap-x-12 gap-y-4"
    >
      {stats.map((stat) => (
        <div key={stat.label} className="min-w-0">
          <div className="text-[13px] font-normal text-muted-text">
            {stat.label}
          </div>
          <div className="mt-1 flex items-baseline gap-1.5 tabular-nums">
            <span className="text-[34px] font-light leading-none tracking-[-0.025em] text-ink md:text-[40px]">
              {stat.value}
            </span>
            <span className="text-[13px] font-normal text-muted-text">
              {stat.unit}
            </span>
          </div>
        </div>
      ))}
    </section>
  );
}
