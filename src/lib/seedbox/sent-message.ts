/**
 * What to say after a send.
 *
 * With several seedboxes one is chosen for the owner, so the answer names it. A
 * torrent the account already has is not sent to a second box, and saying
 * "sent" for that would be wrong.
 *
 * A plain module, not part of a 'use client' file, so server code and tests can
 * import it too.
 */
export interface SentAnswer {
  message?: string;
  seedbox?: { id?: string; name: string | null };
  already?: boolean;
}

export function sentMessage(data: SentAnswer): string {
  const where = data.seedbox?.name?.trim();
  if (data.already) return where ? `Already on ${where}: not sent again` : 'Already on your seedbox: not sent again';
  const base = data.message ?? 'Sent to seedbox';
  return where ? `${base} (${where})` : base;
}
