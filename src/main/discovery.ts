import dgram from 'node:dgram';
import os from 'node:os';
import {
  ANNOUNCE_INTERVAL_MS,
  DEFAULT_PORT,
  DEVICE_TIMEOUT_MS,
  DISCOVERY_MULTICAST_GROUP,
  DiscoveryPacketSchema,
  PROTOCOL_VERSION,
  type DeviceType,
  type DiscoveryPacket,
  type PeerDevice,
} from '../shared/protocol';

const MAX_PACKET_BYTES = 2048;
const PRUNE_INTERVAL_MS = 2_000;
const INTERFACE_REFRESH_MS = 15_000;
const REPLY_COOLDOWN_MS = 1_500;

export interface ActiveInterface {
  name: string;
  address: string;
  netmask: string;
  broadcast: string;
}

export interface DiscoveryServiceOptions {
  getIdentity: () => { id: string; name: string; type: DeviceType; port: number };
  onDevicesUpdated: (devices: PeerDevice[]) => void;
  /** Override multicast/port/timings for automated tests */
  multicastGroup?: string;
  discoveryPort?: number;
  announceIntervalMs?: number;
  deviceTimeoutMs?: number;
  /** Allow loopback interface in automated local unit tests only */
  includeLoopbackForTests?: boolean;
  /** Optional custom interface list provider for isolated tests */
  getInterfaces?: () => ActiveInterface[];
}

interface TrackedPeer {
  device: PeerDevice;
  lastSeenAtMs: number;
  lastReplySentAtMs: number;
}

/**
 * Computes IPv4 directed subnet broadcast address from address + netmask.
 * Example: 192.168.137.1 / 255.255.255.0 -> 192.168.137.255 (Windows Hotspot)
 */
export function computeBroadcastAddress(address: string, netmask: string): string | null {
  const addrParts = address.split('.').map(Number);
  const maskParts = netmask.split('.').map(Number);
  if (
    addrParts.length !== 4 ||
    maskParts.length !== 4 ||
    addrParts.some((n) => !Number.isInteger(n) || n < 0 || n > 255) ||
    maskParts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return null;
  }
  const broadcastParts = addrParts.map((octet, i) => (octet | (~maskParts[i] & 0xff)) & 0xff);
  return broadcastParts.join('.');
}

/**
 * Lists all active IPv4 interfaces, including Wi-Fi, Ethernet, USB tethering,
 * and mobile hotspot adapters (e.g. Windows 192.168.137.x).
 */
export function listActiveIpv4Interfaces(includeLoopback = false): ActiveInterface[] {
  const map = os.networkInterfaces();
  const result: ActiveInterface[] = [];

  for (const [name, entries] of Object.entries(map)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family !== 'IPv4') continue;
      if (info.internal && !includeLoopback) continue;
      const broadcast = computeBroadcastAddress(info.address, info.netmask);
      if (!broadcast) continue;
      result.push({
        name,
        address: info.address,
        netmask: info.netmask,
        broadcast,
      });
    }
  }
  return result;
}

/**
 * Automatic LAN peer discovery using the exact existing DiscoveryPacketSchema:
 *  - UDP multicast 224.0.0.167:53318 on every active IPv4 interface
 *  - Directed subnet broadcast + 255.255.255.255 fallback (for hotspots/routers that block multicast)
 *  - Announces on launch, every 3s, and replies immediately to newly discovered peers
 *  - Drops silent devices after 10s
 *  - Strictly ignores self by device id
 *  - Note for Android companion app: acquire WifiManager.MulticastLock while discovering
 *    so Android delivers multicast packets on 224.0.0.167:53318.
 */
export class LocalDropDiscovery {
  private socket: dgram.Socket | null = null;
  private announceTimer: NodeJS.Timeout | null = null;
  private pruneTimer: NodeJS.Timeout | null = null;
  private ifaceTimer: NodeJS.Timeout | null = null;

  private readonly peers = new Map<string, TrackedPeer>();
  private readonly joinedInterfaces = new Set<string>();
  private cachedInterfaces: ActiveInterface[] = [];

  private readonly multicastGroup: string;
  private readonly discoveryPort: number;
  private readonly announceIntervalMs: number;
  private readonly deviceTimeoutMs: number;

