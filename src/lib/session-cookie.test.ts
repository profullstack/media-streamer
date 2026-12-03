import { describe, expect, it } from 'vitest';
import { hasSessionCookie, parseSessionCookie } from './crawl-gateway';

const session = { access_token: 'a.b.c', refresh_token: 'r' };
const once = encodeURIComponent(JSON.stringify(session));
const request = (cookie: string) => new Request('https://bittorrented.com/api/x', { headers: { cookie } });

describe('parseSessionCookie', () => {
  it('reads the cookie a password login sets (encoded once)', () => {
    expect(parseSessionCookie(once)).toEqual(session);
  });
  it('reads the doubly encoded cookie older refreshes and OAuth sign-ins set', () => {
    expect(parseSessionCookie(encodeURIComponent(once))).toEqual(session);
  });
  it('reads plain JSON', () => {
    expect(parseSessionCookie(JSON.stringify(session))).toEqual(session);
  });
  it('is null for junk, bad escapes, non-objects and nothing', () => {
    for (const raw of ['not-a-session', '%E0%A4%A', '%22text%22', '[1]', 'null', '', null, undefined]) {
      expect(parseSessionCookie(raw)).toBeNull();
    }
  });
});

describe('hasSessionCookie', () => {
  it('accepts either encoding of a session-shaped cookie', () => {
    expect(hasSessionCookie(request(`sb-auth-token=${once}`))).toBe(true);
    expect(hasSessionCookie(request(`x=1; sb-auth-token=${encodeURIComponent(once)}`))).toBe(true);
  });
  it('still refuses a cookie that is not session shaped', () => {
    expect(hasSessionCookie(request('sb-auth-token=not-a-session'))).toBe(false);
    const noRefresh = encodeURIComponent(encodeURIComponent(JSON.stringify({ access_token: 'a.b.c' })));
    expect(hasSessionCookie(request(`sb-auth-token=${noRefresh}`))).toBe(false);
  });
});
