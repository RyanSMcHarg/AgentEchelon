/**
 * THE LINK FETCHER (DESIGN-URL-FETCH-TOOL section 2): reads one public web page for a turn processor.
 *
 * It runs outside any VPC, on a role that holds only its own log group, so a complete bypass of every check reaches the
 * public internet as a principal that can read and write nothing of the deployment. Its event carries the URL and
 * nothing else. The rules are `lib/link-reading.ts`; this is the transport they run on.
 */
import { request } from 'https';
import { promises as dns } from 'dns';
import {
  CONNECT_TIMEOUT_MS, FETCH_USER_AGENT, checkedLookup, fetchPage,
  type FetchOutcome, type GetOnce, type ResolveAll,
} from './lib/link-reading.js';

/** Every A and AAAA answer, once, in the order the resolver gives them. */
const resolveAll: ResolveAll = (hostname) => dns.lookup(hostname, { all: true, verbatim: true });

/**
 * One `GET`, with no agent pool (so no socket is reused for another host), the checked lookup, no cookies, no
 * `Authorization`, no `Referer`, and nothing followed.
 */
export const getOnce = (resolve: ResolveAll = resolveAll): GetOnce => (url, signal) => new Promise((resolveRes, reject) => {
  const req = request({
    host: url.hostname,
    servername: url.hostname,
    port: 443,
    path: `${url.pathname}${url.search}`,
    method: 'GET',
    agent: false,
    lookup: checkedLookup(resolve) as never,
    headers: { 'User-Agent': FETCH_USER_AGENT, Accept: 'text/html, application/xhtml+xml, text/plain' },
    signal,
  }, (res) => resolveRes({
    status: res.statusCode ?? 0,
    headers: res.headers as Record<string, string | string[] | undefined>,
    body: res,
    abort: () => { res.destroy(); req.destroy(); },
  }));
  // CONNECTED WITHIN THE CONNECT BOUND, or the request is abandoned.
  const connectTimer = setTimeout(() => req.destroy(Object.assign(new Error('connect timeout'), { code: 'ETIMEDOUT' })), CONNECT_TIMEOUT_MS);
  req.on('socket', (socket) => {
    socket.once('secureConnect', () => clearTimeout(connectTimer));
    socket.once('connect', () => clearTimeout(connectTimer));
  });
  req.on('close', () => clearTimeout(connectTimer));
  req.on('error', reject);
  req.end();
});

export async function handler(event: { url?: unknown }): Promise<FetchOutcome> {
  if (typeof event?.url !== 'string') return { ok: false, refused: 'scheme' };
  const outcome = await fetchPage(event.url, getOnce());
  // THE HOST ONLY: a path or a query can carry a person's data.
  if (!outcome.ok) console.warn('[UrlFetcher][SecurityEvent] refused', JSON.stringify({ reason: outcome.refused, host: outcome.host ?? null }));
  return outcome;
}
