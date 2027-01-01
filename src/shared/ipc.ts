/**
 * Zero-dependency IPC channel definitions shared between Electron main and preload.
 * Kept separate from Zod schemas so sandboxed preload scripts never import runtime dependencies.
 */
export const IPC_CHANNELS = {
  bootstrap: 'localdrop:bootstrap',
  connectByQr: 'localdrop:connect-by-qr',
  rescanDiscovery: 'localdrop:rescan-discovery',
  pickFiles: 'localdrop:pick-files',
  pickFolder: 'localdrop:pick-folder',
  pickMediaFile: 'localdrop:pick-media-file',
  pickDirectory: 'localdrop:pick-directory',
  inspectPaths: 'localdrop:inspect-paths',
  sendFiles: 'localdrop:send-files',
  sendText: 'localdrop:send-text',
  cancelTransfer: 'localdrop:cancel-transfer',
  removeIncomplete: 'localdrop:remove-incomplete',
  respondIncoming: 'localdrop:respond-incoming',
  startStream: 'localdrop:start-stream',
  stopStream: 'localdrop:stop-stream',
  respondIncomingStream: 'localdrop:respond-incoming-stream',
  updateSettings: 'localdrop:update-settings',
  checkFirewall: 'localdrop:check-firewall',
  allowFirewall: 'localdrop:allow-firewall',
  onDevicesUpdated: 'localdrop:event-devices-updated',
  onIncomingRequest: 'localdrop:event-incoming-request',
  onTransferEvent: 'localdrop:event-transfer',
  onTextMessage: 'localdrop:event-text-message',
  onIncomingStreamRequest: 'localdrop:event-incoming-stream-request',
  onStreamEvent: 'localdrop:event-stream',
  onServerStatus: 'localdrop:event-server-status',
  onDiscoveryStatus: 'localdrop:event-discovery-status',
  onSaveLocationNotice: 'localdrop:event-save-location-notice',
} as const;
