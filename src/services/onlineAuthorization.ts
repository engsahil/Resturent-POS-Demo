/**
 * Strict online-only authorization.
 *
 * The server grants a short lease; every database access requires a live one
 * (see `openDatabase`). The lease exists only in this tab's memory: it is
 * never written to storage, so a refresh, a cached bundle or a copied browser
 * profile always starts with no authorization at all.
 *
 *  - The lease is dated from when the request was SENT, so a slow answer
 *    cannot stretch it, and each answer must echo that request's nonce.
 *  - Age is measured on both the monotonic and the wall clock. The monotonic
 *    clock may stop during system sleep and the wall clock can be changed by
 *    the user; taking the larger of the two covers both.
 *  - Validity is computed when it is needed. Timers only drive the heartbeat
 *    and the lock screen, so a throttled or frozen timer grants nothing.
 *  - A tab whose lease lapsed while its timers were suspended (background
 *    tab, print dialog, sleep) gets one fresh check before being refused.
 */

import { ONLINE_CONFIG } from '@/config/online.config';
import { createId } from '@/utils/id';

export type OnlineStatus =
  /** No live lease, and the server has not refused or failed yet. */
  | 'checking'
  | 'authorized'
  | 'locked';

export class OnlineAuthorizationError extends Error {
  constructor() {
    super('This action needs an active online connection. Nothing was saved.');
    this.name = 'OnlineAuthorizationError';
  }
}

type Listener = (status: OnlineStatus) => void;

let lease: { monotonic: number; wall: number } | null = null;
let lastCheckFailed = false;
let inFlight: Promise<boolean> | null = null;

let started = false;
let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
let expiryTimer: ReturnType<typeof setTimeout> | undefined;

const listeners = new Set<Listener>();
let published: OnlineStatus = 'checking';

function leaseAge(): number {
  if (!lease) return Infinity;
  return Math.max(
    performance.now() - lease.monotonic,
    Math.abs(Date.now() - lease.wall),
  );
}

function isAuthorized(): boolean {
  return leaseAge() < ONLINE_CONFIG.maxAuthorizationAgeMs;
}

export function getOnlineStatus(): OnlineStatus {
  if (isAuthorized()) return 'authorized';
  return lastCheckFailed ? 'locked' : 'checking';
}

function publish(): void {
  const next = getOnlineStatus();
  if (next === published) return;
  published = next;
  for (const listener of listeners) listener(next);
}

async function check(): Promise<boolean> {
  const nonce = createId();
  const sentAt = { monotonic: performance.now(), wall: Date.now() };
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    ONLINE_CONFIG.requestTimeoutMs,
  );

  try {
    const response = await fetch(`${ONLINE_CONFIG.endpoint}?nonce=${nonce}`, {
      method: 'POST',
      cache: 'no-store',
      signal: controller.signal,
    });
    const body = (response.ok ? await response.json() : null) as {
      authorized?: unknown;
      nonce?: unknown;
    } | null;

    lastCheckFailed = !(body?.authorized === true && body.nonce === nonce);
    if (!lastCheckFailed) lease = sentAt;
  } catch {
    lastCheckFailed = true;
  } finally {
    clearTimeout(timeout);
  }

  publish();
  schedule();
  return isAuthorized();
}

/** Ask the server now. Concurrent callers share one request. */
export function checkOnlineAuthorization(): Promise<boolean> {
  inFlight ??= check().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/**
 * Gate for protected operations. Free while the lease is live; otherwise asks
 * the server once and throws unless it confirms. Never waits for connectivity
 * to return, so nothing is queued up to run later.
 */
export async function requireOnlineAuthorization(): Promise<void> {
  if (isAuthorized()) return;
  if (await checkOnlineAuthorization()) return;
  throw new OnlineAuthorizationError();
}

export function subscribeOnlineStatus(listener: Listener): () => void {
  listeners.add(listener);
  listener(published);
  return () => listeners.delete(listener);
}

/** Arm the next heartbeat and the moment the current lease runs out. */
function schedule(): void {
  if (!started) return;
  clearTimeout(heartbeatTimer);
  clearTimeout(expiryTimer);

  const age = leaseAge();
  if (isAuthorized()) {
    expiryTimer = setTimeout(
      onExpiry,
      Math.ceil(ONLINE_CONFIG.maxAuthorizationAgeMs - age),
    );
  }

  // Hidden tabs stop asking; their lease simply lapses. They ask again the
  // moment they are looked at, or if something in them needs the database.
  if (document.hidden) return;

  const delay = !lastCheckFailed
    ? Math.max(0, ONLINE_CONFIG.heartbeatMs - age)
    : isAuthorized()
      ? ONLINE_CONFIG.retryMs
      : ONLINE_CONFIG.heartbeatMs;
  heartbeatTimer = setTimeout(() => void checkOnlineAuthorization(), delay);
}

function onExpiry(): void {
  if (isAuthorized()) return schedule(); // timers may fire a moment early
  publish();
  if (!document.hidden) void checkOnlineAuthorization();
}

/** The tab was shown, focused, restored, or connectivity changed. */
function onWake(): void {
  publish();
  if (document.hidden) return;
  // Focus and visibility events arrive together and often; do not re-ask
  // when the server answered within the last second.
  if (lastCheckFailed || leaseAge() > 1_000) void checkOnlineAuthorization();
}

export function startOnlineAuthorization(): void {
  if (started) return;
  started = true;

  document.addEventListener('visibilitychange', onWake);
  for (const event of ['focus', 'pageshow', 'online', 'offline']) {
    window.addEventListener(event, onWake);
  }
  void checkOnlineAuthorization();
}
