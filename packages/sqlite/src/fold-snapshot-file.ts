/**
 * The snapshot of a fold in its own file, next to the file of its log.
 *
 * @packageDocumentation
 */
import { checkpoint, checkPages, setAutocheckpoint, type CheckpointMode, type Checkpointed } from "./checkpoint.ts";
import { openDatabase, type OpenOptions } from "./database.ts";
import { eraseFreeSpace } from "./erase.ts";
import { foldSnapshot, type FoldSnapshot } from "./fold-snapshot.ts";

/** A snapshot that owns its connection: `openFoldSnapshot` gives it. */
export interface FoldSnapshotFile extends FoldSnapshot {
  /** This function does a checkpoint of the file of the snapshot, and gives its result. The rules of `checkpoint` apply. */
  checkpoint(mode?: CheckpointMode): Checkpointed;
  /**
   * This function sets the pragma `wal_autocheckpoint` of the connection of the snapshot. The rules of `setAutocheckpoint`
   * apply. With the value 0, a write in chunks does no checkpoint after each transaction, unless its option `checkpoint` is true.
   */
  setAutocheckpoint(pages: number): void;
  /**
   * This function removes each old byte from the free space of the snapshot file. Do it after the `clear` of a snapshot
   * that held removed data. The rules of `eraseFreeSpace` apply.
   */
  eraseFreeSpace(): Checkpointed;
  /** This function closes the connection of the snapshot. */
  close(): void;
}

/**
 * This function opens a snapshot in its own file, and makes the file when it is not there. `:memory:` gives a snapshot
 * with no file. The rules of `foldSnapshot` apply.
 *
 * A separate file keeps the writes of the snapshot out of the file of the log. A broken snapshot file then does not
 * change the log.
 *
 * The snapshot owns its connection. Thus its members `checkpoint` and `setAutocheckpoint` are the only access to the checkpoint
 * of its file. A caller that does the checkpoints in a different thread, for example with `startCheckpointWorker`, turns the
 * automatic checkpoint off. Then a write in chunks also leaves the checkpoints to that thread.
 *
 * @param path - The path of the file, or `:memory:`.
 * @param options - The pragmas of the connection. The defaults are the defaults of `openDatabase`.
 */
export function openFoldSnapshot(path: string, options: OpenOptions = {}): FoldSnapshotFile {
  const db = openDatabase(path, options);
  try {
    const store = foldSnapshot(db);
    let pages = options.autocheckpointPages ?? -1;
    return {
      ...store,
      writeInChunks(key, mark, rows, chunks) {
        return store.writeInChunks(key, mark, rows, pages === 0 ? { ...chunks, checkpoint: chunks?.checkpoint ?? false } : chunks);
      },
      checkpoint(mode?: CheckpointMode) {
        return checkpoint(db, mode);
      },
      setAutocheckpoint(value: number) {
        setAutocheckpoint(db, value);
        pages = checkPages(value);
      },
      eraseFreeSpace() {
        return eraseFreeSpace(db);
      },
      close() {
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
