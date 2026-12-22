/**
 * Online authorization timing.
 *
 * The application may only operate while the server has confirmed it within
 * the last `maxAuthorizationAgeMs`. Nothing here is a secret and nothing here
 * can grant access; it only controls how often the client asks.
 */

const configured = Number(import.meta.env.VITE_ONLINE_HEARTBEAT_MS);

export const ONLINE_CONFIG = {
  endpoint: '/api/authorize',

  /** Hard limit: no confirmation for this long means locked. */
  maxAuthorizationAgeMs: 10_000,

  /**
   * Time between confirmations. Override with VITE_ONLINE_HEARTBEAT_MS;
   * bounded so it can neither flood the endpoint nor outlast the hard limit.
   */
  heartbeatMs: Math.min(8_000, Math.max(2_000, configured || 5_000)),

  /** Quicker follow-up after a failure, so a brief blip does not lock. */
  retryMs: 2_000,

  /** Per-request timeout. */
  requestTimeoutMs: 4_000,
} as const;
