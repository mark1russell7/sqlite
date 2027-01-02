/**
 * A read of a file that does not drop the locks of this process. SQLite uses POSIX locks on Linux and macOS.
 * There, the close of a descriptor drops each lock that the process has on that file, also through a different descriptor.
 * Thus a plain open and close of a database file breaks a connection that the same process has open.
 *
 * @packageDocumentation
 */
import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";

/**
 * This function gives the descriptors that this process has open. With no list, a plain read can drop a lock with no sign of
 * it, so the function throws. The error has no code of the file system: the folder of the list is absent, not the file.
 */
function openDescriptors(): number[] {
  try {
    return readdirSync("/dev/fd").map(Number);
  } catch (error) {
    throw new Error("This process cannot read the list of its open files in /dev/fd. A read with no list can drop the file locks of a connection. Mount /proc, and on Linux make the link /dev/fd to /proc/self/fd.", { cause: error });
  }
}

/** This function gives a descriptor of this process that can read the file. Windows has no list of them, and no such lock. */
function openDescriptor(path: string): number | undefined {
  if (process.platform === "win32") return undefined;
  const file = statSync(path, { bigint: true });
  return openDescriptors().find((fd) => {
    try {
      const open = fstatSync(fd, { bigint: true });
      if (open.ino !== file.ino || open.dev !== file.dev) return false;
      readSync(fd, Buffer.alloc(1), 0, 1, 0);
      return true;
    } catch {
      // The descriptor of the list itself is closed again, or a descriptor is for writes only
      return false;
    }
  });
}

/**
 * This function gives `work` a descriptor for reads of a file, and gives the result of `work`. When this process has the
 * file open, `work` gets that descriptor, and the function does not close it. Else the function opens and closes the file.
 *
 * `work` must be synchronous, it must give each read a position, and it must not close the descriptor.
 *
 * @param path - The path of the file.
 * @param work - The function that reads the file.
 */
export function withReadDescriptor<T>(path: string, work: (fd: number) => T): T {
  const held = openDescriptor(path);
  if (held !== undefined) return work(held);
  const fd = openSync(path, "r");
  try {
    return work(fd);
  } finally {
    closeSync(fd);
  }
}
