/** How long a screen nobody touches waits before try number `attempt`: 3 s, doubling up to a minute. */
export function retryDelay(attempt) {
  const n = Math.max(1, Math.floor(Number(attempt)) || 1);
  return Math.min(60_000, 3000 * 2 ** Math.min(n - 1, 10));
}
