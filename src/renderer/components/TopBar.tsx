import {
  ArrowLeftRight,
  Laptop,
  Play,
  Settings,
} from 'lucide-react';
import { type NavTab, useLocalDropStore } from '../store/useLocalDropStore';

const NAV_ITEMS: Array<{ id: NavTab; label: string; icon: typeof ArrowLeftRight }> = [
  { id: 'transfers', label: 'Transfers', icon: ArrowLeftRight },
  { id: 'stream', label: 'Stream', icon: Play },
  { id: 'devices', label: 'Devices', icon: Laptop },
  { id: 'settings', label: 'Settings', icon: Settings },
];

export function TopBar() {
  const activeTab = useLocalDropStore((s) => s.activeTab);
  const setActiveTab = useLocalDropStore((s) => s.setActiveTab);

  return (
    <header className="relative flex h-[76px] w-full shrink-0 items-center justify-between bg-topbar pl-0 pr-5 md:pr-8">
      {/* Left sculpted tab joined seamlessly to the topbar band by an inverted S-curve SVG */}
      <div className="relative flex h-full shrink-0 items-end">
        <div className="flex h-[60px] items-center bg-bg pl-6 pr-5 md:pl-8 md:pr-6">
          <span className="whitespace-nowrap shrink-0 text-[22px] font-medium tracking-[-0.02em] text-ink">
            LocalDrop
          </span>
        </div>
        <svg
          width="68"
          height="60"
          viewBox="0 0 68 60"
          fill="none"
          aria-hidden="true"
          className="block shrink-0 self-end -ml-px"
        >
          <path
            d="M0 0 C 26 0, 32 60, 68 60 L 0 60 Z"
            style={{ fill: 'var(--color-bg)' }}
          />
        </svg>
      </div>

      {/* Right pill navigation tabs */}
      <nav
        aria-label="Primary"
        className="flex min-w-0 items-center gap-2 overflow-x-auto py-1"
      >
        {NAV_ITEMS.map(({ id, label, icon: Icon }) => {
          const isActive = activeTab === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => setActiveTab(id)}
              aria-current={isActive ? 'page' : undefined}
              className={`flex h-10 shrink-0 items-center gap-2 whitespace-nowrap rounded-full px-4 text-[14px] transition-colors duration-150 ${
                isActive
                  ? 'bg-card font-medium text-ink'
                  : 'bg-surface font-normal text-ink hover:bg-card'
              }`}
            >
              <Icon className="h-4 w-4 shrink-0" strokeWidth={1.5} aria-hidden="true" />
              <span>{label}</span>
            </button>
          );
        })}
      </nav>
    </header>
  );
}
