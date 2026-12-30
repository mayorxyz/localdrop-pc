import { SlidersHorizontal } from 'lucide-react';
import { type FilterKey, useLocalDropStore } from '../store/useLocalDropStore';

const FILTERS: Array<{ id: FilterKey; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'sending', label: 'Sending' },
  { id: 'received', label: 'Received' },
  { id: 'video', label: 'Video' },
  { id: 'images', label: 'Images' },
  { id: 'documents', label: 'Documents' },
  { id: 'other', label: 'Other' },
];

export function FilterPills() {
  const activeFilter = useLocalDropStore((s) => s.activeFilter);
  const sortOrder = useLocalDropStore((s) => s.sortOrder);
  const setActiveFilter = useLocalDropStore((s) => s.setActiveFilter);
  const toggleSortOrder = useLocalDropStore((s) => s.toggleSortOrder);

  return (
    <div className="flex flex-wrap items-center gap-2" role="toolbar" aria-label="Filter transfers">
      <button
        type="button"
        onClick={toggleSortOrder}
        title={`Sort order: ${sortOrder === 'newest' ? 'Newest first' : 'Largest first'}`}
        aria-label={`Toggle sort order. Currently ${sortOrder === 'newest' ? 'newest first' : 'largest first'}`}
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-surface text-ink transition-colors duration-150 hover:bg-white"
      >
        <SlidersHorizontal className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
      </button>

      {FILTERS.map((filter) => {
        const isActive = activeFilter === filter.id;
        return (
          <button
            key={filter.id}
            type="button"
            onClick={() => setActiveFilter(filter.id)}
            aria-pressed={isActive}
            className={`h-9 shrink-0 whitespace-nowrap rounded-full px-4 text-[13px] transition-all duration-150 ${
              isActive
                ? 'bg-ink font-medium text-white opacity-100'
                : 'bg-surface font-normal text-ink opacity-65 hover:bg-white hover:opacity-100'
            }`}
          >
            {filter.label}
          </button>
        );
      })}
    </div>
  );
}
