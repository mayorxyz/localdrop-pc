import type { LocalDropBridge } from '../shared/protocol';

declare global {
  interface Window {
    localdrop?: LocalDropBridge;
  }
}

export {};
