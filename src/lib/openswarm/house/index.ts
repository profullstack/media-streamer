/**
 * The house seeder wired to the real hub, the real seedbox pool and the real
 * clock. `houseTick()` is what the cron route calls; everything it does is in
 * ./seeder.ts, and what it will take is in ./policy.ts.
 *
 * Without OPENSWARM_HOUSE_SEEDER_KEY in the environment a tick does nothing
 * and says so once, so shipping this changes nothing until the key is added.
 */
import { createHealthProbe } from '@/lib/seedbox/rental/health';
import { copyBytesByHost } from '@/lib/seedbox/copies/repository';
import { connectHost, processEnv } from '@/lib/seedbox/rental/hosts';
import { supabaseRentalRepo } from '@/lib/seedbox/rental/repository';
import { TorlinkClient } from '@/lib/seedbox/rental/torlink';
import {
  getAttestation,
  getOffer,
  getParty,
  honourDueClaims,
  leaseRequestRecord,
  listLeasesFor,
  listMarket,
  registerParty,
  reportProof,
  settleExpiredOffers,
  takeLease,
} from '../service';
import { supabaseUploadRepo } from '../uploads/repository';
import { supabaseHouseRepo } from './repository';
import { createHouseSeeder, type HouseSeeder, type HouseTickSummary } from './seeder';

export type { HouseTickSummary } from './seeder';
export { houseBases, housePolicy } from './policy';

let seeder: HouseSeeder | null = null;

function getHouseSeeder(): HouseSeeder {
  if (!seeder) {
    const fetchImpl: typeof fetch = (...args) => fetch(...args);
    const isUp = createHealthProbe(fetchImpl);
    seeder = createHouseSeeder({
      hub: {
        honourDueClaims,
        settleExpiredOffers,
        listMarket,
        getOffer,
        getAttestation,
        getParty,
        registerParty,
        leaseRequestRecord,
        takeLease,
        listLeasesFor,
        reportProof,
      },
      pool: supabaseRentalRepo,
      repo: supabaseHouseRepo,
      uploads: supabaseUploadRepo,
      copyBytes: copyBytesByHost,
      torlink: (host) => {
        const conn = connectHost(host, processEnv);
        return conn ? new TorlinkClient(conn, fetchImpl) : null;
      },
      isUp: async (host) => {
        const conn = connectHost(host, processEnv);
        return conn ? isUp(conn.http.baseUrl) : false;
      },
      now: () => new Date(),
      env: processEnv,
    });
  }
  return seeder;
}

/** One pass of the house seeder. Safe to call as often as the schedule likes. */
export function houseTick(): Promise<HouseTickSummary> {
  return getHouseSeeder().tick();
}
