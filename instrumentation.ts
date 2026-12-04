/**
 * Next.js instrumentation hook — runs once when the server starts.
 */

export async function register(): Promise<void> {
  // Only the Node.js server runtime has a process to guard (skip edge runtime).
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { installProcessGuards } = await import('@/lib/process-guards');
    installProcessGuards();

    // Key vault unlocks survive deploys: the old container hands them to this one
    // over a private in-container socket (src/lib/vault/handoff.ts).
    const { startVaultHandoffSocket } = await import('@/lib/vault/handoff');
    startVaultHandoffSocket();

    // Customer webhooks: send queued deliveries every few seconds, retrying
    // failures with backoff (@profullstack/webhooks). Once per server process.
    // Bracket reads: read at runtime, never inlined at build time.
    const env = process.env;
    if (env['SUPABASE_SERVICE_ROLE_KEY'] && env['SUPABASE_URL']) {
      const { startWebhooks } = await import('@/lib/webhooks/hub');
      startWebhooks();

      // BitTorrented seedbox (prepaid per GB): charge finished torrents and pause
      // renters who ran out, once a minute. Idempotent per torrent, so a second
      // process or a missed tick cannot double-charge (src/lib/seedbox/rental).
      if (env['SEEDBOX_RENTAL_ADD_API_URL']) {
        const { getRentalService } = await import('@/lib/seedbox/rental/service');
        const timer = setInterval(() => {
          void getRentalService().meterAll().catch(() => {});
        }, 60_000);
        timer.unref?.();
      }
    }
  }
  // SiriusXM sessions refresh on demand in the radio API.
}
