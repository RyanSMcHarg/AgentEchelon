/**
 * WHAT THE SIGN-IN SCREEN IS TOLD ABOUT EACH ISSUER: `VITE_ISSUERS`, projected from the trusted-issuer
 * registry (`lib/config/issuers.ts`) by `gen-frontend-env.mjs`.
 *
 * Only the redirect kinds become a button: a provider on this deployment's own pool (`cognito-federated`,
 * through Cognito managed login), a foreign OpenID Connect issuer (`oidc`, `oidc-entra`), and another
 * Cognito pool (`cognito-pool` other than `self`, such as a customer pool), signed in through that pool's
 * own managed login under its one app client exactly as an OIDC issuer is. The deployment's own pool's
 * people sign in with the password form, so it is not listed. A `guest` and a
 * `host-assertion` issuer have no sign-in screen of their own (guest start, and an assertion the host
 * posts), so neither is listed either, and an `invitation-link` issuer has no sign-in at all: its person
 * joins from an invitation's landing page.
 *
 * PUBLIC FIELDS ONLY. The projection is an allowlist, because the result is baked into a bundle anyone
 * can download: the id, the kind, the display names, the discovery URL, the exact issuer, the OAuth
 * client id (the token audience, which every ID token carries in the clear), the provider name, another pool's `signIn` (its
 * providers' names and whether its people use the email form), the admin flag, and the token endpoint's origin from the public discovery document (`withTokenOrigins`). Clearance, mappings, classifications, tenants, groups and origins never travel.
 */

/** The issuer a Cognito pool's tokens carry. Mirrors `cognitoPoolIssuer` in `lib/config/issuers.ts`. */
function cognitoPoolIssuer(poolId, region) {
  return `https://cognito-idp.${region || String(poolId).split('_')[0]}.amazonaws.com/${poolId}`;
}

const discoveryOf = (issuer) => `${issuer}/.well-known/openid-configuration`;

/** The display names an entry declares, or the registry's own default, `{ en: <id> }`. */
function displayNameOf(e) {
  const names = e.displayName && typeof e.displayName === 'object' ? e.displayName : {};
  const kept = Object.fromEntries(Object.entries(names).filter(([, v]) => typeof v === 'string' && v));
  return Object.keys(kept).length ? kept : { en: e.id };
}

/** The one audience an OIDC entry's tokens carry for this deployment, or null when it is not one value. */
function oneAudience(e) {
  const aud = typeof e.audience === 'string' ? [e.audience] : Array.isArray(e.audience) ? e.audience : [];
  return aud.length === 1 && typeof aud[0] === 'string' && aud[0] ? aud[0] : null;
}

/**
 * HOW ANOTHER POOL'S PEOPLE SIGN IN (`signIn`): its providers by name and display name, and whether the email form reaches
 * its people. The email form signs in under the entry's one client id, which names its pool, so nothing else travels.
 */
function signInOf(e) {
  const s = e.signIn && typeof e.signIn === 'object' ? e.signIn : null;
  if (!s) return {};
  const providers = (Array.isArray(s.providers) ? s.providers : [])
    .filter((p) => p && typeof p.name === 'string' && p.name)
    .map((p) => ({ name: p.name, displayName: p.displayName && typeof p.displayName === 'object' ? p.displayName : { en: p.name } }));
  return {
    ...(providers.length ? { providers } : {}),
    ...(s.password === true ? { password: true } : {}),
  };
}

/**
 * The sign-in projection of a registry, and the entries left out with why.
 *
 * `selfPoolId` and `region` resolve `pool: 'self'`, as synth does. A redirect entry that cannot be offered
 * is reported in `skipped`, never offered half-formed: a button that cannot finish a sign-in is worse than
 * no button.
 */
