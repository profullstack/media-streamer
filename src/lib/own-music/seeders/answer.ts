import { NextResponse } from 'next/server';
import { SeederError } from './index';

/** A refusal says why; anything else is logged and says only that it failed. */
export function seederFailure(error: unknown): NextResponse {
  if (error instanceof SeederError) return NextResponse.json({ error: error.message }, { status: error.status });
  console.error('[music-seeders]', error instanceof Error ? error.message : error);
  return NextResponse.json({ error: 'That did not work just now. Try again in a minute.' }, { status: 500 });
}
