import { useMemo } from 'react';
import {
  type DemoScene,
  useLocalDropStore,
} from '../../store/useLocalDropStore';
import { DeviceCard } from '../DeviceCard';
import { FilterPills } from '../FilterPills';
import { StatsRow } from '../StatsRow';
import { Timeline } from '../Timeline';
import { TransferCard } from '../TransferCard';

const PREVIEW_SCENES: Array<{ id: DemoScene; label: string }> = [
  { id: 'default', label: 'Sending' },
  { id: 'paused', label: 'Paused' },
  { id: 'failed', label: 'Failed' },
  { id: 'completed', label: 'Completed' },
  { id: 'searching', label: 'Searching' },
  { id: 'empty', label: 'Empty' },
];

export function TransfersView() {
  const transfers = useLocalDropStore((s) => s.transfers);
  const activeFilter = useLocalDropStore((s) => s.activeFilter);
  const sortOrder = useLocalDropStore((s) => s.sortOrder);
  const demoScene = useLocalDropStore((s) => s.demoScene);
  const isMockMode = useLocalDropStore((s) => s.isMockMode);
  const applyDemoScene = useLocalDropStore((s) => s.applyDemoScene);
  const clearCompleted = useLocalDropStore((s) => s.clearCompleted);

  const hasClearable = transfers.some(
    (t) => t.status === 'completed' || t.status === 'cancelled'
  );

  const filteredEntries = useMemo(() => {
    const base = transfers.filter((entry) => {
      if (activeFilter === 'all') return true;
      if (activeFilter === 'sending') return entry.direction === 'sending';
      if (activeFilter === 'received') return entry.direction === 'received';
      return entry.files.some((file) => file.category === activeFilter);
    });

    if (sortOrder === 'largest') {
      return [...base].sort((a, b) => b.totalBytes - a.totalBytes);
    }
    return base;
  }, [transfers, activeFilter, sortOrder]);

  return (
    <div className="mx-auto flex w-full max-w-[1360px] flex-col gap-6 px-5 py-6 md:px-8">
      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[332px_minmax(0,1fr)] lg:gap-8">
        <aside className="flex h-fit flex-col gap-5 lg:sticky lg:top-6 lg:self-start">
          <DeviceCard />
          <TransferCard />
        </aside>

        <div className="flex min-w-0 flex-col gap-6">
          <StatsRow />

          <div className="flex flex-wrap items-center justify-between gap-3">
            <FilterPills />
            <button
              type="button"
              onClick={clearCompleted}
              disabled={!hasClearable}
              className="h-9 shrink-0 whitespace-nowrap rounded-full border border-line/50 bg-transparent px-4 text-[13px] text-ink transition-colors duration-150 hover:bg-surface disabled:cursor-not-allowed disabled:opacity-40"
            >
              Clear completed
            </button>
          </div>

          <Timeline entries={filteredEntries} />
        </div>
      </div>

      {/* Quiet preview switcher (web preview mode only) */}
      {isMockMode && (
        <footer
          aria-label="Preview states"
          className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-line/20 pt-4 text-[12px] text-muted-text"
        >
          <span>Preview transfer states</span>
          <div className="flex flex-wrap items-center gap-1.5">
            {PREVIEW_SCENES.map((scene) => {
              const active = demoScene === scene.id;
              return (
                <button
                  key={scene.id}
                  type="button"
                  onClick={() => applyDemoScene(scene.id)}
                  aria-pressed={active}
                  className={`h-7 rounded-full px-3 text-[12px] transition-colors duration-150 ${
                    active ? 'bg-ink text-white' : 'bg-surface text-ink hover:bg-white'
                  }`}
                >
                  {scene.label}
                </button>
              );
            })}
          </div>
        </footer>
      )}
    </div>
  );
}
