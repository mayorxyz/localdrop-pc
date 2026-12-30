import type { LocalDropBridge } from '../../shared/protocol';
import { createMockBridge } from './mockBridge';

let cachedBridge: LocalDropBridge | null = null;

/**
 * Returns the real Electron preload bridge when running inside Electron,
 * or the isolated mock bridge strictly in browser preview mode.
 */
export function getBridge(): LocalDropBridge {
  if (cachedBridge) return cachedBridge;
  if (typeof window !== 'undefined' && window.localdrop) {
    cachedBridge = window.localdrop;
    return cachedBridge;
  }
  cachedBridge = createMockBridge();
  return cachedBridge;
}

export function isElectronRuntime(): boolean {
  return typeof window !== 'undefined' && Boolean(window.localdrop && !window.localdrop.isMock);
}
