export {
  SEEDBOX_RESOURCE_STATUSES,
  SEEDBOX_TERMINAL_STATUSES,
  canTransitionSeedboxStatus,
  getAllowedSeedboxStatusTargets,
  isSeedboxTerminalStatus,
  requireSeedboxStatusTransition,
  transitionSeedboxResource,
} from './lifecycle';

export type {
  SeedboxProvider,
  SeedboxResource,
  SeedboxResourceKind,
  SeedboxResourceStatus,
} from './lifecycle';

// Transports: hand a torrent off to a seedbox over HTTP (torlink API) or SSH.
export {
  availableTransports,
  hasSeedbox,
  emptySeedboxConfig,
  buildHttpConfig,
  buildSshConfig,
  buildFilesConfig,
  buildFilesAuth,
  parseHttpAuth,
} from './config';

export type {
  SeedboxConfig,
  SeedboxHttpConfig,
  SeedboxSshConfig,
  SeedboxTransport,
  SeedboxHttpAuth,
} from './config';

export {
  getSeedboxAccess,
  sendTorrentToSeedbox,
  isValidMagnet,
} from './send';

export type { SeedboxAccess } from './send';

export type { SendResult } from './http-transport';

// Per-account config store (secrets AES-256-GCM encrypted at rest).
export {
  loadAccountSeedboxConfig,
  getSeedboxConfigSummary,
  saveAccountSeedboxConfig,
  deleteAccountSeedboxConfig,
  listSeedboxes,
  loadSeedboxConfigById,
  loadSeedboxForRequest,
  loadAllSeedboxes,
  createSeedbox,
  renameSeedbox,
  setDefaultSeedbox,
  deleteSeedbox,
} from './account-config';
export type { LoadedSeedbox, SeedboxConfigInput, SeedboxConfigSummary } from './account-config';

// One-click provisioning: install torlnk + start serve/files + open ports over SSH.
export {
  provisionTorlink,
  generateSeedboxToken,
  buildProvisionScript,
  DEFAULT_SERVE_PORT,
  DEFAULT_FILES_PORT,
} from './provision';
export type { ProvisionResult, ProvisionStep } from './provision';
export { execRemote } from './ssh-transport';

// File streaming: proxy completed files from the seedbox file server (torlnk files).
export { buildSeedboxFileUrl, fetchSeedboxFile, filesAuthHeaders } from './files';
export type { SeedboxFilesConfig } from './config';
export { parseSeedboxInput } from './parse-input';
