import { useEffect, useRef } from 'react';
import { inferCategory, sanitizeFileName } from '../shared/format';
import { getBridge, isElectronRuntime } from './bridge/runtime';
import { useLocalDropStore } from './store/useLocalDropStore';
import { DropOverlay } from './components/DropOverlay';
import { IncomingRequestModal } from './components/IncomingRequestModal';
import { IncomingStreamModal } from './components/IncomingStreamModal';
import { TopBar } from './components/TopBar';
import { DevicesView } from './components/screens/DevicesView';
import { SettingsView } from './components/screens/SettingsView';
import { StreamView } from './components/screens/StreamView';
import { TextView } from './components/screens/TextView';
import { TransfersView } from './components/screens/TransfersView';

export function AppShell() {
  const activeTab = useLocalDropStore((s) => s.activeTab);
  const bridgeUnavailable = useLocalDropStore((s) => s.bridgeUnavailable);
  const toastMessage = useLocalDropStore((s) => s.toastMessage);
  const clearToast = useLocalDropStore((s) => s.clearToast);
  const initializeRuntime = useLocalDropStore((s) => s.initializeRuntime);
  const setDraggingFiles = useLocalDropStore((s) => s.setDraggingFiles);
  const stageDroppedFiles = useLocalDropStore((s) => s.stageDroppedFiles);
  const clearPendingDrop = useLocalDropStore((s) => s.clearPendingDrop);
  const declineIncomingRequest = useLocalDropStore((s) => s.declineIncomingRequest);
  const incomingRequest = useLocalDropStore((s) => s.incomingRequest);
  const declineIncomingStream = useLocalDropStore((s) => s.declineIncomingStream);
  const incomingStreamRequest = useLocalDropStore((s) => s.incomingStreamRequest);
  const pendingDrop = useLocalDropStore((s) => s.pendingDrop);
  const syncSystemTheme = useLocalDropStore((s) => s.syncSystemTheme);

  const dragCounter = useRef(0);

  // Follow OS color scheme when theme is set to "system"
  useEffect(() => {
    if (!window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => syncSystemTheme();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [syncSystemTheme]);

  // Wire real Electron IPC events
  useEffect(() => {
    let cleanup: (() => void) | undefined;
    void initializeRuntime().then((fn) => {
      cleanup = fn;
    });
    return () => cleanup?.();
  }, [initializeRuntime]);

  // Auto-dismiss quiet status toast pill
  useEffect(() => {
    if (!toastMessage) return;
    const id = window.setTimeout(() => clearToast(), 2800);
    return () => window.clearTimeout(id);
  }, [toastMessage, clearToast]);

  // Keyboard Escape closes open dialogs
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        if (incomingStreamRequest) void declineIncomingStream();
        else if (incomingRequest) void declineIncomingRequest();
        else if (pendingDrop) clearPendingDrop();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    incomingStreamRequest,
    incomingRequest,
    pendingDrop,
    declineIncomingStream,
    declineIncomingRequest,
    clearPendingDrop,
  ]);

  // Global window drag-and-drop file handlers
  useEffect(() => {
    function hasFiles(e: DragEvent): boolean {
      return Boolean(e.dataTransfer?.types?.includes('Files'));
    }

    function onDragEnter(e: DragEvent) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragCounter.current += 1;
      setDraggingFiles(true);
    }

    function onDragOver(e: DragEvent) {
      if (!hasFiles(e)) return;
      e.preventDefault();
    }

    function onDragLeave(e: DragEvent) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragCounter.current = Math.max(0, dragCounter.current - 1);
      if (dragCounter.current === 0) {
        setDraggingFiles(false);
      }
    }

    function onDrop(e: DragEvent) {
      e.preventDefault();
      dragCounter.current = 0;
      setDraggingFiles(false);
      const dropped = e.dataTransfer?.files;
      if (!dropped || dropped.length === 0) return;
      if (!isElectronRuntime()) return;
      const bridge = getBridge();
      const files = Array.from(dropped).map((file, idx) => ({
        id: `drop-${Date.now()}-${idx}`,
        name: sanitizeFileName(file.name),
        size: file.size,
        mime: file.type || 'application/octet-stream',
        category: inferCategory(file.name, file.type),
        localPath: bridge.getPathForFile(file) ?? undefined,
      }));
      stageDroppedFiles(files);
    }

    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [setDraggingFiles, stageDroppedFiles]);

  return (
    <div className="flex min-h-screen flex-col bg-bg text-ink">
      <TopBar />

      {bridgeUnavailable && (
        <div
          role="status"
          className="mx-auto mt-4 w-full max-w-[1360px] px-5 md:px-8"
        >
          <div className="rounded-[20px] border border-line/25 bg-surface px-4 py-3 text-[13px] text-muted-text">
            Desktop networking requires Electron. Run the LocalDrop desktop app to discover nearby devices, choose a save location, and transfer files on your Wi-Fi or hotspot.
          </div>
        </div>
      )}

      <main className="flex-1">
        {activeTab === 'transfers' && <TransfersView />}
        {activeTab === 'text' && <TextView />}
        {activeTab === 'stream' && <StreamView />}
        {activeTab === 'devices' && <DevicesView />}
        {activeTab === 'settings' && <SettingsView />}
      </main>

      <DropOverlay />
      <IncomingRequestModal />
      <IncomingStreamModal />

      {toastMessage && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-6 left-1/2 z-50 -translate-x-1/2 rounded-full bg-ink px-5 py-2.5 text-[13px] font-normal text-on-ink"
        >
          {toastMessage}
        </div>
      )}
    </div>
  );
}
