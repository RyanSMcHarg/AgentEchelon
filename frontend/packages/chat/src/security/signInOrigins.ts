/**
 * THE HOSTS THE CHAT APP SIGNS IN THROUGH, GENERATED FROM THE DEPLOYMENT, NEVER A WILDCARD.
 *
 * A redirect sign-in (`redirectSignIn.ts`) fetches its issuer's discovery document and posts the authorization code to the
 * issuer's token endpoint from the browser. The Content-Security-Policy's `connect-src` must name each issuer's origin, or the
 * browser refuses both calls and the sign-in reports the provider unreachable (an Okta issuer on dev, 2026-12-01). So the build
 * replaces the placeholder in `index.html` with the origins of the redirect issuers `VITE_ISSUERS` declares
 * (`gen-frontend-env.mjs` writes it from the deployment's registry): each `discoveryUrl`, `issuer` and `tokenOrigin` (the token endpoint's origin, read from the discovery document when the env is
 * written; for another Cognito pool, its managed login domain), as its scheme and host.
 *
 * An origin that is not one exact `https://<host>` is refused, so a wildcard, a path or another scheme never reaches the policy.
 * No redirect issuer: nothing is added, and the password sign-in reaches only the deployment's own pool.
 */

/** What `index.html` carries in `connect-src` until the build names the origins. */
export const SIGN_IN_ORIGINS_PLACEHOLDER = '__SIGN_IN_ORIGINS__';

/** One exact HTTPS origin: a host of letters, digits, dots and dashes, an optional port, and nothing else. */
const EXACT_HTTPS_ORIGIN = /^https:\/\/[a-z0-9][a-z0-9.-]{0,250}(:\d{1,5})?$/;

/** The origin of one URL, checked. Throws on a value that is not an https URL with an exact host. */
function originOf(field: string, value: unknown): string {
  let origin: string;
  try {
    origin = new URL(String(value)).origin;
  } catch {
    throw new Error(`VITE_ISSUERS names ${field} "${String(value)}", which is not a URL`);
  }
  if (!EXACT_HTTPS_ORIGIN.test(origin)) throw new Error(`VITE_ISSUERS names ${field} "${String(value)}", whose origin is not one exact https://<host>`);
  return origin;
}

/** The origins of the redirect issuers a `VITE_ISSUERS` value declares. Empty for an absent or empty value. Throws on a bad entry. */
export function signInOrigins(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  let entries: unknown;
  try {
    entries = JSON.parse(raw);
  } catch {
    throw new Error('VITE_ISSUERS is not JSON');
  }
  if (!Array.isArray(entries)) throw new Error('VITE_ISSUERS is not a list');
  const origins: string[] = [];
  for (const e of entries as Array<Record<string, unknown>>) {
    if (e?.discoveryUrl !== undefined) origins.push(originOf('discoveryUrl', e.discoveryUrl));
    if (e?.issuer !== undefined) origins.push(originOf('issuer', e.issuer));
    // Where the browser posts the code: another Cognito pool's managed login domain, which neither URL above names.
    if (e?.tokenOrigin !== undefined) origins.push(originOf('tokenOrigin', e.tokenOrigin));
  }
  return [...new Set(origins)];
}

/** The document with the placeholder replaced by the checked origins. A document without the placeholder is unchanged. */
export function withSignInOrigins(html: string, raw: string | undefined): string {
  if (!html.includes(SIGN_IN_ORIGINS_PLACEHOLDER)) return html;
  const origins = signInOrigins(raw);
  return html.split(SIGN_IN_ORIGINS_PLACEHOLDER).join(origins.join(' ')).replace(/ +;/g, ';');
}
