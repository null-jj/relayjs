/// <reference path="./pear.d.ts" preserve="true" />

export {
  fetchArtifact,
  listArtifacts,
  mirrorArtifact,
  publishArtifact,
} from './application/artifacts.js'
export type {
  ArtifactPorts,
  FileAccess,
  Integrity,
  RegistryPort,
  Snapshot,
  TransferOptions,
} from './application/ports.js'
export type { ArtifactManifest, ArtifactReference } from './domain/artifact.js'
export { parseReference, validateManifest, validateReference } from './domain/artifact.js'
export type { RegistryBackupStats } from './infrastructure/backup.js'
export { backupRegistry, restoreRegistry } from './infrastructure/backup.js'
export { createFileAccess } from './infrastructure/files.js'
export type {
  RegistryGarbageReport,
  RegistryStorageBudget,
  RegistryStorageStats,
} from './infrastructure/maintenance.js'
export {
  checkRegistryStorage,
  collectRegistryGarbage,
  inspectRegistryStorage,
} from './infrastructure/maintenance.js'
export type { ConnectionDiagnostics } from './infrastructure/registry.js'
export { initRegistry, joinRegistry, openRegistry, Registry } from './infrastructure/registry.js'