function signInIssuers(issuers, { selfPoolId, region } = {}) {
  const entries = [];
  const skipped = [];
  for (const e of Array.isArray(issuers) ? issuers : []) {
    if (!e || typeof e !== 'object' || typeof e.id !== 'string') continue;
    const base = { id: e.id, kind: e.kind, displayName: displayNameOf(e), admin: e.admin === true };
    if (e.kind === 'cognito-federated') {
      if (e.pool !== 'self' && e.pool !== selfPoolId) {
        skipped.push({ id: e.id, reason: 'a provider on another pool signs in through that pool\'s own app client, which the registry does not declare (NOT BUILT)' });
        continue;
      }
      if (!selfPoolId) {
        skipped.push({ id: e.id, reason: 'the deployment\'s own pool id (output UserPoolId) is not known' });
        continue;
      }
      const issuer = cognitoPoolIssuer(selfPoolId, region);
      entries.push({ ...base, discoveryUrl: discoveryOf(issuer), issuer, providerName: e.providerName });
    } else if (e.kind === 'cognito-pool') {
      if (e.pool === 'self' || e.pool === selfPoolId) continue;
      const clientId = oneAudience(e);
      if (typeof e.pool !== 'string' || !e.pool || !clientId) {
        skipped.push({ id: e.id, reason: 'another pool signs in under its one app client, and the entry declares no pool or no single audience' });
        continue;
      }
      const issuer = cognitoPoolIssuer(e.pool, region);
      entries.push({ ...base, discoveryUrl: discoveryOf(issuer), issuer, clientId, ...signInOf(e) });
    } else if (e.kind === 'oidc' || e.kind === 'oidc-entra') {
      const clientId = oneAudience(e);
      if (!clientId) {
        skipped.push({ id: e.id, reason: 'the entry declares no single audience, so there is no one client id to sign in under' });
        continue;
      }
      // An Entra issuer is a template over the tenant; the client matches it against the discovery
      // document and the token's own tenant, so no fixed `issuer` travels for it.
      entries.push({
        ...base,
        discoveryUrl: e.discoveryUrl,
        ...(e.kind === 'oidc' ? { issuer: e.issuer } : {}),
        clientId,
      });
    }
  }
  return { entries, skipped };
}

/**
 * The `.env` line. Single-quoted so dotenv takes the JSON literally, with the two characters that could
 * still end or expand it written as JSON escapes, which the client's `JSON.parse` reads back unchanged.
 */
function viteIssuersLine(entries) {
  const json = JSON.stringify(entries).replace(/'/g, '\\u0027').replace(/\$/g, '\\u0024');
  return `VITE_ISSUERS='${json}'`;
}

/** The kinds whose people sign in and hold a token a host page can post. */
const SIGN_IN_KINDS = new Set(['cognito-pool', 'cognito-federated', 'oidc', 'oidc-entra']);

/**
 * The origins that may post a signed-in person's token into the widget: every `allowedOrigins` of an issuer
 * whose people sign in. A guest or host-assertion issuer's hosts are not among them, because those hosts
 * hold no sign-in token.
 */
function widgetSignInHosts(issuers) {
  const declared = (Array.isArray(issuers) ? issuers : [])
    .filter((e) => e && SIGN_IN_KINDS.has(e.kind))
    .flatMap((e) => e.allowedOrigins || []);
  return [...new Set(declared)];
}

/**
 * EACH ENTRY'S TOKEN ENDPOINT ORIGIN, from its discovery document, as `tokenOrigin`. The browser posts the authorization code
 * there, and the page's policy must name it (`signInOrigins.ts`). For an OpenID Connect issuer it is usually the issuer's own
 * host; for another Cognito pool it is that pool's managed login domain (`<domain>.auth.<region>.amazoncognito.com`), which
 * neither the discovery URL nor the issuer names, so without it a customer pool's sign-in is refused by the page on its way
 * back (dev, 2026-12-04). Only an exact https origin is kept. An entry whose document cannot be read keeps no `tokenOrigin`,
 * and `onMissing` is told why.
 */
async function withTokenOrigins(entries, readDiscovery, onMissing = () => {}) {
  const out = [];
  for (const e of entries) {
    try {
      const doc = await readDiscovery(e.discoveryUrl);
      const origin = new URL(String(doc && doc.token_endpoint)).origin;
      if (!/^https:\/\/[a-z0-9][a-z0-9.-]{0,250}(:\d{1,5})?$/.test(origin)) throw new Error(`token_endpoint origin ${origin} is not one exact https host`);
      out.push({ ...e, tokenOrigin: origin });
    } catch (err) {
      onMissing(e.id, err && err.message ? err.message : String(err));
      out.push(e);
    }
  }
  return out;
}

module.exports = { signInIssuers, viteIssuersLine, cognitoPoolIssuer, widgetSignInHosts, withTokenOrigins };