  constructor(private readonly options: DiscoveryServiceOptions) {
    this.multicastGroup = options.multicastGroup ?? DISCOVERY_MULTICAST_GROUP;
    this.discoveryPort = options.discoveryPort ?? DEFAULT_PORT;
    this.announceIntervalMs = options.announceIntervalMs ?? ANNOUNCE_INTERVAL_MS;
    this.deviceTimeoutMs = options.deviceTimeoutMs ?? DEVICE_TIMEOUT_MS;
  }

  async start(): Promise<void> {
    if (this.socket) return;

    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.socket = socket;

    socket.on('message', (msg, rinfo) => {
      this.handleIncomingPacket(msg, rinfo);
    });

    socket.on('error', () => {
      // Keep running across transient interface changes (e.g. Wi-Fi roam or hotspot toggle)
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        socket.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        socket.removeListener('error', onError);
        resolve();
      };
      socket.once('error', onError);
      socket.once('listening', onListening);
      socket.bind(this.discoveryPort, '0.0.0.0');
    });

    try {
      socket.setBroadcast(true);
    } catch {
      // Broadcast may be restricted in sandboxed environments
    }

    try {
      socket.setMulticastTTL(1); // Local subnet only; never route outside LAN
      socket.setMulticastLoopback(false);
    } catch {
      // Ignore socket option error on virtual interfaces
    }

    this.refreshInterfacesAndMembership();

    // Announce immediately on launch
    this.announce();

    this.announceTimer = setInterval(() => {
      this.announce();
    }, this.announceIntervalMs);

    this.pruneTimer = setInterval(() => {
      this.pruneStalePeers();
    }, Math.min(PRUNE_INTERVAL_MS, Math.max(200, Math.floor(this.deviceTimeoutMs / 3))));

