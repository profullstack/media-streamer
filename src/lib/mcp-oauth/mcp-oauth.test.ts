import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  authorizationServerMetadata, checkAuthorize, decideDevice, DEVICE_CLIENT, exchangeCode, exchangeDeviceCode, issueCode, protectedResourceMetadata,
  refreshTokens, registerClient, resolveAccessToken, revokeToken, startDevice,
} from './index';
import { legallyServed } from '@/lib/legal-mode';
import { stillServed } from '@/lib/site-offline';

type Row = Record<string, unknown>;

/** Just enough of supabase-js over arrays: filters, conditional update, insert, delete. */
function fakeDb() {
  const tables: Record<string, Row[]> = { mcp_oauth_clients: [{ client_id: DEVICE_CLIENT, client_name: 'cli', redirect_uris: ['https://bittorrented.com/oauth/device'] }] };
  let next = 0;
  const from = (name: string) => {
    const rows = (tables[name] ??= []);
    const tests: ((row: Row) => boolean)[] = [];
    let change: Row | null = null;
    let remove = false;
    const settle = (): Row[] => {
      const hit = rows.filter((row) => tests.every((test) => test(row)));
      if (change) for (const row of hit) Object.assign(row, change);
      if (remove) for (const row of hit) rows.splice(rows.indexOf(row), 1);
      return hit;
    };
    const q = {
      select: () => q, order: () => q,
      eq: (k: string, v: unknown) => (tests.push((r) => r[k] === v), q),
      is: (k: string, v: unknown) => (tests.push((r) => (r[k] ?? null) === v), q),
      gt: (k: string, v: string) => (tests.push((r) => String(r[k]) > v), q),
      lt: (k: string, v: string) => (tests.push((r) => String(r[k]) < v), q),
      update: (row: Row) => ((change = row), q),
      delete: () => ((remove = true), q),
      insert: async (row: Row) => (rows.push({ id: `id-${(next += 1)}`, status: 'pending', ...row }), { error: null }),
      maybeSingle: async () => ({ data: settle()[0] ?? null, error: null }),
      then: (done: (v: unknown) => unknown) => Promise.resolve({ data: settle(), error: null }).then(done),
    };
    return q;
  };
  return { db: { from } as never, tables };
}

const verifier = 'v'.repeat(50);
const challenge = createHash('sha256').update(verifier).digest('base64url');
const back = 'https://chatgpt.com/connector_platform_oauth_redirect';

async function signIn(db: never) {
  const client = await registerClient(db, { client_name: 'ChatGPT', redirect_uris: [back], token_endpoint_auth_method: 'client_secret_basic' });
  const ask = { response_type: 'code', client_id: client.client_id, redirect_uri: back, code_challenge: challenge, code_challenge_method: 'S256', state: 's1', scope: 'mcp offline_access', resource: 'https://bittorrented.com/mcp' };
  const check = await checkAuthorize(db, ask);
  if (!check.ok) throw new Error('refused');
  const url = new URL(await issueCode(db, check, 'user-1'));
  return { client, ask, url, code: url.searchParams.get('code') as string };
}

describe('signing ChatGPT in', () => {
  it('advertises what ChatGPT needs', () => {
    expect(protectedResourceMetadata().resource).toBe('https://bittorrented.com/mcp');
    const server = authorizationServerMetadata();
    expect(server.code_challenge_methods_supported).toEqual(['S256']);
    expect(server.authorization_response_iss_parameter_supported).toBe(true);
    expect(server.issuer).toBe(protectedResourceMetadata().authorization_servers[0]);
  });

  it('gives a code once, for the right verifier, and rotates the refresh token', async () => {
    const { db } = fakeDb();
    const { client, url, code } = await signIn(db);
    expect(client.token_endpoint_auth_method).toBe('none');
    expect([url.searchParams.get('state'), url.searchParams.get('iss')]).toEqual(['s1', 'https://bittorrented.com']);
    const grant = { code, redirect_uri: back, client_id: client.client_id, code_verifier: verifier };
    const tokens = await exchangeCode(db, grant);
    expect(tokens.scope).toBe('mcp');
    await expect(exchangeCode(db, grant)).rejects.toThrow(/already used/);
    expect(await resolveAccessToken(db, `Bearer ${tokens.access_token}`)).toBe('user-1');
    expect(await resolveAccessToken(db, `Bearer ${tokens.refresh_token}`)).toBeNull();
    const second = await refreshTokens(db, { refresh_token: tokens.refresh_token });
    await expect(refreshTokens(db, { refresh_token: tokens.refresh_token })).rejects.toThrow(/invalid/);
    expect(await resolveAccessToken(db, `Bearer ${tokens.access_token}`)).toBeNull();
    await revokeToken(db, second.refresh_token);
    expect(await resolveAccessToken(db, `Bearer ${second.access_token}`)).toBeNull();
  });

  it('refuses a wrong verifier, a stranger’s redirect and a request without PKCE', async () => {
    const { db } = fakeDb();
    const { ask, code } = await signIn(db);
    await expect(exchangeCode(db, { code, redirect_uri: back, code_verifier: 'w'.repeat(50) })).rejects.toThrow(/code_verifier/);
    expect(await checkAuthorize(db, { ...ask, redirect_uri: 'https://evil.example/' })).toMatchObject({ ok: false, error: 'invalid_request' });
    expect(await checkAuthorize(db, { ...ask, client_id: DEVICE_CLIENT, redirect_uri: undefined })).toMatchObject({ ok: false, error: 'invalid_client' });
    expect(await checkAuthorize(db, { ...ask, code_challenge: undefined })).toMatchObject({ ok: false, redirect: expect.stringContaining('error=invalid_request') });
    expect(await checkAuthorize(db, { ...ask, resource: 'https://other.example/mcp' })).toMatchObject({ ok: false, redirect: expect.stringContaining('invalid_target') });
    await expect(registerClient(db, { redirect_uris: ['http://evil.example/cb'] })).rejects.toThrow(/Not allowed/);
  });

  it('signs a terminal in only after its code is approved, once', async () => {
    const { db } = fakeDb();
    const device = await startDevice(db, DEVICE_CLIENT);
    const poll = { client_id: DEVICE_CLIENT, device_code: device.device_code };
    await expect(exchangeDeviceCode(db, poll)).rejects.toMatchObject({ code: 'authorization_pending' });
    expect(await decideDevice(db, 'BBBB-BBBB', 'user-1', true)).toBe(false);
    expect(await decideDevice(db, device.user_code, 'user-1', true)).toBe(true);
    const tokens = await exchangeDeviceCode(db, poll);
    expect(await resolveAccessToken(db, `Bearer ${tokens.access_token}`)).toBe('user-1');
    await expect(exchangeDeviceCode(db, poll)).rejects.toMatchObject({ code: 'invalid_grant' });
    const other = await startDevice(db, DEVICE_CLIENT);
    await decideDevice(db, other.user_code, 'user-1', false);
    await expect(exchangeDeviceCode(db, { client_id: DEVICE_CLIENT, device_code: other.device_code })).rejects.toMatchObject({ code: 'access_denied' });
  });

  it('is reachable through the site’s own gates', () => {
    for (const path of ['/mcp', '/mcp/files', '/oauth/token', '/oauth/authorize', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server']) {
      expect(stillServed(path), path).toBe(true);
      expect(legallyServed(path), path).toBe(true);
    }
    expect(stillServed('/mcpx')).toBe(false);
  });
});
