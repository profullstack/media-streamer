import { describe, it, expect } from 'vitest';
import {
  hdtiltConfig,
  redirectUri,
  pkce,
  newPendingAuth,
  encodePending,
  decodePending,
  stateMatches,
  authorizeUrl,
  safeNext,
  expiryFrom,
  hdtiltSourceToUrl,
  CALLBACK_PATH,
} from './connect';

describe('hdtiltConfig', () => {
  it('defaults issuer, clientId and siteUrl', () => {
    const cfg = hdtiltConfig({} as NodeJS.ProcessEnv);
    expect(cfg).not.toBeNull();
    expect(cfg?.issuer).toBe('https://hdtilt.com');
    expect(cfg?.clientId).toBe('bittorrented-web');
    expect(cfg?.siteUrl).toBe('https://bittorrented.com');
  });

  it('is null when HDTILT_CONNECT=0', () => {
    expect(hdtiltConfig({ HDTILT_CONNECT: '0' } as unknown as NodeJS.ProcessEnv)).toBeNull();
  });

  it('honours env overrides and trims trailing slashes', () => {
    const cfg = hdtiltConfig({
      HDTILT_URL: 'https://hd.example/',
      HDTILT_CLIENT_ID: 'custom',
      NEXT_PUBLIC_APP_URL: 'https://site.example/',
    } as unknown as NodeJS.ProcessEnv);
    expect(cfg).toEqual({
      issuer: 'https://hd.example',
      clientId: 'custom',
      siteUrl: 'https://site.example',
    });
  });

  it('builds the redirect URI from the site URL', () => {
    const cfg = hdtiltConfig({} as NodeJS.ProcessEnv)!;
    expect(redirectUri(cfg)).toBe('https://bittorrented.com' + CALLBACK_PATH);
  });
});

describe('pkce + pending round-trip', () => {
  it('produces a verifier and an S256 challenge', () => {
    const { verifier, challenge } = pkce();
    expect(verifier.length).toBeGreaterThan(20);
    expect(challenge.length).toBeGreaterThan(20);
    expect(verifier).not.toBe(challenge);
  });

  it('encodes and decodes a pending auth (verifier + state + next)', () => {
    const p = newPendingAuth('/live-tv?x=1');
    const decoded = decodePending(encodePending(p));
    expect(decoded?.state).toBe(p.state);
    expect(decoded?.verifier).toBe(p.verifier);
    expect(decoded?.next).toBe('/live-tv?x=1');
  });

  it('decodePending returns null on garbage', () => {
    expect(decodePending(undefined)).toBeNull();
    expect(decodePending('not-base64url!!')).toBeNull();
  });
});

describe('safeNext', () => {
  it('keeps same-site paths and rejects the rest', () => {
    expect(safeNext('/live-tv')).toBe('/live-tv');
    expect(safeNext('https://evil.example')).toBe('/live-tv');
    expect(safeNext('//evil.example')).toBe('/live-tv');
    expect(safeNext('/\\evil')).toBe('/live-tv');
    expect(safeNext(42)).toBe('/live-tv');
  });
});

describe('stateMatches', () => {
  it('is true only for an exact match', () => {
    expect(stateMatches('abc', 'abc')).toBe(true);
    expect(stateMatches('abc', 'abd')).toBe(false);
    expect(stateMatches('abc', 'ab')).toBe(false);
    expect(stateMatches('abc', '')).toBe(false);
    expect(stateMatches(undefined, 'abc')).toBe(false);
  });
});

describe('authorizeUrl', () => {
  it('sets PKCE params and sends NO scope', () => {
    const cfg = hdtiltConfig({} as NodeJS.ProcessEnv)!;
    const p = newPendingAuth('/live-tv');
    const u = new URL(authorizeUrl(cfg, p));
    expect(u.origin + u.pathname).toBe('https://hdtilt.com/oauth/authorize');
    expect(u.searchParams.get('response_type')).toBe('code');
    expect(u.searchParams.get('client_id')).toBe('bittorrented-web');
    expect(u.searchParams.get('redirect_uri')).toBe('https://bittorrented.com' + CALLBACK_PATH);
    expect(u.searchParams.get('state')).toBe(p.state);
    expect(u.searchParams.get('code_challenge')).toBe(p.challenge);
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    expect(u.searchParams.has('scope')).toBe(false);
  });
});

describe('expiryFrom', () => {
  it('returns a future ms timestamp with a safety margin', () => {
    const before = Date.now();
    const exp = expiryFrom(3600);
    expect(exp).not.toBeNull();
    expect(exp!).toBeGreaterThan(before);
    // 3600s - 60s margin ~= 59 min ahead
    expect(exp!).toBeLessThanOrEqual(before + 3600_000);
  });

  it('returns null for a non-numeric input', () => {
    expect(expiryFrom(undefined)).toBeNull();
    expect(expiryFrom('abc')).toBeNull();
  });
});

describe('hdtiltSourceToUrl', () => {
  it('passes through a string source', () => {
    expect(hdtiltSourceToUrl('http://host/p.m3u')).toBe('http://host/p.m3u');
  });

  it('reads a { url } source', () => {
    expect(hdtiltSourceToUrl({ url: 'http://host/p.m3u' })).toBe('http://host/p.m3u');
  });

  it('builds a get.php m3u_plus URL from an Xtream login', () => {
    const url = hdtiltSourceToUrl({ server: 'http://xt.example:8080/', username: 'u s', password: 'p@s' });
    expect(url).toBe(
      'http://xt.example:8080/get.php?username=u%20s&password=p%40s&type=m3u_plus&output=ts'
    );
  });

  it('returns null for an unusable source', () => {
    expect(hdtiltSourceToUrl(null)).toBeNull();
    expect(hdtiltSourceToUrl({ server: 'http://x' })).toBeNull();
  });
});