    this.ifaceTimer = setInterval(() => {
      this.refreshInterfacesAndMembership();
    }, INTERFACE_REFRESH_MS);
  }

  async stop(): Promise<void> {
    if (this.announceTimer) {
      clearInterval(this.announceTimer);
      this.announceTimer = null;
    }
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    if (this.ifaceTimer) {
      clearInterval(this.ifaceTimer);
      this.ifaceTimer = null;
    }

    this.joinedInterfaces.clear();
    this.peers.clear();

    if (!this.socket) return;
    const sock = this.socket;
    this.socket = null;
    await new Promise<void>((resolve) => {
      sock.close(() => resolve());
    });
  }

  getDevices(): PeerDevice[] {
    return Array.from(this.peers.values())
      .map((p) => p.device)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Registers or refreshes a peer added via manual IP or QR code so it stays
   * visible alongside automatically discovered devices.
   */
  upsertManualDevice(device: PeerDevice): void {
    const identity = this.options.getIdentity();
    if (device.id === identity.id) return;
    this.peers.set(device.id, {
      device: { ...device, online: true, lastSeenMs: 0 },
      lastSeenAtMs: Date.now(),
      lastReplySentAtMs: 0,
    });
    this.emitSnapshot();
  }

  /**
   * Sends an immediate announcement across all active interfaces (launch, rescan, or reply).
   */
  announce(targetAddress?: string, targetPort?: number): void {
    const socket = this.socket;
    if (!socket) return;

    const identity = this.options.getIdentity();
    const packet: DiscoveryPacket = {
      id: identity.id,
      name: identity.name,
      type: identity.type,
      port: identity.port,
      version: PROTOCOL_VERSION,
      timestamp: Date.now(),
    };
    const buffer = Buffer.from(JSON.stringify(packet), 'utf8');

    // Direct reply to a newly spotted peer
    if (targetAddress) {
      this.safeSend(socket, buffer, targetPort ?? this.discoveryPort, targetAddress);
      return;
    }

    // 1. Multicast on every active interface (ensures hotspot & Wi-Fi both get announced)
    for (const iface of this.cachedInterfaces) {
      try {
        socket.setMulticastInterface(iface.address);
      } catch {
        // Continue sending even if OS rejects interface hint
      }
      this.safeSend(socket, buffer, this.discoveryPort, this.multicastGroup);
      // 2. Directed subnet broadcast fallback (e.g. 192.168.1.255, 192.168.137.255)
      this.safeSend(socket, buffer, this.discoveryPort, iface.broadcast);
    }

    // 3. Limited broadcast fallback if no specific interface or router requires it
    if (!this.options.includeLoopbackForTests) {
      this.safeSend(socket, buffer, this.discoveryPort, '255.255.255.255');
    }
  }

  private refreshInterfacesAndMembership(): void {
    const socket = this.socket;
    if (!socket) return;

    this.cachedInterfaces = this.options.getInterfaces
      ? this.options.getInterfaces()
      : listActiveIpv4Interfaces(Boolean(this.options.includeLoopbackForTests));

    const currentAddresses = new Set(this.cachedInterfaces.map((i) => i.address));

    for (const addr of Array.from(this.joinedInterfaces)) {
      if (!currentAddresses.has(addr)) {
        try {
          socket.dropMembership(this.multicastGroup, addr);
        } catch {
          // Interface already gone
        }
        this.joinedInterfaces.delete(addr);
      }
    }

    for (const iface of this.cachedInterfaces) {
      if (this.joinedInterfaces.has(iface.address)) continue;
      try {
        socket.addMembership(this.multicastGroup, iface.address);
        this.joinedInterfaces.add(iface.address);
      } catch {
        // Hotspot or virtual interface may still work via directed subnet broadcast
      }
    }
  }

  private safeSend(
    socket: dgram.Socket,
    buffer: Buffer,
    port: number,
    address: string
  ): void {
    try {
      socket.send(buffer, 0, buffer.length, port, address, () => {
        // Ignore transient ENETUNREACH / EHOSTUNREACH on inactive adapters
      });
    } catch {
      // Ignore synchronous send error
    }
  }

  private handleIncomingPacket(msg: Buffer, rinfo: dgram.RemoteInfo): void {
    if (msg.length === 0 || msg.length > MAX_PACKET_BYTES) return;

    let raw: unknown;
    try {
      raw = JSON.parse(msg.toString('utf8'));
    } catch {
      return;
    }

    const parsed = DiscoveryPacketSchema.safeParse(raw);
    if (!parsed.success) return;

    const packet = parsed.data;
    const identity = this.options.getIdentity();

    // Always ignore our own announcements
    if (packet.id === identity.id) return;

    const now = Date.now();
    const senderIp = rinfo.address; // Derive IP from UDP socket, never from packet body
    const existing = this.peers.get(packet.id);
    const isNew = !existing;
    const changed =
      !existing ||
      existing.device.name !== packet.name ||
      existing.device.type !== packet.type ||
      existing.device.ip !== senderIp ||
      existing.device.port !== packet.port ||
      !existing.device.online;

    const nextDevice: PeerDevice = {
      id: packet.id,
      name: packet.name,
      type: packet.type,
      os: existing?.device.os ?? 'Local network',
      ip: senderIp,
      port: packet.port,
      online: true,
      lastSeenMs: 0,
      source: existing?.device.source === 'qr' ? 'qr' : 'multicast',
      version: packet.version,
    };

    const lastReplySentAtMs = existing?.lastReplySentAtMs ?? 0;
    this.peers.set(packet.id, {
      device: nextDevice,
      lastSeenAtMs: now,
      lastReplySentAtMs,
    });

    if (isNew || changed) {
      this.emitSnapshot();
    }

    // Immediately reply to newly discovered devices (cooldown avoids ping-pong loops)
    if (isNew && now - lastReplySentAtMs >= REPLY_COOLDOWN_MS) {
      const tracked = this.peers.get(packet.id);
      if (tracked) tracked.lastReplySentAtMs = now;
      this.announce(senderIp, this.discoveryPort);
    }
  }

  private pruneStalePeers(): void {
    const now = Date.now();
    let changed = false;

    for (const [, tracked] of this.peers) {
      // Keep manually added peers online even if UDP multicast is blocked on the router;
      // sending to them probes the real HTTP endpoint directly.
      if (tracked.device.source === 'manual') continue;

      if (tracked.device.online && now - tracked.lastSeenAtMs > this.deviceTimeoutMs) {
        tracked.device = { ...tracked.device, online: false };
        changed = true;
      }
    }

    if (changed) {
      this.emitSnapshot();
    }
  }

  private emitSnapshot(): void {
    this.options.onDevicesUpdated(this.getDevices());
  }
}
