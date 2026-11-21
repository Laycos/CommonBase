export { CommonBaseClient, createCommonBase } from "./core/CommonBaseClient.js";
export type {
  CommonBaseConfig,
  CommonBaseState,
  CommonBaseRepository,
  CreateOptions,
  QueryOptions,
  CloudToLocalSummary,
  CloudImportStrategy,
  LocalImportStrategy,
  ImportReport,
  ConnectionState,
} from "./core/CommonBaseClient.js";
export { CommonBaseError, isCommonBaseError, normalizeError, withRetry } from "./core/ErrorHandler.js";
export type { CommonBaseErrorCode, RetryOptions } from "./core/ErrorHandler.js";
export { NamespaceManager } from "./core/NamespaceManager.js";
export { SchemaRegistry } from "./core/SchemaRegistry.js";
export type { CollectionSchema, SchemaMap, SchemaUpgrader } from "./core/SchemaRegistry.js";
export { StorageModeManager } from "./core/StorageModeManager.js";
export type { CloudServices, CloudServicesFactory, CloudAdapter, AuthProvider, AuthorizationProvider } from "./core/cloudServices.js";
export { LocalStorageAdapter, getBrowserLocalStorage, DEFAULT_LOCAL_QUOTA_BYTES } from "./adapters/LocalStorageAdapter.js";
export type { KeyValueStorage } from "./adapters/LocalStorageAdapter.js";
export { MigrationManager } from "./migration/MigrationManager.js";
export { MigrationJournal } from "./migration/MigrationJournal.js";
export type { AuthUser } from "./auth/AuthenticationManager.js";
export type { AuthorizationResult } from "./auth/AppAuthorization.js";
export type { CloudConfig } from "./auth/firebaseRuntime.js";
export type * from "./types/entity.js";
export type * from "./types/storage.js";
export type * from "./types/migration.js";
export { serializeData, deserializeData, fingerprint } from "./utils/serialization.js";
export type { Validator, BackupFile } from "./utils/validation.js";
