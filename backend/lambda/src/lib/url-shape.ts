/**
 * A URL'S SHAPE, CHECKED WITHOUT ANY NODE MODULE, so the admin console's workflow validation and the fetcher hold one rule
 * (`link-reading.ts` re-exports it). The fetcher checks the resolved address separately (`addressRefused`).
 */

export const MAX_URL_LENGTH = 2048;

/** Why a fetch was refused or failed: logged as a `[SecurityEvent]` with the host only, and told to the model. */
export type LinkRefusal =
  | 'not-in-message' | 'scheme' | 'port' | 'userinfo' | 'too-long' | 'ip-literal' | 'refused-address'
  | 'redirect-limit' | 'timeout' | 'too-large' | 'content-type' | 'status' | 'unreachable' | 'rate-limit' | 'guardrail';

/**
 * An IP literal as the URL parser leaves it: the parser normalizes every IPv4 form (decimal, octal, hex, fewer parts) to a
 * dotted quad and refuses an invalid one, and brackets every IPv6 address, so these two shapes are every literal it admits.
 */
function isIpLiteral(host: string): boolean {
  return host.startsWith('[') || /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

/** The refusal for a URL's shape, or the parsed URL. Applied to the first URL and to every redirect's `Location`. */
export function checkUrlShape(raw: string): { url: URL } | { refused: LinkRefusal; host?: string } {
  if (raw.length > MAX_URL_LENGTH) return { refused: 'too-long' };
  let url: URL;
  try { url = new URL(raw); } catch { return { refused: 'scheme' }; }
  const host = url.hostname;
  if (url.protocol !== 'https:') return { refused: 'scheme', host };
  // The parser drops a default port, so an explicit `:443` is accepted and any other is refused.
  if (url.port !== '') return { refused: 'port', host };
  if (url.username || url.password) return { refused: 'userinfo', host };
  // A JOB POSTING HAS A NAME. A literal would also skip the checked lookup, which runs only for a name.
  if (host === '' || isIpLiteral(host)) return { refused: 'ip-literal', host };
  return { url };
}
