/** This function tells if a value is a promise, or an object or a function with a method `then`. */
function isThenable(value: unknown): boolean {
  return ((typeof value === "object" && value !== null) || typeof value === "function") && typeof (value as { then?: unknown }).then === "function";
}

/**
 * This function throws a `TypeError` with the text when a value is a promise. The caller does not wait for the promise.
 * Thus the function handles a later rejection, because an unhandled rejection stops the process. It does not call the
 * `then` of a different object, because some objects start their work at that call.
 */
export function refusePromise(value: unknown, text: string): void {
  if (!isThenable(value)) return;
  if (value instanceof Promise) value.catch(() => undefined);
  throw new TypeError(text);
}
