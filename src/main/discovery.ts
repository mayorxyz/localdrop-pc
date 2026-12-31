import dgram from 'node:dgram';
import os from 'node:os';
import {
  ANNOUNCE_INTERVAL_MS,
  APP_ID,
  DEVICE_TIMEOUT_MS,
  DISCOVERY_MULTICAST_GROUP,
  DISCOVERY_PORT,
  DiscoveryPacketSchema,
  PROTOCOL_VERSION,
  toWireDeviceType,
  fromWireDeviceType,
  type DeviceType,
  type DiscoveryPacket,
  type DiscoveryStatus,
  type PeerDevice,
} from '../shared/protocol';

const MAX_PACKET_BYTES = 2048;
const PRUNE_INTERVAL_MS = 1_000;
const INTERFACE_REFRESH_MS = 10_000;

export interface ActiveInterface {
  name: string;
  address: string;
  netmask: string;
  broadcast: string;
}

export interface DiscoveryServiceOptions {
  getIdentity: () => { id: string; name: string; type: DeviceType; port: number };
  onDevicesUpdated: (devices: PeerDevice[]) => void;
  onPeerSeen?: (peer: PeerDevice) => void;
  onStatusChange?: (status: DiscoveryStatus) => void;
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
 * and mobile hotspot adapters (e.g. Windows 192.168.137.x or Android 192.168.43.x).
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
 * Exact localdrop LAN peer discovery:
 *  - UDP port 45454
 *  - Every 2s sends JSON to multicast 224.0.0.167 AND each active interface's broadcast address:
 *    {"app":"droplink","v":1,"id":"<uuid>","name":"<device name>","type":"pc|mobile","port":45455}
 *  - Listens on the same port, ignores own id, takes the IP from the UDP packet (rinfo.address)
 *  - Replies directly to the sender with the same JSON plus "reply":true
 *  - Never answers a reply (prevents ping-pong loops)
 *  - Shows devices instantly; REMOVES them after 6s of silence
 *  - Emits clear DiscoveryStatus error if binding or discovery fails
 */
export class LocalDropDiscovery {
  private socket: dgram.Socket | null = null;
  private announceTimer: NodeJS.Timeout | null = null;
  private pruneTimer: NodeJS.Timeout | null = null;
  private ifaceTimer: NodeJS.Timeout | null = null;

  private readonly peers = new Map<string, TrackedPeer>();
  private readonly joinedInterfaces = new Set<string>();
  private cachedInterfaces: ActiveInterface[] = [];
  private status: DiscoveryStatus;

  private readonly multicastGroup: string;
  private readonly discoveryPort: number;
  private readonly announceIntervalMs: number;
  private readonly deviceTimeoutMs: number;

  constructor(private readonly options: DiscoveryServiceOptions) {
    this.multicastGroup = options.multicastGroup ?? DISCOVERY_MULTICAST_GROUP;
    this.discoveryPort = options.discoveryPort ?? DISCOVERY_PORT;
    this.announceIntervalMs = options.announceIntervalMs ?? ANNOUNCE_INTERVAL_MS;
    this.deviceTimeoutMs = options.deviceTimeoutMs ?? DEVICE_TIMEOUT_MS;
    this.status = {
      active: false,
      port: this.discoveryPort,
      multicastGroup: this.multicastGroup,
      interfaceCount: 0,
    };
  }

  getStatus(): DiscoveryStatus {
    return { ...this.status };
  }

