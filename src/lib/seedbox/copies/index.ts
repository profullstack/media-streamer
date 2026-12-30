/** The propagation pass wired to the real pool. `copiesTick()` is what the cron route calls. */
import { supabaseHouseRepo } from '@/lib/openswarm/house/repository';
import { connectHost, processEnv } from '../rental/hosts';
import { supabaseRentalRepo } from '../rental/repository';
import { TorlinkClient } from '../rental/torlink';
import { supabaseCopyRepo } from './repository';
import { createCopyService, type CopySummary } from './service';

let service: ReturnType<typeof createCopyService> | null = null;

export function copiesTick(): Promise<CopySummary> {
  service ??= createCopyService({
    repo: supabaseCopyRepo,
    hosts: () => supabaseRentalRepo.listHosts(),
    leases: () => supabaseHouseRepo.listHeld(),
    rented: supabaseRentalRepo,
    torlink: (host) => {
      const conn = connectHost(host, processEnv);
      return conn ? new TorlinkClient(conn, (...args) => fetch(...args)) : null;
    },
    now: () => new Date(),
  });
  return service.tick();
}
