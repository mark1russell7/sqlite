/**
 * Databases on one computer through `node:sqlite`: the connection with its pragmas, the migrations by schema version and
 * the write transaction. The package also has a typed append-only event log, the faults of SQLite and the recovery of a
 * broken file. The entry `@mark1russell7/sqlite/warning` has the filter of the experimental warning. The entry
 * `@mark1russell7/sqlite/portable` has the parts that operate on each connection with the type `SqlConnection`, also in a
 * browser.
 *
 * @packageDocumentation
 */
import type { DatabaseSync } from "node:sqlite";
import type { SqlConnection } from "./connection.ts";
import type { ForeignKeysOffStep as AnyForeignKeysOffStep, Migration as AnyMigration, MigrationStep as AnyMigrationStep } from "./migrate.ts";
import type { ProjectionOptions as AnyProjectionOptions } from "./projection.ts";

export type { SqlChanges, SqlConnection, SqlStatement, SqlValue } from "./connection.ts";
export { openDatabase, type OpenOptions, type Synchronous, type WalMode } from "./database.ts";
export {
  addMissingColumns,
  migrate,
  SCHEMA_VERSIONS_TABLE,
  schemaVersion,
  tableColumns,
  userVersion,
  type ColumnDefinitions,
  type MigrateOptions,
  type Migrated,
  type Newer,
} from "./migrate.ts";
export { ensureProjection, type Projected } from "./projection.ts";
export {
  readTransaction,
  syncedTransaction,
  transaction,
  type Nested,
  type ReadTransactionDatabase,
  type SyncedTransactionDatabase,
  type TransactionDatabase,
  type TransactionOptions,
} from "./transaction.ts";
export {
  BrokenLogError,
  EVENT_LOG_SCHEMA_VERSION,
  eventLog,
  type Accept,
  type Appended,
  type Equal,
  type EventLog,
  type EventLogOptions,
  type LogEntry,
  type LogRecord,
  type PruneOptions,
  type PruneRecord,
  type Pruned,
  type ReadOptions,
  type RedactOptions,
  type Redaction,
} from "./event-log.ts";
export { openEventLog, type EventLogFile, type EventLogFileOptions } from "./event-log-file.ts";
export { FOLD_SNAPSHOT_PART, FOLD_SNAPSHOT_SCHEMA_VERSION, foldSnapshot, type ChunkOptions, type FoldKey, type FoldMark, type FoldRow, type FoldSnapshot, type MarkLog } from "./fold-snapshot.ts";
export { openFoldSnapshot, type FoldSnapshotFile } from "./fold-snapshot-file.ts";
export { SchemaError, type Parse, type StandardIssue, type StandardResult, type StandardSchema } from "./schema.ts";
export { wasmConnection, type WasmConnection, type WasmDatabase, type WasmModule, type WasmStatement } from "./wasm.ts";
export {
  checkpoint,
  hasNoopCheckpoint,
  NOOP_CHECKPOINT_SQLITE,
  setAutocheckpoint,
  type AutocheckpointDatabase,
  type CheckpointDatabase,
  type CheckpointMode,
  type Checkpointed,
  type VersionDatabase,
} from "./checkpoint.ts";
export { clearDatabase, type ClearOptions } from "./clear.ts";
export { eraseFreeSpace } from "./erase.ts";
export { type ConfinableDatabase, ConfineUnavailableError, confineToFile } from "./confine.ts";
export { eachStatement, type SourcedStatement, type StatementSource } from "./statements.ts";
export { sqlJsConnection, type SqlJsConnection, type SqlJsDatabase, type SqlJsStatement, type SqlJsValue } from "./sqljs.ts";
export {
  checkIntegrity,
  IntegrityError,
  openOrQuarantine,
  quarantine,
  salvageEventLog,
  snapshot,
  type Integrity,
  type IntegrityOptions,
  type Quarantined,
  type QuarantineOptions,
  type Recovered,
  type SalvageOptions,
  type Salvaged,
  type Snapshot,
  type SnapshotOptions,
} from "./recovery.ts";
export {
  checkDatabases,
  copyDatabases,
  databaseFacts,
  databaseNames,
  type CheckDatabasesOptions,
  type CopyDatabasesOptions,
} from "./folder-copy.ts";
export { copyFolder } from "./folder-files.ts";
export type { FileOperation, FileOutcome, FileOutcomeKind, FileTelemetry } from "./file-facts.ts";
export type { DatabaseFacts, FileCopy, FolderCopy, FolderOperation, FolderTelemetry } from "./folder-facts.ts";
export {
  listRecoveries,
  openCheckedEventLog,
  type CheckedEventLog,
  type CheckedEventLogOptions,
  type RecoveryCause,
  type RecoveryEntry,
  type SalvageCounts,
  type UncheckedEventLog,
  type UncheckedEventLogOptions,
} from "./checked-log.ts";
export { CHECK_ISOLATIONS, checkIntegrityInBackground, LOWEST_PRIORITY, type BackgroundCheckOptions, type CheckIsolation } from "./background-check.ts";
export {
  CHECKPOINT_EVERY_MS,
  checkpointRound,
  DEFAULT_AUTOCHECKPOINT_PAGES,
  SLOW_CHECKPOINT_MS,
  startCheckpointWorker,
  WAL_BEHIND_PAGES,
  type CheckpointData,
  type CheckpointNote,
  type CheckpointOutcome,
  type CheckpointPorts,
  type CheckpointRequestKind,
  type CheckpointRequestTelemetry,
  type CheckpointState,
  type CheckpointTelemetry,
  type CheckpointWorker,
  type CheckpointWorkerOptions,
  type LogStart,
  type LogStartOutcome,
} from "./checkpoint-worker.ts";
export {
  statementFacts,
  traceConnection,
  type OperationFacts,
  type OperationSpan,
  type SqlTrace,
  type StatementFacts,
  type StatementSpan,
  type TraceableConnection,
  type TransactionFacts,
} from "./trace.ts";
export { SQLITE_FAULT_ACTIONS, sqliteFault, type SqliteFault, type SqliteFaultAction, type SqliteFaultKind } from "./faults.ts";

/**
 * One step of a schema: SQL statements, or a function that changes the database. `D` is the type of the connection. In
 * this entry, the default is `DatabaseSync`.
 */
export type Migration<D extends SqlConnection = DatabaseSync> = AnyMigration<D>;

/** A step of a schema that needs the foreign keys off, for example the rebuild of a parent table. */
export type ForeignKeysOffStep<D extends SqlConnection = DatabaseSync> = AnyForeignKeysOffStep<D>;

/** One entry of the list of `migrate`: a plain step, or a step that needs the foreign keys off. */
export type MigrationStep<D extends SqlConnection = DatabaseSync> = AnyMigrationStep<D>;

/** The options of `ensureProjection`. `D` is the type of the connection. In this entry, the default is `DatabaseSync`. */
export type ProjectionOptions<D extends SqlConnection = DatabaseSync> = AnyProjectionOptions<D>;