  async start(): Promise<DiscoveryStatus> {
    if (this.socket) return this.getStatus();

    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.socket = socket;

    socket.on('message', (msg, rinfo) => {
      this.handleIncomingPacket(msg, rinfo);
    });

    socket.on('error', (err) => {
      const message =
        err instanceof Error
          ? `LAN discovery error on UDP ${this.discoveryPort}: ${err.message}`
          : `LAN discovery error on UDP ${this.discoveryPort}.`;
      this.updateStatus({ active: false, error: message });
    });

    try {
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
    } catch (err) {
      this.socket = null;
      try {
        socket.close();
      } catch {
        // Ignore close error
      }
      const code = (err as NodeJS.ErrnoException)?.code;
      const friendly =
        code === 'EADDRINUSE'
          ? `UDP port ${this.discoveryPort} is already in use by another app. Close it and restart discovery.`
          : code === 'EACCES'
            ? `UDP port ${this.discoveryPort} is already in use or blocked by permissions. Close any other copy of localdrop and check Windows Firewall permissions.`
            : err instanceof Error
              ? `Could not start LAN discovery on UDP ${this.discoveryPort}: ${err.message}`
              : `Could not start LAN discovery on UDP ${this.discoveryPort}.`;
      this.updateStatus({ active: false, error: friendly });
      throw new Error(friendly);
    }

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

    if (this.cachedInterfaces.length === 0) {
      this.updateStatus({
        active: true,
        interfaceCount: 0,
        error: 'No active Wi-Fi, Ethernet, or hotspot network interface found.',
      });
    } else {
      this.updateStatus({
        active: true,
        interfaceCount: this.cachedInterfaces.length,
        error: undefined,
      });
    }

    // Announce immediately on launch
    this.announce();

    this.announceTimer = setInterval(() => {
      this.announce();
    }, this.announceIntervalMs);

    this.pruneTimer = setInterval(() => {
      this.pruneStalePeers();
    }, Math.min(PRUNE_INTERVAL_MS, Math.max(200, Math.floor(this.deviceTimeoutMs / 4))));

    this.ifaceTimer = setInterval(() => {
      const prevCount = this.cachedInterfaces.length;
      this.refreshInterfacesAndMembership();
      if (this.cachedInterfaces.length !== prevCount) {
        this.updateStatus({
          active: true,
          interfaceCount: this.cachedInterfaces.length,
          error:
            this.cachedInterfaces.length === 0
              ? 'No active Wi-Fi, Ethernet, or hotspot network interface found.'
              : undefined,
        });
      }
    }, INTERFACE_REFRESH_MS);

    return this.getStatus();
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
    this.updateStatus({ active: false, interfaceCount: 0, error: undefined });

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
   * Registers or refreshes a peer paired via QR code (/info or POST /hello).
   * Updates lastSeenAtMs so it also participates cleanly in presence tracking.
   */
  upsertQrDevice(device: PeerDevice): void {
    const identity = this.options.getIdentity();
    if (device.id === identity.id) return;
    const nextPeer: PeerDevice = { ...device, source: 'qr', online: true, lastSeenMs: 0 };
    this.peers.set(device.id, {
      device: nextPeer,
      lastSeenAtMs: Date.now(),
    });
    this.emitSnapshot();
    this.options.onPeerSeen?.(nextPeer);
  }

  /**
   * Sends a discovery announcement on multicast 224.0.0.167 AND each active interface's
   * broadcast address. When targetAddress is supplied, sends a direct unicast reply
   * with "reply": true.
   */
  announce(targetAddress?: string, targetPort?: number, isReply = false): void {
    const socket = this.socket;
    if (!socket) return;

    const identity = this.options.getIdentity();
    const packet: DiscoveryPacket = {
      app: APP_ID,
      v: PROTOCOL_VERSION,
      id: identity.id,
      name: identity.name,
      type: toWireDeviceType(identity.type),
      port: identity.port,
      ...(isReply ? { reply: true } : {}),
    };
    const buffer = Buffer.from(JSON.stringify(packet), 'utf8');

    // Direct unicast reply to sender
    if (targetAddress) {
      this.safeSend(socket, buffer, targetPort ?? this.discoveryPort, targetAddress);
      return;
    }

    // Send on every active interface: multicast + directed subnet broadcast
    for (const iface of this.cachedInterfaces) {
      try {
        socket.setMulticastInterface(iface.address);
      } catch {
        // Continue sending even if OS rejects interface hint
      }
      this.safeSend(socket, buffer, this.discoveryPort, this.multicastGroup);
      this.safeSend(socket, buffer, this.discoveryPort, iface.broadcast);
    }

    // Limited broadcast fallback for hotspots/routers when not running loopback tests
    if (!this.options.includeLoopbackForTests) {
      this.safeSend(socket, buffer, this.discoveryPort, '255.255.255.255');
    }
  }

  private updateStatus(partial: Partial<DiscoveryStatus>): void {
    this.status = {
      ...this.status,
      ...partial,
    };
    this.options.onStatusChange?.(this.getStatus());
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
    const senderIp = rinfo.address; // Derive IP from UDP packet, never from packet body
    const existing = this.peers.get(packet.id);
    const deviceType = fromWireDeviceType(packet.type);
    const changed =
      !existing ||
      existing.device.name !== packet.name ||
      existing.device.type !== deviceType ||
      existing.device.ip !== senderIp ||
      existing.device.port !== packet.port ||
      !existing.device.online;

    const nextDevice: PeerDevice = {
      id: packet.id,
      name: packet.name,
      type: deviceType,
      os: packet.type === 'mobile' ? 'Mobile' : 'PC',
      ip: senderIp,
      port: packet.port,
      online: true,
      lastSeenMs: 0,
      source: existing?.device.source === 'qr' ? 'qr' : 'lan',
      version: packet.v,
    };

    this.peers.set(packet.id, {
      device: nextDevice,
      lastSeenAtMs: now,
    });

    if (changed) {
      this.emitSnapshot();
    }
    this.options.onPeerSeen?.(nextDevice);

    // Reply directly to the sender with the same JSON plus "reply": true.
    // NEVER answer a reply.
    if (!packet.reply) {
      this.announce(senderIp, rinfo.port || this.discoveryPort, true);
    }
  }

  private pruneStalePeers(): void {
    const now = Date.now();
    let changed = false;

    for (const [id, tracked] of this.peers) {
      if (now - tracked.lastSeenAtMs > this.deviceTimeoutMs) {
        this.peers.delete(id);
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
