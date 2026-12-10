// 本机局域网地址与 UDP 设备发现。无本地库时 daemon 不会启动，启动页仍须能发现设备。
import dgram from 'node:dgram';
import os from 'node:os';
import type { LanPeer } from './ipc-contract';

const DISCOVERY_PORT = 27374;
const DISCOVERY_TIMEOUT_MS = 900;

export function lanAddresses(): string[] {
  const addresses: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list ?? []) {
      // 运行时 Node 18+ family 为数字 4/6（@types/node 声明为字符串字面量联合，与实际运行值不符）
      const family = item.family as unknown as string | number;
      if ((family === 4 || family === 'IPv4') && !item.internal) addresses.push(item.address);
    }
  }
  return addresses;
}

interface DiscoveryMessage {
  hawk?: number;
  op?: string;
  id?: string;
  name?: string;
  library_name?: string;
  peer_port?: number;
  target_library_id?: string;
}

function ipv4Parts(value: string): number[] | null {
  const parts = value.split('.').map(Number);
  return parts.length === 4 && parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) ? parts : null;
}

/** 与 daemon 的发现协议一致：全网广播 + 每张 IPv4 网卡的定向广播。 */
function broadcastAddresses(): string[] {
  const addresses = new Set(['255.255.255.255']);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list ?? []) {
      const family = item.family as unknown as string | number;
      if ((family !== 4 && family !== 'IPv4') || item.internal) {
        continue;
      }
      const ip = ipv4Parts(item.address);
      const mask = ipv4Parts(item.netmask);
      if (!ip || !mask) {
        continue;
      }
      addresses.add(ip.map((part, index) => part | (~mask[index] & 0xff)).join('.'));
    }
  }
  return [...addresses];
}

/** 不依赖本机 daemon 的一次性 UDP probe；只处理公告元数据，不把发现结果当授权凭证。 */
export function discoverLanPeers(timeoutMs = DISCOVERY_TIMEOUT_MS): Promise<LanPeer[]> {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    const peers = new Map<string, LanPeer>();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let finished = false;

    const finish = (error?: Error): void => {
      if (finished) {
        return;
      }
      finished = true;
      if (timer) {
        clearTimeout(timer);
      }
      socket.removeAllListeners();
      try {
        socket.close();
      } catch {
        // 绑定失败时 socket 尚未运行，无需额外处理。
      }
      if (error) {
        reject(error);
      } else {
        resolve([...peers.values()].sort((a, b) => a.name.localeCompare(b.name)));
      }
    };

    socket.once('error', (error) => finish(error));
    socket.on('message', (data, from) => {
      let message: DiscoveryMessage;
      try {
        message = JSON.parse(data.toString('utf8')) as DiscoveryMessage;
      } catch {
        return;
      }
      if (
        message.hawk !== 1 ||
        message.op !== 'announce' ||
        typeof message.id !== 'string' ||
        !message.id ||
        !Number.isInteger(message.peer_port) ||
        (message.peer_port ?? 0) < 1 ||
        (message.peer_port ?? 0) > 65535
      ) {
        return;
      }
      peers.set(message.id, {
        id: message.id,
        name: typeof message.name === 'string' && message.name ? message.name : 'hawk 设备',
        library_name: typeof message.library_name === 'string' ? message.library_name : '',
        url: `http://${from.address}:${message.peer_port}`,
        requires_pairing: true,
        target_library_id: typeof message.target_library_id === 'string' ? message.target_library_id : '',
      });
    });

    socket.bind(0, () => {
      try {
        socket.setBroadcast(true);
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      const probe = Buffer.from(JSON.stringify({ hawk: 1, op: 'probe' }));
      for (const address of broadcastAddresses()) {
        // 单个网卡不可达不应中断其他网卡的探测。
        socket.send(probe, DISCOVERY_PORT, address, () => {});
      }
      timer = setTimeout(() => finish(), timeoutMs);
    });
  });
}
