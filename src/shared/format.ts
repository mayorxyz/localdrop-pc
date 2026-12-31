import type { FileCategory } from './protocol';

const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export function formatBytes(bytes: number, decimals = 1): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), sizes.length - 1);
  const value = bytes / Math.pow(k, i);
  return `${value.toFixed(i === 0 ? 0 : decimals)} ${sizes[i]}`;
}

export function formatBytesValueAndUnit(bytes: number): { value: string; unit: string } {
  if (!Number.isFinite(bytes) || bytes <= 0) return { value: '0', unit: 'MB' };
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) {
    return { value: gb.toFixed(1), unit: 'GB' };
  }
  const mb = bytes / (1024 * 1024);
  return { value: mb >= 100 ? mb.toFixed(0) : mb.toFixed(1), unit: 'MB' };
}

export function middleTruncate(name: string, maxLength = 22): string {
  if (name.length <= maxLength) return name;
  const dotIndex = name.lastIndexOf('.');
  const ext = dotIndex > 0 && name.length - dotIndex <= 8 ? name.slice(dotIndex) : '';
  const base = ext ? name.slice(0, dotIndex) : name;
  const available = maxLength - ext.length - 1;
  if (available <= 4) {
    return `${name.slice(0, Math.max(3, maxLength - 3))}...`;
  }
  const head = Math.ceil(available * 0.62);
  const tail = Math.max(2, available - head);
  return `${base.slice(0, head)}…${base.slice(base.length - tail)}${ext}`;
}

export function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return 'Done';
  if (seconds < 60) return `${Math.ceil(seconds)}s left`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  if (mins < 60) {
    return secs > 0 ? `${mins}m ${secs}s left` : `${mins}m left`;
  }
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m left`;
}

export function inferCategory(fileName: string, mime = ''): FileCategory {
  const lower = fileName.toLowerCase();
  const mimeLower = mime.toLowerCase();
  if (
    mimeLower.startsWith('video/') ||
    /\.(mp4|mov|mkv|webm|avi|m4v)$/.test(lower)
  ) {
    return 'video';
  }
  if (
    mimeLower.startsWith('image/') ||
    /\.(jpg|jpeg|png|webp|gif|svg|heic|raw|dng)$/.test(lower)
  ) {
    return 'images';
  }
  if (
    mimeLower.includes('pdf') ||
    mimeLower.includes('document') ||
    mimeLower.includes('text') ||
    /\.(pdf|doc|docx|txt|md|xls|xlsx|ppt|pptx|csv|json)$/.test(lower)
  ) {
    return 'documents';
  }
  return 'other';
}

export function inferMimeFromName(fileName: string): string {
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
  switch (ext) {
    case 'mp4':
      return 'video/mp4';
    case 'm4v':
      return 'video/x-m4v';
    case 'mov':
      return 'video/quicktime';
    case 'mkv':
      return 'video/x-matroska';
    case 'webm':
      return 'video/webm';
    case 'avi':
      return 'video/x-msvideo';
    case 'wmv':
      return 'video/x-ms-wmv';
    case 'flv':
      return 'video/x-flv';
    case 'ts':
    case 'm2ts':
      return 'video/mp2t';
    case '3gp':
      return 'video/3gpp';
    case 'mp3':
      return 'audio/mpeg';
    case 'wav':
      return 'audio/wav';
    case 'flac':
      return 'audio/flac';
    case 'aac':
      return 'audio/aac';
    case 'm4a':
      return 'audio/mp4';
    case 'ogg':
    case 'oga':
      return 'audio/ogg';
    case 'opus':
      return 'audio/opus';
    case 'wma':
      return 'audio/x-ms-wma';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'png':
      return 'image/png';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    case 'pdf':
      return 'application/pdf';
    case 'json':
      return 'application/json';
    case 'txt':
    case 'md':
      return 'text/plain';
    case 'zip':
      return 'application/zip';
    default:
      return 'application/octet-stream';
  }
}

/**
 * Strips path separators, traversal segments, control chars, trailing dots/spaces,
 * and Windows reserved device names.
 */
export function sanitizeFileName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? 'file';
  const cleaned = base
    .replace(/\.\./g, '')
    .replace(/[<>:"|?*\x00-\x1F]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim();

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'unnamed_file';
  }

  const guarded = WINDOWS_RESERVED_NAMES.test(cleaned) ? `_${cleaned}` : cleaned;
  return guarded.slice(0, 200);
}

/**
 * Normalizes a POSIX-style relative file path for folder transfers,
 * blocking traversal segments, drive letters, and reserved names.
 */
export function sanitizeRelativePath(raw: string): string {
  const withoutDrive = raw.replace(/^[a-zA-Z]:/, '');
  const parts = withoutDrive
    .split(/[\\/]+/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
    .map((segment) => sanitizeFileName(segment));

  if (parts.length === 0) {
    return sanitizeFileName(raw);
  }
  return parts.join('/');
}

export function getShortHash(hash?: string): string {
  if (!hash) return 'Pending check';
  return `${hash.slice(0, 8)}…${hash.slice(-6)}`;
}

export function formatShortTime(date: Date): string {
  return date.toTimeString().slice(0, 5);
}

export function formatClock(date: Date): string {
  return date.toTimeString().slice(0, 8);
}

export function formatDateLabel(date: Date): string {
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) return 'Today';

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate()
  ) {
    return 'Yesterday';
  }

  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}
