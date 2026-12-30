import {
  FileArchive,
  FileText,
  Film,
  Folder,
  Image as ImageIcon,
} from 'lucide-react';
import { formatBytes, middleTruncate } from '../../shared/format';
import type { FileCategory, FileMeta } from '../../shared/protocol';

interface FileChipProps {
  files: FileMeta[];
  folderName?: string;
  totalBytes?: number;
  compact?: boolean;
}

function getCategoryIcon(category: FileCategory) {
  switch (category) {
    case 'video':
      return Film;
    case 'images':
      return ImageIcon;
    case 'documents':
      return FileText;
    default:
      return FileArchive;
  }
}

export function FileChip({ files, folderName, totalBytes, compact = false }: FileChipProps) {
  const lead = files[0];
  if (!lead && !folderName) return null;

  const computedTotal = totalBytes ?? files.reduce((s, f) => s + f.size, 0);
  const Icon = folderName ? Folder : getCategoryIcon(lead.category);
  const label = folderName
    ? middleTruncate(folderName, compact ? 16 : 22)
    : middleTruncate(lead.name, files.length === 1 ? (compact ? 16 : 22) : (compact ? 14 : 18));

  const meta = folderName
    ? `${files.length} ${files.length === 1 ? 'file' : 'files'} · ${formatBytes(computedTotal, computedTotal >= 1024 * 1024 * 100 ? 0 : 1)}`
    : files.length === 1
      ? formatBytes(lead.size, lead.size >= 1024 * 1024 * 100 ? 0 : 1)
      : `${files.length} files · ${formatBytes(computedTotal, 0)}`;

  return (
    <div
      className="inline-flex max-w-full items-center gap-2 rounded-full bg-chip-grey py-1 pl-1 pr-3 text-ink"
      title={
        folderName
          ? `${folderName}/ (${files.length} files, ${formatBytes(computedTotal)})`
          : files.map((f) => `${f.name} (${formatBytes(f.size)})`).join('\n')
      }
    >
      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-white text-ink">
        <Icon className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
      </span>
      <span className="truncate text-[13px] font-medium leading-none">{label}</span>
      <span className="shrink-0 whitespace-nowrap text-[12px] font-normal leading-none tabular-nums opacity-90">
        {meta}
      </span>
    </div>
  );
}
