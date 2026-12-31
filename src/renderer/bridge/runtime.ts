import type { LocalDropBridge } from '../../shared/protocol';

/**
 * Returns the Electron preload bridge injected into the renderer.
 * If the preload bridge is unavailable (for example the renderer was opened
 * in a plain browser), initialization fails loudly.
 */
export function getBridge(): LocalDropBridge {
  if (typeof window !== 'undefined' && window.localdrop) {
    return window.localdrop;
  }
  throw new Error(
    'LocalDrop networking bridge is unavailable. Run the app through Electron.'
  );
}

export function isElectronRuntime(): boolean {
  return typeof window !== 'undefined' && Boolean(window.localdrop);
}
