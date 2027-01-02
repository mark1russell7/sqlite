/**
 * The push lock of the arm `git`: a file with the process id of its holder. A hard link makes the file, so the lock
 * has its process id from its first instant, and two writers do not get it at the same time.
 */
import { linkSync, readFileSync, rmSync, writeFileSync } from "node:fs";

/** This function stops the thread for `ms` milliseconds, with no process start and no busy loop. */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** This function tells if a process runs. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** This function makes the file `lock` from the file `own`, and tells if it did. It does not replace a file. */
function link(own: string, lock: string): boolean {
  try {
    linkSync(own, lock);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return false;
  }
}

/** This function tells if the holder of a lock does not run. A lock that went away has no holder. */
function dead(lock: string): boolean {
  let text: string;
  try {
    text = readFileSync(lock, "utf8");
  } catch {
    return false;
  }
  const pid = Number(text);
  return Number.isInteger(pid) && pid > 0 && !alive(pid);
}

/** The path of the lock of the removal of a dead lock. */
export const breakerOf = (lock: string): string => `${lock}.break`;

/**
 * This function takes the lock. A waiter removes the lock of a holder that does not run. Only the waiter with the second
 * lock `breakerOf(lock)` does so, and it reads the holder again first. Without that, two waiters read the same dead holder,
 * and the second one removes the new lock of the first one. The second lock comes from this function too, so it also goes
 * from a dead holder to the next waiter.
 */
export function takeLock(lock: string, timeoutMs = 300_000): void {
  const end = Date.now() + timeoutMs;
  const own = `${lock}.${String(process.pid)}`;
  writeFileSync(own, String(process.pid));
  try {
    while (!link(own, lock)) {
      if (dead(lock)) {
        const breaker = breakerOf(lock);
        takeLock(breaker, Math.max(0, end - Date.now()));
        try {
          if (dead(lock)) rmSync(lock, { force: true });
        } finally {
          freeLock(breaker);
        }
      }
      if (Date.now() > end) throw new Error(`The push lock ${lock} stayed taken for ${String(timeoutMs)} ms.`);
      pause(2);
    }
  } finally {
    rmSync(own, { force: true });
  }
}

/** This function gives the lock free. */
export function freeLock(lock: string): void {
  rmSync(lock, { force: true });
}
