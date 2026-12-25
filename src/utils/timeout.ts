/**
 * Identifies a deadline failure separately from a policy or navigation error.
 */
export class OperationTimeoutError extends Error {
  /**
   * Creates a typed deadline error without parsing human-readable messages.
   * @param description Operation name.
   * @param timeoutMs Elapsed deadline in milliseconds.
   */
  constructor(description: string, timeoutMs: number) {
    super(`${description} timed out after ${timeoutMs}ms`);
    this.name = "OperationTimeoutError";
  }
}

/**
 * Bounds the wait for an operation without changing its result.
 * @param operation The operation to await.
 * @param timeoutMs Deadline in milliseconds.
 * @param description Operation name for diagnostics.
 * @returns The operation's result before the deadline.
 */
export async function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  description: string,
): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_resolve, reject) => {
        timeout = setTimeout(() => {
          reject(new OperationTimeoutError(description, timeoutMs));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}
