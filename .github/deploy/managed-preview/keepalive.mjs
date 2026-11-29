// Status-only heartbeat. It carries no application credentials or user data.
// Keep the external visit distinct from the hosting platform's own health URL.
// The exact Nginx liveness location still forwards only to the same stateless
// handler. The fixed marker carries no identity and never wakes the database.
const LIVE_URL = 'https://nkw-arijit634.mytunnel.org/_preview/live?monitor=availability';
const MAX_DELAY_MS = 120_000;
class LivenessFailure extends Error {
  constructor(status, type, cache) {
    super('preview_liveness_unavailable');
    this.status = status;
    this.type = type;
    this.cache = cache;
  }
}
export function inWindow(milliseconds) {
  if (!Number.isFinite(milliseconds)) return false;
  const date = new Date(milliseconds + 330 * 60_000);
  const minute = date.getUTCHours() * 60 + date.getUTCMinutes();
  // Cloudflare scheduledTime can carry seconds/milliseconds within the cron minute.
  // Staleness is checked separately before dispatch; the approved window is minute-based.
  return minute === 530 || (minute >= 540 && minute <= 1430 && minute % 10 === 0);
}
export async function heartbeat(event, env, fetcher = fetch, now = Date.now()) {
  if (env.ENABLED !== 'true' || !inWindow(event.scheduledTime) ||
      now < event.scheduledTime || now - event.scheduledTime > MAX_DELAY_MS) return 'skipped';
  const response = await fetcher(LIVE_URL, {
    method: 'GET', redirect: 'manual', credentials: 'omit', cache: 'no-store',
    signal: AbortSignal.timeout(8_000), headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
  });
  // Do not follow redirects or retain response bodies, including failures.
  if (response.body) await response.body.cancel();
  // Hosting startup/interstitial HTML can also return 200. Only the actual
  // status endpoint's JSON representation qualifies as a successful check.
  const type = response.headers?.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
  if (response.status !== 200 || !['application/json', 'application/vnd.spring-boot.actuator.v3+json'].includes(type)) {
    const category = type === 'text/html' ? 'html' : type ? 'other' : 'absent';
    const cache = response.headers?.get('CF-Cache-Status')?.toUpperCase();
    throw new LivenessFailure(
      Number.isInteger(response.status) && response.status >= 100 && response.status <= 599 ? response.status : 0,
      category,
      ['HIT', 'MISS', 'BYPASS', 'DYNAMIC', 'EXPIRED', 'STALE', 'REVALIDATED'].includes(cache) ? cache : 'unknown',
    );
  }
  return 'checked';
}
export default {
  async scheduled(event, env) {
    try { await heartbeat(event, env); }
    catch (error) {
      // Fixed categories only: never log a response body, URL, provider error,
      // headers, tokens or credentials. Cron execution alone is not liveness.
      console.warn(JSON.stringify({
        event: 'preview_liveness_unavailable',
        kind: error instanceof LivenessFailure ? 'response' : error?.name === 'TimeoutError' ? 'timeout' : 'transport',
        status: error instanceof LivenessFailure ? error.status : 0,
        content: error instanceof LivenessFailure ? error.type : 'unknown',
        cache: error instanceof LivenessFailure ? error.cache : 'unknown',
      }));
    }
  },
  fetch() { return new Response(null, { status: 404 }); },
};
