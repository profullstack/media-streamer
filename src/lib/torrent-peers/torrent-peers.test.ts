import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RentalHost } from '@/lib/seedbox/rental/hosts';
import type { TorlinkTorrent } from '@/lib/seedbox/rental/torlink';
import { announce, bdecode, compactPeers, peersFromAnswer } from './announce';
import { clientFromPeerId, probePeer, progressOf } from './probe';
import { findPeers, maskAddress, withoutAddresses, type PeerDeps } from './service';

const HASH = 'ab'.repeat(20);

describe('reading a tracker answer', () => {
  it('reads compact IPv4 and IPv6 peers', () => {
    const four = Buffer.from([9, 8, 7, 6, 0x1a, 0xe1]);
    const six = Buffer.concat([Buffer.from('26064700000000000000000000000001', 'hex'), Buffer.from([0, 80])]);
    const body = Buffer.concat([Buffer.from('d8:intervali60e5:peers6:'), four, Buffer.from('6:peers618:'), six, Buffer.from('e')]);
    expect(peersFromAnswer(body)).toEqual([
      { ip: '9.8.7.6', port: 6881 },
      { ip: '2606:4700:0:0:0:0:0:1', port: 80 },
    ]);
    expect(compactPeers(four.subarray(0, 5), 4)).toEqual([]);
  });

  it('reads the dictionary form', () => {
    expect(peersFromAnswer(Buffer.from('d5:peersld2:ip7:9.8.7.64:porti5eeee'))).toEqual([{ ip: '9.8.7.6', port: 5 }]);
  });

  it('is null for a refusal and for garbage', () => {
    expect(peersFromAnswer(Buffer.from('d14:failure reason2:noe'))).toBeNull();
    expect(peersFromAnswer(Buffer.from('<html>'))).toBeNull();
    expect(() => bdecode(Buffer.from('d5:peers99:x'))).toThrow();
    expect(() => bdecode(Buffer.from('l'.repeat(1000)))).toThrow();
  });

  it('never contacts a private address named by a magnet', async () => {
    const server = net.createServer(() => {
      throw new Error('contacted');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;
    expect(await announce(`http://127.0.0.1:${port}/announce`, HASH, 500)).toBeNull();
    expect(await announce(`http://localhost:${port}/announce`, HASH, 500)).toBeNull();
    expect(await announce(`udp://127.0.0.1:${port}`, HASH, 500)).toBeNull();
    expect(await announce('file:///etc/passwd', HASH, 500)).toBeNull();
    server.close();
  });
});

describe('asking a peer', () => {
  const servers: net.Server[] = [];
  afterEach(() => servers.splice(0).forEach((server) => server.close()));

  async function peer(answer: (socket: net.Socket) => void): Promise<{ ip: string; port: number }> {
    const server = net.createServer((socket) => {
      socket.on('error', () => undefined);
      socket.once('data', () => answer(socket));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { ip: '127.0.0.1', port: (server.address() as net.AddressInfo).port };
  }
  const hello = (hash: string, id: string): Buffer =>
    Buffer.concat([Buffer.from('\x13BitTorrent protocol', 'latin1'), Buffer.alloc(8), Buffer.from(hash, 'hex'), Buffer.from(id.padEnd(20, 'x'))]);
  const message = (id: number, body: Buffer): Buffer => {
    const head = Buffer.alloc(5);
    head.writeUInt32BE(body.length + 1, 0);
    head[4] = id;
    return Buffer.concat([head, body]);
  };

  it('reads what it has and what it runs, however the bytes arrive', async () => {
    const target = await peer((socket) => {
      const bytes = Buffer.concat([
        hello(HASH, '-qB4650-'),
        message(20, Buffer.concat([Buffer.from([0]), Buffer.from('d1:v18:qBittorrent/4.6.5\ne')])),
        message(5, Buffer.from([0b11110000])),
        message(4, Buffer.from([0, 0, 0, 4])),
      ]);
      socket.write(bytes.subarray(0, 50));
      setTimeout(() => socket.write(bytes.subarray(50)), 20);
    });
    expect(await probePeer(target, HASH, 5)).toEqual({ client: 'qBittorrent/4.6.5', progress: 100 });
  });

  it('is null for another torrent or no answer', async () => {
    expect(await probePeer(await peer((socket) => socket.write(hello('cd'.repeat(20), '-TR4000-'))), HASH, 5)).toBeNull();
    expect(await probePeer(await peer((socket) => socket.destroy()), HASH, 5)).toBeNull();
  });

  it('does not invent progress for a peer that never said', async () => {
    const target = await peer((socket) => socket.end(hello(HASH, '-TR4060-')));
    expect(await probePeer(target, HASH, 5)).toEqual({ client: 'Transmission 4.0.6', progress: null });
  });

  it('keeps 100 for a peer with every piece', () => {
    expect(progressOf(Buffer.alloc(125, 0xff), new Set(), 1000)).toBe(100);
    const almost = Buffer.alloc(125, 0xff);
    almost[0] = 0x7f;
    expect(progressOf(almost, new Set(), 1000)).toBe(99);
    expect(clientFromPeerId(Buffer.from('M7-9-2--abcdefghijkl'))).toBeNull();
  });
});

describe('findPeers', () => {
  const host = (slug: string, peerIp: string): RentalHost => ({
    id: slug, slug, label: 'x', region: 'Vienna, AT', priceUsdPerGb: 1, capacityGb: 1, freeGb: 1,
    addApiUrlEnv: null, filesUrlEnv: null, addTokenEnv: null, filesTokenEnv: null, peerIp, active: true,
  });
  const torrent = (over: Partial<TorlinkTorrent>): TorlinkTorrent => ({
    infohash: HASH, name: 'x', status: 'seeding', progress: 100, peers: 3, speed: 0, complete: true, ...over,
  });
  const boxes: Record<string, { torrent: TorlinkTorrent | null | 'down'; port: number }> = {
    a: { torrent: torrent({ seedTimeMs: 0, uploaded: 9 }), port: 51423 },
    b: { torrent: torrent({ complete: false, status: 'downloading', progress: 41.7, speed: 5 }), port: 51421 },
    c: { torrent: 'down', port: 0 },
  };
  const deps = (over: Partial<PeerDeps> = {}): PeerDeps => ({
    // a and b share one address behind the relay.
    hosts: async () => [host('a', '5.5.5.5'), host('b', '5.5.5.5'), host('c', '6.6.6.6')],
    box: (one) => {
      const box = boxes[one.slug]!;
      return {
        status: async () => (box.torrent === 'down' ? null : new Map(box.torrent ? [[HASH, box.torrent]] : [])),
        network: async () => (box.torrent === 'down' ? null : { peerPort: box.port }),
      };
    },
    ourTorrent: async () => true,
    announce: async () => [
      { ip: '5.5.5.5', port: 51423 },
      { ip: '5.5.5.5', port: 6881 },
      { ip: '6.6.6.6', port: 1000 },
      { ip: '7.7.7.7', port: 2000 },
      { ip: '7.7.7.7', port: 2000 },
      { ip: '10.0.0.1', port: 22 },
      { ip: '8.8.8.8', port: 0 },
    ],
    probe: async (peer) => (peer.ip === '7.7.7.7' ? { client: 'Transmission 4', progress: 12 } : null),
    hostname: async () => 'host.example',
    isPublic: (ip) => !ip.startsWith('10.'),
    now: () => new Date(0),
    ...over,
  });
  const target = { infohash: HASH.toUpperCase(), pieces: 10, trackers: ['http://t/announce'] };

  it('names our boxes, tells two on one address apart, and lists the rest once', async () => {
    const report = await findPeers(target, deps());
    expect(report.peers.map((peer) => [peer.name, peer.role, peer.ours, peer.address, peer.progress])).toEqual([
      ['a', 'seeder', true, '5.5.5.5:51423', 100],
      ['b', 'leecher', true, '5.5.5.5:51421', 41],
      ['One of our addresses', 'unknown', true, '6.6.6.6:1000', null],
      [null, 'leecher', false, '7.7.7.7:2000', 12],
    ]);
    expect(report.peers[0]?.seedUntil).toBe('never');
    expect(report.boxesDown).toEqual(['c']);
  });

  it('does not touch the swarm of a torrent that is not ours to seed', async () => {
    const asked = vi.fn();
    const report = await findPeers(target, deps({ ourTorrent: async () => false, announce: asked, probe: asked }));
    expect(asked).not.toHaveBeenCalled();
    expect(report.swarmAsked).toBe(false);
    expect(report.peers).toHaveLength(2);
  });

  it('gives a member no full address, box name or hostname', async () => {
    const text = JSON.stringify(withoutAddresses(await findPeers(target, deps())));
    expect(text).not.toMatch(/5\.5\.5\.5|6\.6\.6\.6|7\.7\.7\.7|51423|host\.example|"a"/);
    expect(text).toContain('7.7.…');
    expect(maskAddress('[2606:4700:0:0:0:0:0:1]:80')).toBe('2606:4700:…');
  });
});
