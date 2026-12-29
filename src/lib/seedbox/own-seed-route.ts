/** Turning an own-seed refusal into an HTTP answer, the same way on every route. */
import { NextResponse } from 'next/server';
import { OwnSeedError } from './own-seed';

export const json = (body: unknown, status = 200): NextResponse =>
  NextResponse.json(body, { status, headers: { 'cache-control': 'no-store' } });

/** A refusal is a sentence for the page. Anything else is rethrown, so a locked vault still answers 423 (withVaultErrors). */
export function refused(error: unknown): NextResponse {
  if (error instanceof OwnSeedError) return json({ error: error.message }, error.status);
  throw error;
}

export const TARGET = /^(own|pool)-[0-9a-f-]{36}$/;
export const INFOHASH = /^[0-9a-f]{40}$/;
