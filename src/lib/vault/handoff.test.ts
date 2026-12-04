import { afterEach, describe, expect, it } from 'vitest';
import { connect } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleHandoffRequest, startVaultHandoffSocket } from './handoff';
import { dataKeyFor, exportSessions, importSession, resetUnlockStoreForTests, unlockStore } from './unlock';

const A = '54bdc39e-3f11-4730-aea2-60153f01b219';
const B = '9815d28f-6141-4751-a5fe-eaba83f57c38';
const key = (n: number) => new Uint8Array(32).fill(n);

afterEach(() => resetUnlockStoreForTests());

describe('vault unlock handoff (2026-12-04: every restart locked every vault)', () => {
  it('exports every live unlock with its expiry, and forgets locked ones', () => {
    unlockStore().unlock(A, key(1), 3600);
    unlockStore().unlock(B, key(2), 7200);
    unlockStore().lock(B);
    const out = exportSessions();
    expect(out.map((s) => s.userId)).toEqual([A]);
    expect(Buffer.from(out[0].dek, 'base64')).toEqual(Buffer.from(key(1)));
    expect(out[0].expiresAt).toBeGreaterThan(Date.now() + 3500_000);
  });

  it('a restart then an import brings the unlock back with the ORIGINAL expiry, never extended', () => {
    unlockStore().unlock(A, key(7), 3600);
    const reply = handleHandoffRequest('{"op":"export"}');
    expect(reply.ok).toBe(true);
    const exported = (reply as { sessions: Array<{ expiresAt: number }> }).sessions;
    resetUnlockStoreForTests(); // the new container starts empty
    expect(dataKeyFor(A)).toBeNull();
    const imp = handleHandoffRequest(JSON.stringify({ op: 'import', sessions: exported }));
    expect(imp).toEqual({ ok: true, imported: 1, skipped: 0 });
    expect(Buffer.from(dataKeyFor(A)!)).toEqual(Buffer.from(key(7)));
    const after = Date.parse(unlockStore().status(A).expiresAt!);
    expect(after).toBeLessThanOrEqual(exported[0].expiresAt + 1000);
  });

  it('skips expired, nearly expired and malformed sessions', () => {
    const now = Date.now();
    expect(importSession(A, key(1), now + 30_000, now)).toBe(false); // under a minute left
    expect(importSession(A, key(1), now - 1, now)).toBe(false);
    expect(importSession('not-a-uuid', key(1), now + 3600_000, now)).toBe(false);
    expect(importSession(A, new Uint8Array(16), now + 3600_000, now)).toBe(false);
    expect(dataKeyFor(A)).toBeNull();
  });

  it('answers bad requests without throwing', () => {
    expect(handleHandoffRequest('nope')).toEqual({ ok: false, error: 'bad json' });
    expect(handleHandoffRequest('{"op":"import"}')).toEqual({ ok: false, error: 'sessions missing' });
    expect(handleHandoffRequest('{"op":"x"}')).toEqual({ ok: false, error: 'unknown op' });
  });

  it('serves export over a private unix socket', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bt-handoff-'));
    const sock = join(dir, 'priv', 'handoff.sock');
    unlockStore().unlock(A, key(3), 3600);
    const server = startVaultHandoffSocket(sock);
    expect(server).not.toBeNull();
    await new Promise((r) => server!.once('listening', r).listening && r(null));
    const reply = await new Promise<string>((resolve, reject) => {
      const c = connect(sock, () => c.write('{"op":"export"}\n'));
      let o = '';
      c.setEncoding('utf8');
      c.on('data', (d) => (o += d));
      c.on('end', () => resolve(o));
      c.on('error', reject);
    });
    expect(JSON.parse(reply).sessions[0].userId).toBe(A);
    server!.close();
    delete (globalThis as unknown as Record<symbol, unknown>)[Symbol.for('bittorrented.vault.handoffServer')];
    rmSync(dir, { recursive: true, force: true });
  });
});
