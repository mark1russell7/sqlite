# @mark1russell7/sqlite

Databases on one computer through `node:sqlite`. The package has the connection with its pragmas, the migrations by schema version and the write transaction. It also has a typed append-only event log, the faults of SQLite and the recovery of a broken file. It has no dependencies.

The entry `@mark1russell7/sqlite/portable` operates on other drivers of SQLite too, also on SQLite in WebAssembly in a browser. The [site](https://mark1russell7.github.io/sqlite/) has a live demo of the event log.

The package [`@procedures/sqlite`](https://www.npmjs.com/package/@procedures/sqlite) has procedures on this package, for example `sqlite.backup`. Use it to call the functions over HTTP, a command line or MCP.

```sh
npm install @mark1russell7/sqlite
```

The package needs Node.js 22.13 or later: the first Node.js with `node:sqlite` and no flag. CI runs the tests on Node.js 22.13.

## The connection

`openDatabase` opens a `DatabaseSync` and sets its pragmas. It sets the busy timeout first, because the change to WAL needs the lock of the file.

```ts
import { openDatabase } from "@mark1russell7/sqlite";

const db = openDatabase("data/app.db", { synchronous: "NORMAL", busyTimeoutMs: 5000, makeFolder: true });
```

| Option | Default | What it sets |
| --- | --- | --- |
| `wal` | `true` | The write-ahead log. Then readers do not stop a writer. With `"when-writable"`, a file that the process cannot write keeps its journal mode. |
| `readOnly` | `false` | The connection reads the file and cannot write it. The file must exist. The journal mode does not change. |
| `synchronous` | `FULL` | The pragma `synchronous`. With WAL, `NORMAL` loses the commits after the last checkpoint at a power cut. The file stays good. See [What a power cut keeps](#what-a-power-cut-keeps). For the commits that must stay, refer to [Synced transactions](#synced-transactions). |
| `busyTimeoutMs` | `0` | The time that a statement waits for the lock of a different connection. With `0`, the statement fails at once. |
| `autocheckpointPages` | `1000` | The pragma `wal_autocheckpoint`: the pages in the WAL file that start a checkpoint at the end of a commit. With `0`, only a call of `checkpoint` copies the WAL file. `setAutocheckpoint` and the member `setAutocheckpoint` of a log file change it later. |
| `makeFolder` | `false` | The function makes the folder of the file. `folderMode` sets the mode of the new folders. |

Each default other than `wal` is the default of SQLite. Foreign keys are on, because `node:sqlite` turns them on for each connection.

A tool that only reads the file of a different app opens it with `readOnly`. The open does not change the file:

```ts
const db = openDatabase("catalog.db", { readOnly: true, busyTimeoutMs: 5000 });
```

- `readOnly` with `wal: true` or `makeFolder: true` is an error, because both change the disk.
- With `wal: "when-writable"`, the open sets WAL when it can. On a file that the process cannot write, the connection reads the file, and each write throws.

### What a power cut keeps

A power cut loses each write that is not synced to the disk. The test `power/power.test.ts` measures which commits each `synchronous` setting keeps. It operates in CI on LazyFS. This file system keeps each write in a cache until an fsync, and the test clears the cache after it stops the writer. Each commit of the writer adds 10 events to an event log.

| Journal | `synchronous` | The writer | Commits before the cut | Commits kept |
| --- | --- | --- | --- | --- |
| WAL | `FULL` | a cut after the commit 6 | 6 | 6 |
| WAL | `EXTRA` | a cut after the commit 6 | 6 | 6 |
| WAL | `FULL` | a commit each 20 ms, a cut at 1.5 s | 66 | 66 |
| WAL | `NORMAL` | no checkpoint | 6 | 0 |
| WAL | `NORMAL` | a checkpoint each 4 commits | 10 | 8 |
| WAL | `NORMAL` | a checkpoint each 25 commits, a cut at 1.5 s | 65 | 50 |
| WAL | `NORMAL` | a `syncedTransaction` each 4 commits | 10 | 8 |
| WAL | `NORMAL` | a `syncedTransaction` each 25 commits, a cut at 1.5 s | 65 | 50 |
| WAL | `NORMAL` | the writer closes the database before the cut | 12 | 12 |
| WAL | `OFF` | a checkpoint each 4 commits | 10 | 0 |
| delete | `FULL` | a cut after the commit 6 | 6 | 6 |
| delete | `NORMAL` | a cut after the commit 6 | 6 | 6 |

- `FULL` and `EXTRA` keep each commit. A commit is on the disk when its transaction ends.
- With WAL, `NORMAL` keeps the commits up to the last checkpoint, and loses each commit after it. The function `checkpoint` and the close of the last connection make a checkpoint.
- By default, SQLite also makes a checkpoint when the WAL file has 1,000 pages. With `autocheckpointPages: 0`, `NORMAL` can lose more commits, because the last checkpoint is older. `FULL` keeps each commit.
- `OFF` keeps no commit, also after a checkpoint, because it makes no fsync.
- On a connection with `NORMAL`, a commit of `syncedTransaction` syncs the WAL file. The disk keeps that commit and each commit before it.
- With the journal `delete`, `NORMAL` kept each commit in this test. The documentation of SQLite tells of a small risk to the file on an old file system.
- In each case the file opens, and `PRAGMA integrity_check` gives `ok`. No case keeps a part of a transaction.

### The SQL of a caller

A host that runs the SQL text of a caller controls the path of the database. But SQL text can name other files:

- `ATTACH` opens or makes a file at a path.
- `VACUUM INTO` writes a copy of the database to a path, also on a `readOnly` connection.
- The pragmas `temp_store_directory` and `data_store_directory` set a folder for the files of SQLite. The first one applies to each connection of the process.

`confineToFile` keeps the SQL of a connection on its file. It refuses these statements and the function `load_extension`:

```ts
import { confineToFile, openDatabase } from "@mark1russell7/sqlite";

const db = openDatabase(checkedPath, { wal: false, busyTimeoutMs: 5000 });
confineToFile(db);
const rows = db.prepare(sqlOfTheCaller).all();
```

- SQLite asks the guard when it compiles a statement. The guard sees the statement after the parse, so comments, case and quotes do not change the result.
- A refused `ATTACH` or pragma throws, and `sqliteFault` gives the kind `authorization`. A refused `VACUUM INTO` throws before it makes a file.
- A plain `VACUUM` and `clearDatabase` work. A plain `VACUUM` attaches a temporary database with an empty name, and the guard lets it.
- An `ATTACH ''` stays in the temporary folder of SQLite. But a caller can fill this folder with a large temporary database until the close.
- The guard does not limit the time or the size of the work of a caller. The host does.
- A trigger runs with the guard of the connection that fires it. Confine each connection that runs the SQL of a caller.
- A connection has one authorizer. The guard replaces an earlier authorizer, and `db.setAuthorizer(null)` removes the guard.
- `snapshot` uses `VACUUM INTO`, so it needs a connection with no guard.
- The guard needs `setAuthorizer` of Node.js 24.10 or later. On an earlier Node.js, `confineToFile` throws a `ConfineUnavailableError` (`code: "CONFINE_UNAVAILABLE"`). Then do not run the SQL of a caller.
- The parameter takes a `DatabaseSync` of each version of `@types/node`. The `DatabaseSync` type of `@types/node` 22 has no `setAuthorizer`, and the check at run time decides.

### The statements of a text

The function `prepare` of `node:sqlite` compiles only the first statement of a text. It ignores the rest with no error. `eachStatement` gives each statement of the text in turn:

```ts
import { eachStatement } from "@mark1russell7/sqlite";

for (const statement of eachStatement(db, "CREATE TABLE t (x); INSERT INTO t VALUES (1); SELECT x FROM t")) {
  console.log(statement.all());
}
```

- Run each statement before you ask for the next one. The next statement compiles against the database after that run.
- When a statement does not compile, the iteration throws. Each earlier statement that ran stays done. Run the text in a transaction to get all or nothing.
- SQLite finds the end of each statement. Thus a `;` in a string, a quoted name, a comment or the body of a trigger does not end a statement.
- The function skips the spaces, the comments and the empty statements between two statements. A block comment with no end goes to the end of the text, as in SQLite.
- On a connection with `confineToFile`, the guard refuses a statement when it compiles. The statements before it stay done.

## Migrations

`migrate` does the steps that a file does not have. The `user_version` of the file is the count of steps that it has. A step is SQL text or a function.

```ts
import { migrate, type Migration } from "@mark1russell7/sqlite";

const steps: Migration[] = [
  "CREATE TABLE notes (id TEXT PRIMARY KEY, text TEXT NOT NULL) STRICT",
  (db) => db.exec("CREATE INDEX notes_text ON notes (text)"),
];
migrate(db, steps); // { from: 0, to: 2 }
```

- Each step is one transaction with its new `user_version`. A step that fails rolls back alone.
- The function reads the version again in each transaction, so two processes can migrate one file at the same time.
- A file with more steps than the list is from a newer version of the app, and the function throws.
- With `newer: "keep"`, the function does no step on a newer file and keeps its version. Use it only when each step adds tables or columns.
- Do not change a step that a file can have. Add a new step.

SQLite cannot change each part of a table, for example its `CHECK`. Then a step makes a new table, copies the rows, drops the old table and renames the new one. Use the form with `foreignKeys: "off"` when other tables refer to that table:

```ts
import type { MigrationStep } from "@mark1russell7/sqlite";

const steps: MigrationStep[] = [
  "CREATE TABLE folders (id TEXT PRIMARY KEY, name TEXT); CREATE TABLE notes (id TEXT PRIMARY KEY, folder TEXT REFERENCES folders (id) ON DELETE CASCADE)",
  {
    foreignKeys: "off",
    run: `CREATE TABLE folders_new (id TEXT PRIMARY KEY, name TEXT NOT NULL);
          INSERT INTO folders_new SELECT id, name FROM folders;
          DROP TABLE folders;
          ALTER TABLE folders_new RENAME TO folders;`,
  },
];
```

- In a plain step, `DROP TABLE folders` does the `ON DELETE` action of each child table. Here it deletes each note, with no error. `PRAGMA foreign_keys` has no effect in the transaction of a step.
- `migrate` sets the foreign keys off before the transaction of such a step, and sets the earlier value again after it.
- Before the commit, `migrate` looks for rows that break a foreign key. Such a row rolls the step back, and the function throws.

### A version for each part of a file

A library and the app can keep their tables in one file. Each part then has its own list of steps and its own version. The option `part` names the part.

```ts
import { migrate, schemaVersion } from "@mark1russell7/sqlite";

migrate(db, appSteps, { part: "app" });
schemaVersion(db, "app"); // the count of steps of the part app
```

- The versions of the parts are in the table `schema_versions`. The `user_version` of the file does not change.
- A migration without `part` uses the `user_version`, as before.
- The option `name` sets the name of the database in the error of a newer file.

### Adopt the file of an older app

An older version of an app can have made its tables without migrations. Its file has tables and the `user_version` 0. The first step of the schema then adopts each such file. It makes the tables that are not there, and adds the columns that an older version did not have:

```ts
import { addMissingColumns, migrate, type Migration } from "@mark1russell7/sqlite";

const steps: Migration[] = [
  (db) => {
    db.exec("CREATE TABLE IF NOT EXISTS leases (id TEXT PRIMARY KEY, state TEXT NOT NULL, peak_mb REAL, usage TEXT)");
    addMissingColumns(db, "leases", { peak_mb: "REAL", usage: "TEXT" });
  },
  "ALTER TABLE leases ADD COLUMN exit_code INTEGER",
];
migrate(db, steps); // a new file and an old file get the same columns
```

- `addMissingColumns` gives the names of the columns that it added. The comparison of names ignores case.
- `tableColumns` gives the columns of a table in their order, and an empty list when the table is not there.
- A column definition is SQL of the app. `ALTER TABLE` sets its rules. A `NOT NULL` column needs a default when the table has rows.
- After the first step, each change of the schema is a new step.

### Projections

A projection is a file or a part of a file that the app can make again from a different source. An index and a cache are projections. A projection does not migrate. A file of a different version opens empty, and the app fills it again:

```ts
import { ensureProjection } from "@mark1russell7/sqlite";

const { rebuilt } = ensureProjection(db, "CREATE TABLE pages (url TEXT PRIMARY KEY, text TEXT NOT NULL)", { version: 3 });
if (rebuilt) reindex(db);
```

- A file of a newer version opens empty too. Thus two versions of an app on one file rebuild the projection in turn.
- Without a part, the projection owns the whole file and its `user_version`. A rebuild removes each view and each table of the file.
- With `part` and `tables`, a rebuild removes only those tables. The version of the part is in the table `schema_versions`.
- The option `check` tells if a file of the correct version has the projection. When it gives false, the projection opens empty.
- The work is one transaction. In a transaction in progress, the work is a savepoint of that transaction.
- With `foreign_keys` on, the checks of the foreign keys wait for the end of the transaction. Thus the order of `tables` is free.
- In a transaction in progress, the checks of the remaining work of that transaction wait for its commit too.
- A row out of the projection that refers to a row of the projection stops the commit, because a rebuild removes that row.
- A table out of the part must not refer to the part with `ON DELETE CASCADE`, `SET NULL` or `SET DEFAULT`. A rebuild of such a part throws before it changes a row.

## Transactions

`transaction` does the work in one `BEGIN IMMEDIATE` transaction and gives the result of the work. The write lock comes at the start, so a different writer cannot cause a failure in the middle of the work.

```ts
import { transaction } from "@mark1russell7/sqlite";

const added = transaction(db, () => {
  db.prepare("INSERT INTO notes VALUES (?, ?)").run("n1", "first");
  return 1;
});
```

- When the work or the commit throws, the function rolls back and throws the same error.
- The work is synchronous. A work that gives a promise is an error.
- A call in a transaction throws, because SQLite refuses a nested `BEGIN`.
- With `nested: "savepoint"`, a call in a transaction is a savepoint of that transaction. Out of a transaction, the call is a plain transaction.
- `onRollbackError` gets the error of a rollback that did not end.
- With `commit: false`, the function rolls back after the work and gives the result of the work. This is a dry run: the work sees its writes, and the file does not keep them.

A savepoint lets a store join the transaction of its caller. An error of the work rolls back only the writes of the work, and the transaction of the caller continues:

```ts
transaction(db, () => {
  db.prepare("INSERT INTO notes VALUES (?, ?)").run("n2", "second");
  try {
    transaction(db, () => importNotes(db), { nested: "savepoint" });
  } catch (error) {
    report(error); // the import rolled back, and the note n2 stays
  }
});
```

### Read transactions

`readTransaction` does the work in one read transaction, and gives the result of the work. Each read of the work sees one snapshot of the file:

```ts
import { readTransaction } from "@mark1russell7/sqlite";

const matrix = readTransaction(db, () => {
  const ids = db.prepare("SELECT id FROM vectors").all();
  const rows = db.prepare("SELECT id, value FROM vectors").all();
  return { ids, rows };
});
```

- The snapshot starts at the call. A write of a different connection after the call is not in the snapshot.
- The transaction does not take the write lock. In WAL mode, a writer on a different connection does not wait for it.
- The work cannot write. `PRAGMA query_only` is on during the work, and the function sets the earlier value again at the end.
- The rules of `transaction` apply: the rollback after an error, the synchronous work, `nested` and `onRollbackError`.
- Keep the work short. A checkpoint cannot pass an open snapshot, so the WAL file grows.

### Synced transactions

`syncedTransaction` does the work in one write transaction whose commit is on the disk when the function ends. Use it on a connection with `NORMAL` for the few writes that must stay after a power cut:

```ts
import { openDatabase, syncedTransaction } from "@mark1russell7/sqlite";

const db = openDatabase("data/app.db", { synchronous: "NORMAL" });

// Most writes keep the low cost of NORMAL. The grant of a lease must stay after a crash of the system.
syncedTransaction(db, () => {
  db.prepare("UPDATE leases SET state = ? WHERE id = ?").run("granted", id);
});
```

- The function sets `synchronous` to `FULL` for its commit, and sets the earlier value again at the end. It also does this after an error.
- In WAL mode, `FULL` syncs the WAL file at the commit. Thus the disk also keeps each earlier commit of the connection.
- A connection with `FULL` or `EXTRA` needs no change, and the function does not change its setting.
- A call in a transaction in progress throws, also with `nested: "savepoint"`. The commit of that transaction is not the commit of this work.
- The rules of `transaction` apply: the rollback after an error, the synchronous work, `onRollbackError` and the dry run with `commit: false`.
- Each synced commit costs one fsync of the WAL file. Measure the time of the synced writes on the computers of the app.

## The checkpoint

`checkpoint` copies the pages of the WAL file into the database file, and gives the counts of `PRAGMA wal_checkpoint`:

```ts
import { checkpoint } from "@mark1russell7/sqlite";

const { busy, log, checkpointed } = checkpoint(db, "TRUNCATE");
if (busy) console.log(`A different connection stopped the checkpoint at the page ${checkpointed} of ${log}.`);
```

To copy an open database, use `snapshot`. A plain copy of the file can have the pages of two commits, because a different connection can write a page during the copy. `busy: false` does not prevent this: it tells only about the time of the checkpoint.

```ts
import { snapshot } from "@mark1russell7/sqlite";

snapshot(db, "backup/app.db");
```

Copy the file with `copyFileSync` only when no connection has it open. The close of the last connection moves the WAL file into the database file.

- The modes are `PASSIVE` (the default), `FULL`, `RESTART`, `TRUNCATE` and `NOOP`. `TRUNCATE` also makes the WAL file empty.
- `busy` is true when a different connection stopped the checkpoint before its end.
- A database that is not in WAL mode gives `-1` for each count.
- SQLite refuses a checkpoint in a transaction, so the function throws there.

The mode `NOOP` copies no page. It only reads the counts: `log - checkpointed` is the count of pages that wait for a copy. A writer uses it to wait while a checkpoint in a different thread catches up:

```ts
import { checkpoint, hasNoopCheckpoint } from "@mark1russell7/sqlite";

if (hasNoopCheckpoint(db)) {
  const { busy, log, checkpointed } = checkpoint(db, "NOOP");
  const waiting = busy ? undefined : log - checkpointed;
}
```

- `NOOP` needs SQLite 3.51.0 or newer (`NOOP_CHECKPOINT_SQLITE`). An older SQLite does a `PASSIVE` checkpoint for a mode that it does not know, so the function throws there.
- When a different connection does a checkpoint at the same time, `busy` is true, and the counts are sometimes `-1`.

### The worker of checkpoints

`startCheckpointWorker` does a passive checkpoint of each WAL file in a worker thread, at each `everyMs`. Thus no commit of the main thread copies the log. The copy and its sync still use the disk. A step of the main thread that must not share the disk with them pauses the worker:

```ts
import { DEFAULT_AUTOCHECKPOINT_PAGES, setAutocheckpoint, startCheckpointWorker } from "@mark1russell7/sqlite";

// With no worker, the commits must copy the log again. Else the WAL file grows with no limit.
const onEnd = (error) => {
  setAutocheckpoint(db, DEFAULT_AUTOCHECKPOINT_PAGES);
  if (error !== undefined) report(error);
};
const worker = startCheckpointWorker({ files: ["data/app.db"], onNote: report, onEnd });
await worker.ready;
setAutocheckpoint(db, 0);

await worker.pause();
try {
  deleteOldRows(db);
} finally {
  worker.resume();
}
const [outcome] = await worker.round();

// At the end of the program
await worker.stop();
setAutocheckpoint(db, DEFAULT_AUTOCHECKPOINT_PAGES);
```

| Option | Default | What it sets |
| --- | --- | --- |
| `files` | None | The database files of the rounds. |
| `folders` | None | Folders of databases. A round reads the names of each folder, and takes each file that has a `-wal` file next to it. The name of a database can have each end. |
| `everyMs` | `5000` (`CHECKPOINT_EVERY_MS`) | The time between two rounds, up to 2147483647. |
| `behindPages` | `16384` (`WAL_BEHIND_PAGES`) | The count of pages of a WAL file that gives a note. |
| `slowMs` | `5000` (`SLOW_CHECKPOINT_MS`) | The time of one checkpoint that gives a note. |
| `onNote` | None | The function that gets each note. |
| `onEnd` | None | The function that gets the end of the worker: an error, or `undefined` after `stop`. |
| `resourceLimits` | None | The memory limits of the worker thread, as `node:worker_threads` has them. |
| `telemetry` | None | The signals of each request. Refer to the text below. |

- The promise of `pause` resolves when no round runs. A round in progress ends first. Each pause needs one `resume`.
- `round` does one round on request, also in a pause. It gives the outcome of each file with a WAL file. The outcome is `copied` with the counts of the log, or `fault` with its message and its result code.
- After the stop or the end of the worker, `pause`, `round` and `startLog` reject.

After a full copy, the next write starts the log again at its first page. SQLite syncs the new header of the log on the thread of that write. On a slow disk, that sync holds the event loop. `startLog` does that write on the connection of the worker:

```ts
await worker.round();
const [start] = await worker.startLog();
// start.kind is "started", "held", "busy", "pending" or "fault".
```

- The worker first does a passive checkpoint. Only when the copy is full does it write. The write sets `user_version` to its own value.
- `started`: the worker started the log. The next write of the main thread adds to the log and does not sync its header.
- `held`: a read transaction of a different connection held a part of the log. The write added one page and did not start the log.
- `busy`: a different connection held a lock. The worker does not wait for a lock, and it did not write.
- `pending`: the log has pages that the copy did not take. The worker did not write.

The option `telemetry` gives each `pause`, each `round` and each `startLog` a span, a duration metric and a log record. `checkpointTelemetry()` of `@mark1russell7/sqlite/otel` makes it:

- The span of a request is a child of the active span at the call. The time of a pause is the wait for the end of the round in progress.
- A copy that a different connection stopped before its end has `sqlite.checkpoint.partial` on its span. The span of the round has the count `sqlite.checkpoint.partials`.
- Each file of a round or a log start gets a child span with the times of the worker thread. Thus the work of the thread is in the trace of the caller.
- A fault of one file makes the request fail. The span then has the status ERROR, the log record is an error record, and `error.type` is the kind of the fault, for example `io`.
- No span, metric or log record holds a path, the name of a file or the message of a fault.
- A gate in CI holds the cost: with no SDK, the three signals must take less than 1 % of the cheapest round. The workflow `trace-cost.yml` reads the share in 5 jobs, and it blocks when one job is at the limit or above it.

## The clear of a database

A cache that makes its tables again for a new schema uses `clearDatabase`. The function drops each view and each table, and sets `user_version` to 0:

```ts
import { clearDatabase, migrate } from "@mark1russell7/sqlite";

if (storedFormat(db) !== FORMAT) clearDatabase(db);
migrate(db, steps);
```

- The indexes and the triggers go with their tables. The tables of SQLite itself stay.
- Foreign keys are off during the drop, so the order of the tables has no effect. The function sets the earlier value again.
- The drop is one transaction. After it, `VACUUM` makes the file small again. Give `vacuum: false` to skip it.
- The function gives the names of the dropped views and tables. In a transaction, it throws.
- Do not clear a file that keeps the only copy of its data. A clear is for a cache that a different source can fill again.

## The event log

The event log is a typed append-only list of events, and a grow-only set: an event that the log has already changes nothing. Thus two copies that exchange their events get the same set, in each order of arrival.

```ts
import { openEventLog, type LogRecord } from "@mark1russell7/sqlite";

interface Added extends LogRecord {
  readonly type: "added";
  readonly name: string;
}

const names = new Set<string>();
const accept = (event: Added): string | undefined => {
  if (names.has(event.name)) return "the name is in use";
  names.add(event.name);
  return undefined;
};

const log = openEventLog("data/events.db", (value) => value as Added);
for (const event of log.read()) accept(event);
log.append({ id: "e1", at: new Date().toISOString(), type: "added", name: "a" }, accept); // { kind: "added", seq: 1 }
log.append({ id: "e1", at: "2026-11-14T00:00:00.000Z", type: "added", name: "b" }); // { kind: "conflict", seq: 1, stored: ... }
```

`append` gives one result, and `appendAll` gives one result for each event, in one transaction:

| Result | When | What changes |
| --- | --- | --- |
| `added` | The log does not have the id, and `accept` accepts the event. | The log writes the event at the position `seq`. |
| `duplicate` | The log has an equal event with the same id. | Nothing. `accept` does not get the event. |
| `conflict` | The log has a different event with the same id. | Nothing. The result has the stored event. |
| `refused` | `accept` gives a problem. | Nothing. The result has the problem. |
| `pruned` | The log does not have the id, and the time of the event is at or before the low-water time of its type. | Nothing. `accept` does not get the event. The result has the low-water time. |
| `redacted` | The log has a redacted event with the same id. | Nothing. `accept` does not get the event. |

- The default equality compares the JSON text of the two events. The option `equal` sets a different equality.
- Give each event an id from its content, for example a hash. Then a second report of the same fact is a duplicate.
- `accept` is optional. It gets only an event with a new id, before the write. Then the state of the caller and the file stay equal.

### Reads

- `read()` gives the events in the order of the log. `entries()` gives each event with its position `seq`.
- The option `after` gives only the events after a position. `types` gives only the events of some types. `limit` sets the highest count.
- `head()` gives the position of the last event. A read with `after: head` later gives only the new events.
- `counts()` gives the count of events of each type. It reads the index of the types, not the bodies. A caller that reads only some types counts the other events with it.
- `get(id)` gives the event with an id and its position.
- A read, `get`, `count` and `counts` do not give a redacted event. `head` does not go down after a prune or a redaction.

### A log in the file of the app

`eventLog` opens a log in a table of a connection of the caller. The app keeps its own tables in the same file, and one file can have many logs.

```ts
import { eventLog, migrate, openDatabase } from "@mark1russell7/sqlite";

const db = openDatabase("data/app.db", { busyTimeoutMs: 5000 });
migrate(db, appSteps, { part: "app" });
const reports = eventLog(db, { parse: parseReport, table: "reports" });
```

- The log keeps its version in the part `event-log:<table>`. `EVENT_LOG_SCHEMA_VERSION` is the version that it writes.
- The log does not close the connection. A call of the log in a transaction of the caller throws.
- With `nested: "savepoint"`, a call of the log joins the transaction of the caller. Then the app writes its tables and the events in one transaction. When that transaction rolls back, the events roll back too.

#### A schema as the parse

The `parse` of a log is a function that throws on a value that is not an event, or a validator of the [Standard Schema](https://standardschema.dev). A schema of zod 4, Valibot or ArkType is such a validator.

```ts
import { z } from "zod";

const Report = z.object({ id: z.string(), at: z.string(), type: z.literal("report"), level: z.number().default(0) });
const reports = eventLog(db, { parse: Report, table: "reports" }); // EventLog<z.output<typeof Report>>
```

- The log gets the output type of the schema. A read gives the output of the schema, so a default fills a field that older events do not have.
- When the schema refuses a stored value, the read throws. The `cause` of the error is a `SchemaError` with the vendor and each problem.
- The log reads synchronously. A schema that validates asynchronously gives an error.
- `openEventLog` and `salvageEventLog` take a validator too. The package does not depend on a validator.
- `openEventLog` opens a log in its own file, with the table `events`. That log owns the `user_version` of its file.

`append` and `accept` do not use `parse`. A log with a schema thus takes an event that the schema refuses, and then each read of that event throws. Parse the data from outside before its append:

```ts
reports.append(Report.parse(body));
```

### A failed write

- A failed write or `accept` rolls back and breaks the log. Each later call throws a `BrokenLogError` until `recover`.
- After `recover`, the caller replays the log, because its state can have the events of the failed write.
- `recover` throws when the rollback did not end. Then the error has `stuck: true`. Open the log again.
- A lock that is not free at the start does not break the log. The call throws, and nothing changes.

### Prune and redaction

A log grows with each event. `prune` removes old events by type and time. `redact` replaces the body of one event with a stub, for example when a person asks to erase their data.

```ts
const record = log.prune({ through: "2026-06-01T00:00:00.000Z", types: ["metrics"], limit: 10_000 });
// { n: 1, at: "...", types: ["metrics"], through: "...", count: 10000, first: 1, last: 10412, head: 20480, complete: false }
log.lowWater("metrics"); // the time of the last removed event

const range = { through: "2026-06-01T00:00:00.000Z", types: ["metrics"], limit: 1000 };
while (log.prune(range).stop === "limit") await nextTurn();

const redaction = log.redact("e42", { reason: "request 17" });
// { seq: 42, id: "e42", type: "added", at: "...", reason: "request 17", redactedAt: "..." }
```

- A prune removes the events with a time at or before `through`, in the order of the log, in one transaction. The option `types` limits it to some types.
- The option `limit` sets the highest count of removed events. A prune in small steps holds the write lock for a short time.
- To prune in small steps, repeat the prune while its `stop` is `limit`. The value `head` tells that only the event at the head is in the range. Do not wait for `complete`: a prune does not remove that event.
- A prune does not remove the event at the head. Thus the head does not go down, and the log gives no position two times.
- The log keeps a record of each prune, also of a prune that removed no event. The repeat of such a prune adds no record. `prunes()` gives the records in order.
- A prune raises the low-water time of its types. An append of a new event at or before that time gives `pruned`. Thus a late copy of a removed event does not come back.
- A complete prune raises the low-water time to `through`. A prune that stopped at its limit or at the head raises it to the time of the last removed event.
- The log compares the texts of the times. Give each time in the form of `toISOString()`, with the milliseconds and the `Z`. A text with no milliseconds does not sort with these texts: `12:00:00Z` comes after `12:00:00.500Z`.
- A redacted event keeps its id, its type, its time and its position. `redactions()` gives each redacted event with the reason and the time of its redaction.
- The log turns the pragma `secure_delete` on for its connection, and it stays on. SQLite then writes zeros over each removed row, also in the tables of the app. A delete of many rows thus writes more pages.
- After a redaction, the database file and its WAL file keep the old body until a checkpoint. Do `log.checkpoint("TRUNCATE")` after it, and examine the field `busy` of the result.
- When `busy` is `true`, a different connection held the files, and the old body can stay in them. Do the checkpoint again later. After a checkpoint with `busy: false`, no copy of the body stays in the two files.
- A file that a connection wrote with `secure_delete` off can have old bodies in its free space. Version 0.10.11 and earlier of this package wrote such files. Do `log.eraseFreeSpace()` one time after the redaction. For a log on a connection of the app, use `eraseFreeSpace(db)`.
- `eraseFreeSpace` does a `VACUUM` and a `TRUNCATE` checkpoint. It writes the whole file, and it throws in a transaction. When the `busy` of its result is `true`, old bytes can stay in the database file and in the WAL file. Then use it again later.
- The snapshot of a fold can hold the data of a redacted event. Do `clear` on it after each redaction. Refer to [The snapshot of a fold](#the-snapshot-of-a-fold).
- A backup or a different copy of the file keeps the old body. The app removes such a copy.
- Do not put the removed data in the reason: the stub keeps the reason.
- A fold of the log does not see a removed or a redacted event. Thus write a snapshot first, and prune only events before its mark.
- The log keeps the records in the tables `<table>_prunes` and `<table>_low_water` of its file.
- A salvage keeps the low-water times, the prune records and the stub of each redacted event. Refer to [The recovery of a broken file](#the-recovery-of-a-broken-file).
- With `sqliteTrace`, each prune and each redaction gets a span and a log record. The restore of a salvage gets one too. Refer to [The spans of a connection](#the-spans-of-a-connection).

### The snapshot of a fold

An app folds the events of its log into a state at each start. Thus the work of a start grows with the age of the log. A snapshot keeps the state at one position of the log. The next start reads the snapshot, and it folds only the events after that position.

```ts
import { openEventLog, openFoldSnapshot } from "@mark1russell7/sqlite";

const log = openEventLog("app.sqlite", parse);
const snapshot = openFoldSnapshot("app.snapshot.sqlite");
const key = { version: 1, key: settingsHash };

// The start: the state of the snapshot, or an empty state.
let after = 0;
let state = snapshot.read(key, log, (mark, rows) => {
  after = mark.seq;
  return stateOf(rows);
}) ?? emptyState;
for (const entry of log.entries({ after })) state = fold(state, entry.event);

// Later: the state up to the last event of the fold.
snapshot.write(key, { seq: last.seq, id: last.event.id }, rowsOf(state));

// A large state: many short transactions, with a turn of the event loop between two of them.
await snapshot.writeInChunks(key, { seq: last.seq, id: last.event.id }, rowsOf(state), { rows: 1000, chars: 1_000_000 });
```

- The rows are pairs of a part name and a text. `write` reads them one at a time, thus the app does not make one large text of the state.
- `write` replaces the snapshot in one transaction. When the rows throw, the old snapshot stays.
- `writeInChunks` replaces the snapshot in many short transactions, with a pause between two of them. Thus a large snapshot does not stop the event loop for the time of the whole write.
- `writeInChunks` puts the new rows in a second table. One short transaction then swaps the two tables and changes the meta row. A read before the swap gives the old snapshot.
- When a different object, connection or process writes or clears the snapshot in the write, `writeInChunks` rejects. The snapshot of that writer stays.
- The rows of `writeInChunks` must come from a value that does not change in the write, because the write reads them over all its pauses.
- `writeInChunks` does a `PASSIVE` checkpoint after each transaction. Thus each checkpoint copies one transaction, and no commit copies the pages of many. The option `checkpoint: false` turns it off.
- A stopped write leaves its rows in the second table, and the old snapshot stays. The next write removes them.
- The table of the snapshot has only the rows of the snapshot. Thus 0.4 reads a snapshot of `writeInChunks`, and `writeInChunks` reads a snapshot of 0.4.
- `read` gives `undefined` for a different `version` or `key`. Change the version at each change of the fold or of its rows.
- `read` also gives `undefined` when the log has no event with the id of the mark at its position. A different log, or a log that lost events, then gets a full fold.
- A snapshot is correct only for an append-only log. After a salvage, or a prune of events after the mark, use a new key or `clear`.
- After each redaction, use `clear`, also for an event before the mark. The state can hold the data of each event up to the mark, and `read` does not see the redaction. Then do `snapshot.eraseFreeSpace()`, because the file can have old rows in its free space.
- The rows are valid only in the work of `read`, in one read transaction. When the count of the rows is not the count of the write, the read throws.
- A snapshot is a projection, in the part `fold-snapshot` of its file. A file of a different version of its tables opens with no snapshot.
- `openFoldSnapshot` gives a snapshot in its own file. A broken snapshot file then does not change the log. `foldSnapshot` gives a snapshot on a connection, also in the portable entry.

## The faults of SQLite

`sqliteFault` gives the kind of an error of SQLite and the action that it needs. The function reads the result code, not the text of the message.

```ts
import { sqliteFault } from "@mark1russell7/sqlite";

try {
  log.append(event);
} catch (error) {
  const fault = sqliteFault(error);
  if (fault?.action === "retry") schedule(event);
  else throw error;
}
```

| Action | Kinds | What to do |
| --- | --- | --- |
| `retry` | `busy`, `locked`, `aborted`, `interrupted`, `protocol`, `schema` | Do the work again later. |
| `quarantine` | `corrupt`, `not-a-database` | Move the file away. Make the data again from its source or from a copy. |
| `operator` | `full`, `io`, `read-only`, `cannot-open`, `permission`, `no-memory`, `no-lfs`, `other` | Tell a person: the computer needs more disk space, an access, a path or memory. |
| `bug` | `sql`, `constraint`, `mismatch`, `misuse`, `range`, `too-big`, `not-found`, `internal`, `authorization` | Correct the program. The same work fails again. |

- The function reads the error and then its chain of causes. Thus it finds the fault in a `BrokenLogError`.
- It gives `undefined` for an error that is not of SQLite.
- `SQLITE_FAULT_ACTIONS` is the table of the action of each kind.

## The spans of a connection

The option `trace` of `openDatabase` gives a span to each statement and each transaction. `sqliteTrace` of the entry `@mark1russell7/sqlite/otel` makes the spans on OpenTelemetry. Install `@opentelemetry/api` and `@mark1russell7/otel-ts` for this entry.

```ts
import { openDatabase, transaction } from "@mark1russell7/sqlite";
import { sqliteTrace } from "@mark1russell7/sqlite/otel";

const db = openDatabase("app.db", { trace: sqliteTrace() });
transaction(db, () => db.prepare("INSERT INTO events (body) VALUES (?)").run(body));
```

- Each statement gets a CLIENT span. The span is a child of the active span, with a name, for example `INSERT events`.
- The attributes are `db.system.name`, `db.operation.name`, `db.collection.name` and `db.query.summary`.
- The option `namespace` gives the attribute `db.namespace`: a name of the database, for example `sqliteTrace({ namespace: "store" })`. Do not give a path: a path can hold a user name.
- No attribute holds the SQL text, a literal of the text or a bound value. The span has no `db.query.text`: SQLite can read a double-quoted name as a text value.
- Register the SDK of OpenTelemetry before you open the database, as the docs of OpenTelemetry tell. With no SDK at the `prepare` of a statement, the statement keeps the methods of the driver. A run of it has no cost of the trace. It does not get a span at any time, also after the SDK starts.
- A traced statement with no active span that records gets no span. The cost of the statement is then one check.
- A speed gate holds the cost in CI: with no SDK, the trace adds under 2 % to a prepared read. The workflow `trace-cost.yml` reads 5 jobs with `notSlowerVerdict` of rigor-bench.
- With an SDK, a span adds approximately 2 µs to a statement, and the SDK holds most of that time. The same workflow holds two limits: one for the whole span and one for the part of this package.
- Each transaction gets a CLIENT span, and its statements are children of that span.
- A fault of SQLite sets the status ERROR. The attribute `error.type` is the kind of the fault, for example `busy`.
- The span of `iterate` ends at the last row, at an error or at `return`.
- With `durations: true`, each statement and each transaction adds its time to the histogram `db.client.operation.duration` (`STATEMENT_DURATION`), also with no active span. The attributes are the operation, the table, the namespace and `error.type`. A transaction also has `sqlite.transaction.kind`. The option `meterProvider` sets the provider. The default is off, because the metric adds a cost to each statement.
- `traceConnection` gives a trace to a connection that you opened in a different way, for example an adapter of the entry `/portable`.
- Each prune and each redaction of a log gets an INTERNAL span, for example `prune events`. Its transaction is a child of that span.
- A salvage gives one span `restore events` for the prune records and the low-water times that the new log gets.
- `eraseFreeSpace` gives one span `erase`, with no table.
- The attribute `db.operation.name` is `prune`, `redact`, `restore` or `erase`. The facts of the result are attributes, for example `sqlite.prune.count` and `sqlite.log.head`.
- Each prune, redaction, restore and erase adds its time in seconds to the histogram `sqlite.operation.duration` (`OPERATION_DURATION`). This metric needs no option and no active span.
- Each prune and each redaction also emits a log record through `@mark1russell7/otel-ts/log`. The log record is in the context of the span, so it has the trace id.
- No span and no log record holds an event body or the reason of a redaction.
- The option `loggerProvider` sets the provider of the log records. The default is the global provider of the API.

## The recovery of a broken file

A power cut, a bad disk or a copy of an open file can break a file. These functions find a broken file, move it away and keep its data.

| Function | What it does |
| --- | --- |
| `checkIntegrity(db, { quick, limit })` | It does `PRAGMA integrity_check` or `quick_check`, and gives `{ ok, problems }`. A file that is not a database gives a problem, not an error. |
| `checkIntegrityInBackground(path, { quick, limit, signal, isolation, priority })` | It does the same check in a worker thread or in a child process, on its own read-only connection. The event loop of the caller continues. |
| `quarantine(path)` | It moves the file and its WAL, SHM and journal files into a new folder `<name>.broken-<time>`. |
| `openOrQuarantine(path, open)` | It opens the file. When the file is broken, it moves the file into quarantine and opens an empty file. |
| `salvageEventLog(source, log, { parse })` | It reads the readable events of a broken log, and appends them to a new log. The new log also gets the prunes and the redactions. |
| `snapshot(db, path, { mode })` | It writes a consistent copy of an open database with `VACUUM INTO`, and then replaces the file at the path. With `mode`, for example `0o600`, the file has these rights before its first byte. |
| `copyDatabases(from, to)` | It copies each database of a folder with `snapshot`, checks each copy, and gives its facts. |
| `copyFolder(from, to)` | It copies each file of a folder, the databases with `snapshot`, checks each copy, and gives one record for each file. |
| `checkDatabases(folder)` | It checks each database of a folder, and gives its facts. |
| `openCheckedEventLog(path, parse)` | It opens a log after a check of its file. It recovers a broken file in steps that a crash does not break. |
| `listRecoveries(path)` | It gives each recovery of `openCheckedEventLog` from the records in the quarantine folders. |

```ts
import { checkIntegrity, eventLog, IntegrityError, openDatabase, openOrQuarantine, salvageEventLog } from "@mark1russell7/sqlite";

const open = (path: string) => {
  const db = openDatabase(path, { busyTimeoutMs: 5000 });
  try {
    const integrity = checkIntegrity(db, { quick: true });
    if (!integrity.ok) throw new IntegrityError(integrity.problems);
    return { db, log: eventLog(db, { parse }) };
  } catch (error) {
    db.close();
    throw error;
  }
};

const { value, quarantined } = openOrQuarantine("data/app.db", open);
if (quarantined?.database !== undefined) {
  const salvaged = salvageEventLog(quarantined.database, value.log, { parse });
  report(salvaged.added, salvaged.lost, salvaged.lostUncertain === true, salvaged.problems);
}
```

- Close each connection to a file before its quarantine. The WAL file moves before the main file, so a new file does not get the old WAL.
- `openOrQuarantine` starts the quarantine only for the kinds `corrupt` and `not-a-database`. An `IntegrityError` has the kind `corrupt`.
- `open` must close its connection when it throws. Each other error goes to the caller.
- `salvageEventLog` opens the broken file read-only. After a broken page, it seeks the next position that it can read. A hole of a prune costs no time.
- It compares the events with an index of the log, because SQLite does not report each fault in a read. `lost` is the count of the positions that only the index has.
- `lostUncertain` is `true` when that count is not certain, for example when no index is readable. So do not use `lost === 0` alone as the sign of a whole log.
- The new log gets the stub of each redacted event, the prune records and the low-water times. Thus a late copy of a removed event gives `pruned`, and a late copy of a redacted event gives `redacted`.
- The new log gives new positions to the events. A prune record keeps the positions of the broken log.
- When the low-water times are not readable, the complete prunes of the records give theirs. `problems` tells it.
- `snapshot` does not stop the writers. Use it for a backup or for a copy to a different computer.
- `snapshot` throws when its path has an old WAL file or journal with content. SQLite plays such a file into the new copy, and the copy then has the old data.

### The checked open of a log

`openCheckedEventLog` opens a log in its own file after an integrity check. It moves a broken file into quarantine, and a new file gets each readable event.

```ts
import { openCheckedEventLog } from "@mark1russell7/sqlite";

const opened = openCheckedEventLog("data/events.db", parse, { busyTimeoutMs: 5000 });
if (opened.kind === "recovered" && (opened.salvage.lost > 0 || opened.salvage.lostUncertain)) report(opened.cause, opened.quarantined.folder, opened.salvage);
const { log } = opened;
```

| `kind` | What the function found | The other fields |
| --- | --- | --- |
| `created` | No file. The log is a new file. | None |
| `opened` | A file that passed its check. | `integrity` |
| `recovered` | A broken file. It is in quarantine, and the new file has each event that the salvage kept. | `cause`, `quarantined`, `salvage: { kept, lost, problems }`, with `lostUncertain: true` when the count `lost` is not certain |
| `orphan-journal` | A WAL, SHM or journal file with no database file. It is in quarantine, and the log is a new file. | `quarantined` |
| `unchecked` | With `check: false`, a file that opened with no fault. The function did no integrity check. | None |

The recovery has four steps, and each step can be done again:

1. The salvage reads each readable event of the broken file into the file `<path>.salvage-tmp`.
2. The record `<path>.recovery.json` marks the salvage complete. It keeps the cause, the counts and the quarantine folder.
3. The broken file and its WAL, SHM and journal files move into the quarantine folder. The main file goes last.
4. The salvage file takes the path, and the record moves into the quarantine folder.

- A crash before step 2 leaves the broken file at the path. The next open starts the recovery again.
- A crash after step 2 leaves the record. The next open completes the steps 3 and 4 with the same folder and the same counts.
- The option `check` sets the check. The default is `{ quick: true }`, and `{ quick: false }` does the full `integrity_check`.
- A failed check and the fault kinds `corrupt` and `not-a-database` start a recovery. Each other error goes to the caller, for example a lock that is not free.
- With `readOnly`, the function moves nothing. A failed check throws an `IntegrityError`, and a fault throws its error.
- The function closes each connection before each rename, because Windows does not rename an open file.
- The read-only salvage can leave an empty WAL and SHM file next to the broken file. These files also go into quarantine.
- After a crash, the `cause` of a fault comes from the record. Its `error` is a new `Error` with the message of SQLite.
- Only one process at a time can recover a file.

### The telemetry of a recovery

These functions have the option `telemetry`. With it, each check, quarantine, salvage, recovery and snapshot has a span, a duration metric and a log record. `fileTelemetry()` of `@mark1russell7/sqlite/otel` makes the option:

```ts
import { openCheckedEventLog } from "@mark1russell7/sqlite";
import { fileTelemetry } from "@mark1russell7/sqlite/otel";

const opened = openCheckedEventLog("data/events.db", parse, { telemetry: fileTelemetry() });
```

- The span, for example `file recovery`, is a child of the active span. The salvage of a recovery is a child of its span.
- The histogram `sqlite.file.operation.duration` (`FILE_OPERATION_DURATION`) has the time in seconds, with `db.operation.name` and `sqlite.file.outcome`. Its count with the operation `recovery` is the count of recoveries by outcome.
- A broken file or an error sets the status ERROR and gives an error record, with the kind of the fault as `error.type`. Make an alert on the operation `recovery`.
- No span, metric or log record holds a path, the name of a file or the message of a problem.

### A check after the open

The check reads the whole file, so its time increases with the size of the file. An app can open with no check, and do the check in a worker thread after the open:

```ts
import { checkIntegrityInBackground, openCheckedEventLog } from "@mark1russell7/sqlite";

const opened = openCheckedEventLog("data/events.db", parse, { busyTimeoutMs: 5000, check: false });
const stop = new AbortController();
const integrity = await checkIntegrityInBackground("data/events.db", { quick: true, signal: stop.signal });
if (!integrity.ok) report(integrity.problems);
```

- With `check: false`, the open still recovers a file with a fault of the kind `corrupt` or `not-a-database`, and a WAL file with no database file.
- A file with a broken page can open with no fault. Then only a check finds the broken page.
- `checkIntegrityInBackground` gives the same `{ ok, problems }` as `checkIntegrity`. A path with no file rejects the promise.
- With WAL, the check does not stop the writers. It examines the commits before its start.
- The WAL file grows during the check, because a checkpoint does not go past the start of a reader.
- An abort of the signal stops the worker, and the promise rejects with the reason of the signal.
- SQLite does not stop in the middle of a pragma. Thus the thread ends at the end of the pragma, and an exit of the process waits for it.
- With `isolation: "process"`, the check operates in a child process (`CHECK_ISOLATIONS` has the two values). An abort stops the child at once, and the exit of the process does not wait. The child stops itself when its parent is gone.
- `priority` is the nice value of the child, from 0 to 19. The default is 19 (`LOWEST_PRIORITY`): each other program gets the processor first. It applies only to a child process.
- The child does not get `NODE_OPTIONS`. Thus a preload of the app, for example an agent of a monitor, does not start in it.
- A failed check does not move the file. To recover the file, the app does a next open with the check, for example at the next start.

`listRecoveries(path)` gives each recovery from the records in the quarantine folders. A caller can report each recovery at each start:

```ts
import { listRecoveries } from "@mark1russell7/sqlite";

for (const entry of listRecoveries("data/events.db")) {
  if (entry.kind === "no-read") report(entry.problem);
  else log.append({ id: `recovered:${entry.id}`, at: entry.at, type: entry.kind, lost: entry.kind === "recovered" ? entry.salvage.lost : 0 });
}
```

- `id` is the name of the quarantine folder. It stays the same when the data folder moves, so a report with this id is the same report at each start.
- Make the report only from the fields that do not change, for example `id`, `at` and the counts. The log gives a conflict for one id with a different body.
- A stop after the open and before the report of the caller does not lose the report. The next start reports it.
- The entries are in the sequence of `at`, and then of `id`. The option `folder` reads the quarantine folders of a different folder.
- A folder with no record, or with a record that does not parse, gives an entry of the kind `no-read` with its `problem`. These entries go last.
- A recovery that is not complete is not in the list. The next open completes it, and then the list has it.

### The copy of a folder

`copyDatabases` copies the databases of a folder while programs write to them. Use it to move the stores of a service to a different computer. `checkDatabases` reads the same facts again on the target:

```ts
import { checkDatabases, copyDatabases } from "@mark1russell7/sqlite";

const sent = copyDatabases("data", "to-send");
// Move the folder to-send to the different computer, and start the check there.
const received = checkDatabases("received");
```

- The facts of a database are its `name`, its size in `bytes`, its `problem`, the `fault` kind and the count of `rows` of each table. The way was good when the two lists are equal.
- The function finds a database by the first bytes of its file, not by its name. Thus it does not copy a settings file or a key from the same folder.
- Each copy is one consistent state with the rows of the WAL file. The states of two databases can be from different times.
- A new target folder and each copy have owner-only rights. A target folder that is there keeps its rights.
- The copy replaces no file. When one name is in use in the target, the function throws before the first copy.
- A file that the process cannot read gives facts with a `problem`, not a silent gap. A file that goes away during the read gives no facts.
- `busyTimeoutMs` sets the wait for the lock of a writer. The default is 10 seconds.
- A copy that fails stops the function. The error names the database, and its `cause` is the error of SQLite.
- A broken database gives a `problem` in the facts of `checkDatabases`, not an error.
- The check also finds a last page that is cut. SQLite reads the lost bytes as zeros, and `PRAGMA integrity_check` tells no problem.
- The two functions are synchronous, and they hold the event loop. Start them in a program of its own, not in a service.

`copyFolder` copies the databases and also each other file at the top of the folder. Use it to move the full state of a service that runs:

```ts
import { copyFolder } from "@mark1russell7/sqlite";

const { ok, files, skipped } = copyFolder("data", "to-send");
if (!ok) console.error(files.filter((file) => file.problem !== null));
```

- A record has the facts of a database, the `kind` (`database` or `file`) and the `code` of an error of the file system, for example `EACCES`.
- A file with a problem does not stop the copy of the other files. The result is then not `ok`, and the target has no file with that name.
- Each copy gets its check under a temporary name that ends in `.part`. Only a good copy gets the name of its file.
- The check of a database reads the integrity and the count of rows of each table in one read transaction.
- The function copies the bytes of each other file, and then compares them with the file. A program can append to the file during the copy. A different change gives a problem.
- The function also copies a settings file with a key. To leave such files out, use `copyDatabases`.
- The `-wal`, `-shm` and `-journal` files of a database get no copy, because the copy of the database has their rows.
- The function does not go into folders and does not follow links. Their names are in `skipped`.

The option `telemetry` gives the work spans, a duration metric and a log record. `folderTelemetry()` of `@mark1russell7/sqlite/otel` makes it:

- The span `folder copy` or `folder check` is a child of the active span. It has the count of files, their size and the count of problems.
- Each database gets a child span with its size and its counts of tables and rows.
- The histogram `sqlite.folder.database.duration` has the time of each database in seconds, with `db.operation.name`. A problem adds `error.type`.
- Each other file of `copyFolder` gets the child span `folder copy file` with its size. The histogram `sqlite.folder.file.duration` has its time.
- A problem or an error sets the status ERROR and gives an error record. The `error.type` is the kind of the fault, for example `corrupt`, or the code of the file system, for example `ENOENT`.
- No span, metric or log record holds a path, the name of a file or a table, or the message of a problem.

## The portable entry

The entry `@mark1russell7/sqlite/portable` has the migrations, the projections, the transactions, the checkpoint, the clear, the event log and the snapshot of a fold. It imports no module of Node.js. Thus it operates in a browser too.

These functions take a `SqlConnection`: the part of a connection that the package uses. It has `exec`, `prepare` and `isTransaction`. Its statements have `get`, `all`, `run` and `iterate`. `DatabaseSync` of `node:sqlite` has these members. For a different driver, write a small adapter.

```ts
import { eventLog, migrate, type SqlConnection } from "@mark1russell7/sqlite/portable";

const db: SqlConnection = adapter(driver);
migrate(db, steps);
const log = eventLog(db, { parse });
```

- A read does not round an integer. For an integer above 2^53 - 1, `node:sqlite` and the adapter of sql.js throw, and the adapter of SQLite in WebAssembly gives a `bigint`. Read such a column with `CAST (x AS TEXT)`.
- An adapter gives each row as an object with one field for each column. `get` gives `undefined` when the result has no rows.
- `run` gives a `SqlChanges`: the number of changed rows and the id of the last added row.
- `isTransaction` is true from `BEGIN` to the end of the transaction. A driver without it can use `sqlite3_get_autocommit`, which gives 0 in a transaction.
- `Migration<D>` and `ProjectionOptions<D>` take the type of the connection. Thus each step gets the full connection of the driver. In this entry, the default is `SqlConnection`. In the main entry, the default is `DatabaseSync`.
- `openEventLog`, the faults and the recovery stay in the main entry, because they need Node.js.
- A test of the package follows each import of the entry, also each `import type`. It fails when the entry gets to a module out of the package. Thus a browser app needs no `@types/node`.

### SQLite in WebAssembly

`wasmConnection` is the adapter for [`@sqlite.org/sqlite-wasm`](https://www.npmjs.com/package/@sqlite.org/sqlite-wasm). Its types are structural, so this package does not depend on that package.

```ts
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { eventLog, migrate, wasmConnection } from "@mark1russell7/sqlite/portable";

const sqlite3 = await sqlite3InitModule();
const db = wasmConnection(sqlite3, new sqlite3.oo1.DB(":memory:", "c"));
migrate(db, steps);
const log = eventLog(db, { parse });
db.close();
```

- The connection keeps one compiled statement for each SQL text. `close` finalizes each statement, and then closes the database.
- Each call reads the full result and then resets its statement. Thus `iterate` gives an array, not a stream.
- The tests of the package run the migrations, the projections, the transaction and the event log on the real driver.
- With Vite, exclude `@sqlite.org/sqlite-wasm` from `optimizeDeps`, as the README of that package tells.

### sql.js

`sqlJsConnection` is the adapter for [`sql.js`](https://www.npmjs.com/package/sql.js). Its types are structural, so this package does not depend on that package.

```ts
import initSqlJs from "sql.js";
import { migrate, sqlJsConnection } from "@mark1russell7/sqlite/portable";

const SQL = await initSqlJs();
const db = sqlJsConnection(new SQL.Database(bytes));
migrate(db, steps);
db.close();
```

- sql.js keeps the database in memory. To keep the changes, the app writes the bytes of `export()` to a file.
- sql.js gives each integer as a JavaScript number. A `bigint` parameter must be a safe integer, else the call throws a `RangeError`.
- sql.js has no call for the state of the transaction. Thus `isTransaction` starts a `BEGIN`. SQLite refuses it in a transaction, and else a `ROLLBACK` ends it at once.
- Each call compiles its statement and frees it after the call. An `export()` of sql.js frees each statement of the database, so the connection keeps none. A statement from `prepare` operates after a save.
- `iterate` gives an array, as in `wasmConnection`. `close` closes the database.
- The tests of the package run one suite of the portable entry on `node:sqlite`, SQLite in WebAssembly and sql.js.

## Tables as data

Some data live in git as JSON files, with one list of flat rows for each table. The entry `@mark1russell7/sqlite/tables` has the schema of such tables as data. It imports no module, so it operates in a browser too.

```ts
import { tableProblems, tableSql, tableText, type TableSpecs } from "@mark1russell7/sqlite/tables";

const specs = {
  packages: { key: ["name"], required: { name: "text", kind: ["client", "server"] } },
  usage: {
    key: ["package", "day"],
    required: { package: "text", day: "day", value: "count" },
    references: { package: { table: "packages", field: "name" } },
  },
} satisfies TableSpecs;

const problems = tableProblems(specs, { packages, usage }); // [] for valid tables
const text = tableText(specs.usage, usage); // the rows in the order of the key
db.exec(tableSql(specs)); // STRICT tables with the same rules
```

- The kinds of a field are `text`, `value`, `url`, `day`, `time`, `count`, `order` and a list of permitted texts.
- `tableProblems` gives one text for each problem. It checks the fields and the keys first, and then the references.
- A reference names a field that is the full key of its table, or one of its `unique` fields.
- `tableSql` gives the same rules as checks of SQLite. A property test puts the same rows into both.
- SQLite checks a reference at the end of the transaction, and only with `PRAGMA foreign_keys = ON`. `node:sqlite` sets it by default.
- One rule differs: SQLite changes a number in a text column to its text, and `tableProblems` refuses it.

## The experimental warning

Node.js 22 writes "SQLite is an experimental feature" to the standard error at the first load of `node:sqlite`. The entry `@mark1russell7/sqlite/warning` removes only that warning. The entry does not import `node:sqlite`.

```ts
import { quietSqliteWarning } from "@mark1russell7/sqlite/warning";

quietSqliteWarning();
const { openDatabase } = await import("@mark1russell7/sqlite");
```

A static import of `node:sqlite` loads before the code of the module. Thus import the database code after the filter, with `import()`. The function gives a function that removes the filter.

## The small exports

These values are for tools, tests and adapters. Most apps do not need them.

| Name | Entry | What it is |
| --- | --- | --- |
| `userVersion` | main, `/portable` | The pragma `user_version` of a connection. `schemaVersion` also reads the version of a part. |
| `SCHEMA_VERSIONS_TABLE` | main, `/portable` | The name of the table with the version of each part. |
| `FOLD_SNAPSHOT_PART`, `FOLD_SNAPSHOT_SCHEMA_VERSION` | main, `/portable` | The part and the schema version of the tables of a fold snapshot. |
| `databaseNames` | main | The names of the databases in a folder, from the first bytes of each file. |
| `databaseFacts` | main | The facts of one database of a folder, as `checkDatabases` gives them. |
| `statementFacts` | main, `/portable` | The operation, the table and the summary of an SQL text, with no literal. A `SqlTrace` of your own uses it. |
| `checkpointRound` | main | One round of the worker of checkpoints, as a plain function with its effects as parameters. It is for tests. |
| `now` of `quarantine` | main | An option: the time in the name of the quarantine folder. It is for tests. |
| `tracer` of each function of `/otel` | `/otel` | An option: the tracer of the spans. The default is the tracer `SQLITE_TRACER` of the global provider. |
| `CHECKPOINT_REQUEST_DURATION`, `FOLDER_DATABASE_DURATION`, `FOLDER_FILE_DURATION` | `/otel` | The names of the other duration metrics. |
| `compareRows`, `tableKey`, `specProblems` | `/tables` | The order of two rows, the text of the key of a row, and the problems of a schema itself. |
| `SQLITE_WARNING`, `isSqliteWarning` | `/warning` | The text of the experimental warning, and the test of a warning. |
