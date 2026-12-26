import type { Awaitable } from '../domain/persistence.js';
export const DEFAULT_KERNEL_OPERATION_FINISH_TIMEOUT_MS = 15_000;
// The native owner explicitly rejects a finish while SDK context setup is in flight.
// Retrying that rejected control acknowledgement never repeats the original UI action.
export async function finishKernelOperation<T>(
  finish: () => Promise<T>,
  guard: () => Awaitable<void>,
  options: { now?: () => number; wait?: () => Promise<void>; timeoutMs?: number } = {},
): Promise<T> {
  const now = options.now ?? Date.now;
  const wait = options.wait ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 100)));
  const timeoutMs = options.timeoutMs ?? DEFAULT_KERNEL_OPERATION_FINISH_TIMEOUT_MS;
  const maxAttempts = Math.max(2, Math.ceil(timeoutMs / 100) + 2);
  const started = now();
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    await guard();
    if (now() < started || now() - started > timeoutMs) {
      throw Error('KERNEL_OPERATION_FINISH_TIMEOUT');
    }
    try {
      const result = await finish();
      await guard();
      return result;
    } catch (error) {
      await guard();
      if (!(error instanceof Error) || error.message !== 'KERNEL_OPERATION_STILL_IN_FLIGHT')
        throw error;
    }
    await wait();
  }
  throw Error('KERNEL_OPERATION_FINISH_TIMEOUT');
}
