/**
 * What a peer says about itself. Connect like any other client, shake hands, and read the
 * two things every client volunteers: which pieces it has, and what software it is.
 * Nothing is requested, so nothing is downloaded.
 *
 * A client that accepts only encrypted connections hangs up, and one behind a closed port
 * cannot be reached; both come back as null.
 */
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import { bdecode, type Endpoint } from './announce';

const PROTOCOL = Buffer.from('\x13BitTorrent protocol', 'latin1');
/** A bitfield for two million pieces. Longer is nonsense. */
const MAX_MESSAGE = 256 * 1024;
/** How long to listen on after the bitfield, for the client name and pieces announced one by one. */
const LINGER_MS = 700;

export interface Probe {
  client: string | null;
  /** 0 to 100, or null when it never said which pieces it has. */
  progress: number | null;
}

const CLIENTS: Record<string, string> = {
  AZ: 'Vuze', BC: 'BitComet', BI: 'BiglyBT', BT: 'BitTorrent', DE: 'Deluge', FD: 'Free Download Manager', KT: 'KTorrent',
  LT: 'libtorrent', lt: 'rTorrent', qB: 'qBittorrent', TR: 'Transmission', UT: 'uTorrent', UM: 'uTorrent Mac', UW: 'uTorrent Web',
  WD: 'WebTorrent Desktop', WW: 'WebTorrent', XL: 'Xunlei', TL: 'Tribler', FL: 'Folx', AG: 'Ares', BW: 'BitWombat', SD: 'Xunlei',
};

/** Text from a stranger, made safe to show: printable, and short. */
function clean(text: string): string | null {
  const out = text.replace(/[^\p{L}\p{N}\p{P}\p{S} ]/gu, '').trim().slice(0, 60);
  return out || null;
}

/** The client named by the usual `-XX1234-` peer id, or null. */
export function clientFromPeerId(id: Buffer): string | null {
  const match = /^-([A-Za-z]{2})([0-9A-Za-z]{4})-/.exec(id.toString('latin1', 0, 8));
  if (!match) return null;
  const name = CLIENTS[match[1] as string] ?? match[1];
  const version = [...(match[2] as string)].map((digit) => parseInt(digit, 36)).join('.').replace(/(\.0)+$/, '');
  return `${name} ${version}`;
}

export function progressOf(bitfield: Buffer, extra: Set<number>, pieces: number): number {
  if (pieces <= 0) return 0;
  let have = 0;
  for (let piece = 0; piece < pieces; piece += 1) {
    if ((bitfield[piece >> 3] ?? 0) & (0x80 >> (piece & 7)) || extra.has(piece)) have += 1;
  }
  // 100 is kept for a peer that has every piece.
  return have === pieces ? 100 : Math.min(99, Math.floor((have / pieces) * 100));
}

/** Null when it did not answer as a BitTorrent peer for this torrent. Never throws. */
export function probePeer(peer: Endpoint, infohash: string, pieces: number, timeoutMs = 5000): Promise<Probe | null> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: peer.ip, port: peer.port });
    let buffered: Buffer = Buffer.alloc(0);
    let shaken = false;
    let client: string | null = null;
    let bitfield: Buffer | null = null;
    const extra = new Set<number>();
    let linger: ReturnType<typeof setTimeout> | null = null;
    let settled = false;

    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (linger) clearTimeout(linger);
      socket.destroy();
      if (!shaken) return resolve(null);
      const said = bitfield !== null || extra.size > 0;
      resolve({ client, progress: said && pieces > 0 ? progressOf(bitfield ?? Buffer.alloc(0), extra, pieces) : null });
    };
    const timer = setTimeout(finish, timeoutMs);

    socket.on('connect', () => {
      const reserved = Buffer.alloc(8);
      reserved[5] = 0x10; // the extension protocol, which is where a client gives its name
      socket.write(Buffer.concat([PROTOCOL, reserved, Buffer.from(infohash, 'hex'), Buffer.from('-BT0100-'), randomBytes(12)]));
    });
    socket.on('error', finish);
    socket.on('close', finish);

    const handle = (id: number, body: Buffer): void => {
      if (id === 5) {
        bitfield = body;
        linger ??= setTimeout(finish, LINGER_MS);
      } else if (id === 4 && body.length === 4) {
        const piece = body.readUInt32BE(0);
        if (piece < pieces) extra.add(piece);
      } else if (id === 20 && body[0] === 0) {
        try {
          const hello = bdecode(body.subarray(1));
          const name = hello instanceof Map ? hello.get('v') : null;
          if (Buffer.isBuffer(name)) client = clean(name.toString('utf8')) ?? client;
        } catch {
          // Not worth losing the rest of the answer over.
        }
      }
    };

    socket.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (!shaken) {
        if (buffered.length < 68) return;
        if (!buffered.subarray(0, 20).equals(PROTOCOL) || buffered.toString('hex', 28, 48) !== infohash) return finish();
        shaken = true;
        client = clientFromPeerId(buffered.subarray(48, 68));
        // Nearly every client wants to hear what the other side can do before it says so.
        const hello = Buffer.from('d1:mdee', 'latin1');
        const head = Buffer.alloc(6);
        head.writeUInt32BE(hello.length + 2, 0);
        head[4] = 20;
        socket.write(Buffer.concat([head, hello]));
        buffered = buffered.subarray(68);
      }
      while (!settled && buffered.length >= 4) {
        const length = buffered.readUInt32BE(0);
        if (length > MAX_MESSAGE) return finish();
        if (buffered.length < 4 + length) return;
        if (length > 0) handle(buffered[4] as number, Buffer.from(buffered.subarray(5, 4 + length)));
        buffered = buffered.subarray(4 + length);
      }
    });
  });
}
