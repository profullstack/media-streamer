/**
 * Our own rental hosts (table seedbox_rental_hosts) and how to reach them.
 *
 * A host row never holds a URL or a token: it holds the NAMES of the env vars that do
 * (SEEDBOX_RENTAL_ADD_API_URL, SEEDBOX_RENTAL_FILES_URL, SEEDBOX_RENTAL_API_TOKEN,
 * SEEDBOX_RENTAL_FILES_TOKEN for the first host). Values live in the logicsrc vault and
 * sync to app.env on deploy. Only names under SEEDBOX_RENTAL_ are honoured, so a row can
 * never point the app at an unrelated secret (say the Supabase service key) and send it
 * somewhere. The host is reached over the private network only; renters never see it.
 */

import type { SeedboxFilesConfig, SeedboxHttpConfig } from '@/lib/seedbox/config';
import { normalizeRate } from './pricing';

export interface RentalHost {
  id: string;
  slug: string;
  label: string;
  region: string;
  priceUsdPerGb: number;
  capacityGb: number | null;
  freeGb: number | null;
  addApiUrlEnv: string | null;
  filesUrlEnv: string | null;
  addTokenEnv: string | null;
  filesTokenEnv: string | null;
  /** The public address it takes BitTorrent peers on, when known. Admins only. */
  peerIp?: string | null;
  active: boolean;
}

/** What the public listing shows: no URLs, no env names. */
export interface PublicRentalHost {
  id: string;
  label: string;
  region: string;
  priceUsdPerGb: number;
  capacityGb: number | null;
  freeGb: number | null;
  available: boolean;
}

const ENV_NAME = /^SEEDBOX_RENTAL_[A-Z0-9_]{1,64}$/;

export function isAllowedEnvName(name: unknown): name is string {
  return typeof name === 'string' && ENV_NAME.test(name);
}

export function toHost(row: Record<string, unknown>): RentalHost {
  const num = (v: unknown): number | null => (v == null || v === '' ? null : Number(v));
  const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
  return {
    id: String(row.id),
    slug: String(row.slug ?? ''),
    label: String(row.label ?? 'BitTorrented seedbox'),
    region: String(row.region ?? ''),
    priceUsdPerGb: normalizeRate(row.price_usd_per_gb),
    capacityGb: num(row.capacity_gb),
    freeGb: num(row.free_gb),
    addApiUrlEnv: str(row.add_api_url_env),
    filesUrlEnv: str(row.files_url_env),
    addTokenEnv: str(row.add_token_env),
    filesTokenEnv: str(row.files_token_env),
    peerIp: str(row.peer_ip),
    active: row.active === true,
  };
}

/** Env lookup by computed name. Bracket reads resolve at runtime, never inlined at build. */
export type EnvReader = (name: string) => string | undefined;
export const processEnv: EnvReader = (name) => process.env[name];

export interface HostConnection {
  http: SeedboxHttpConfig;
  files: SeedboxFilesConfig;
}

function httpUrl(value: string | undefined): string | null {
  const v = value?.trim();
  if (!v) return null;
  try {
    const u = new URL(v);
    return u.protocol === 'http:' || u.protocol === 'https:' ? v.replace(/\/+$/, '') : null;
  } catch {
    return null;
  }
}

/**
 * The torlink add-API and file server for a host, or null when the host is inactive or
 * any of its four env values is missing. Null means "cannot rent here right now".
 */
export function connectHost(host: RentalHost, env: EnvReader = processEnv): HostConnection | null {
  if (!host.active) return null;
  const names = [host.addApiUrlEnv, host.filesUrlEnv, host.addTokenEnv, host.filesTokenEnv];
  if (!names.every(isAllowedEnvName)) return null;
  const addUrl = httpUrl(env(host.addApiUrlEnv as string));
  const filesUrl = httpUrl(env(host.filesUrlEnv as string));
  const addToken = env(host.addTokenEnv as string)?.trim();
  const filesToken = env(host.filesTokenEnv as string)?.trim();
  if (!addUrl || !filesUrl || !addToken || !filesToken) return null;
  return {
    http: { baseUrl: addUrl, token: addToken, addPath: '/add', auth: { kind: 'bearer' }, magnetField: 'magnet' },
    files: { baseUrl: filesUrl, auth: { kind: 'bearer', token: filesToken } },
  };
}

/** Public view; `available` also requires the host to be reachable (env set). */
export function toPublicHost(host: RentalHost, env: EnvReader = processEnv): PublicRentalHost {
  return {
    id: host.id,
    label: host.label,
    region: host.region,
    priceUsdPerGb: host.priceUsdPerGb,
    capacityGb: host.capacityGb,
    freeGb: host.freeGb,
    available: connectHost(host, env) !== null,
  };
}
