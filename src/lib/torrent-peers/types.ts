/** What /api/torrents/:id/peers answers. Shared with the page, so nothing server-only here. */

/** `unknown`: a tracker lists it, but it did not answer us, or it has stopped seeding. */
export type PeerRole = 'seeder' | 'leecher' | 'unknown';

export interface Peer {
  /** Stable within one answer. */
  key: string;
  role: PeerRole;
  /** One of our own seedboxes. */
  ours: boolean;
  /** Our box's name, or null for somebody else's client. */
  name: string | null;
  /** Where our box is. Not guessed for other peers. */
  region: string | null;
  /** Shortened for anybody who is not an admin; null when not known. */
  address: string | null;
  hostname: string | null;
  client: string | null;
  /** 0 to 100, or null when the peer did not say. */
  progress: number | null;
  /** The rest only our own boxes can tell us. */
  connections: number | null;
  downloadSpeed: number | null;
  uploaded: number | null;
  /** ISO time, 'never', or null when the box did not say. */
  seedUntil: string | null;
  note: string | null;
}

export interface PeerReport {
  fetchedAt: string;
  peers: Peer[];
  /** Our boxes that did not answer, by name. */
  boxesDown: string[];
  /** False when we only asked our own boxes: this is not a torrent we seed ourselves. */
  swarmAsked: boolean;
  trackersAsked: number;
  trackersAnswered: number;
  /** Peers listed by trackers beyond the number we contact. */
  notShown: number;
}
