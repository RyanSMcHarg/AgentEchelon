/**
 * WHAT A DEPLOYMENT NEEDS IN PLACE BEFORE ITS DEPLOY, read from the templates its own configuration synthesizes, so the list is
 * the stacks' own and never a second copy of their conditions (`npm run ready`, scripts/deploy-ready.mjs):
 *
 * - every Secrets Manager secret a stack is granted by its fixed name (`...:secret:<name>-??????`). No stack creates or deletes
 *   one of these; the operator stores each, and a function that reads a missing one refuses its work at run time;
 * - every partner event source a stack puts a rule on (`aws.partner/...`), which exists as a bus only once the operator
 *   associates it in the EventBridge console;
 * - every value in deploy.config.json still carrying an example's placeholder;
 * - every connector's `link.surfaceRedirectUri` that is not under the deployed person pages' URL, which exists only after the
 *   first deploy that declares one.
 *
 * Pure functions: the script makes the AWS calls.
 */

const SECRET_BY_NAME = /:secret:([A-Za-z0-9/_+=.@-]+?)-\?\?\?\?\?\?/g;
const PARTNER_SOURCE = /aws\.partner\/[A-Za-z0-9._\/-]+/g;

/** The secrets granted by name and the partner event sources named, across every synthesized template. */
function requiredFromTemplates(templates) {
  const secrets = new Set();
  const partnerSources = new Set();
  for (const t of Object.values(templates)) {
    const text = JSON.stringify(t);
    for (const m of text.matchAll(SECRET_BY_NAME)) secrets.add(m[1]);
    for (const m of text.matchAll(PARTNER_SOURCE)) partnerSources.add(m[0].replace(/\/\*$/, ''));
  }
  return { secrets: [...secrets].sort(), partnerSources: [...partnerSources].sort() };
}

/** A connector's secret is required; any other secret granted by name may be optional to its feature. */
function secretWeight(name) {
  return /\/connector\//.test(name) ? 'required' : 'optional';
}

const PLACEHOLDERS = [/<[^<>]+>/, /\bexample\.(?:com|org|net)\b/i, /\bexample\.okta\.com\b/i];

/** Each string in the configuration that still carries an example's placeholder, by its JSON path. */
function placeholdersIn(config, at = '') {
  const out = [];
  if (typeof config === 'string') {
    if (PLACEHOLDERS.some((re) => re.test(config))) out.push({ path: at || '(root)', value: config });
  } else if (Array.isArray(config)) {
    config.forEach((v, i) => out.push(...placeholdersIn(v, `${at}[${i}]`)));
  } else if (config && typeof config === 'object') {
    for (const [k, v] of Object.entries(config)) {
      if (k.startsWith('_')) continue; // comments and records, never context
      out.push(...placeholdersIn(v, at ? `${at}.${k}` : k));
    }
  }
  return out;
}

/**
 * Each connector's surface return page that is not the deployed person pages' page. With no person pages deployed yet, each one
 * declared is reported as waiting for the first deploy, which creates the pages and prints their URL.
 */
function surfaceRedirectFindings(config, personPagesUrl) {
  const connectors = Array.isArray(config?.connectors) ? config.connectors : [];
  const out = [];
  for (const c of connectors) {
    const uri = c?.link?.surfaceRedirectUri;
    if (typeof uri !== 'string') continue;
    const expected = personPagesUrl ? `${personPagesUrl.replace(/\/$/, '')}/connectors/${c.id}/link/return` : undefined;
    if (!expected) out.push({ connector: c.id, declared: uri, expected: undefined });
    else if (uri !== expected) out.push({ connector: c.id, declared: uri, expected });
  }
  return out;
}

module.exports = { requiredFromTemplates, secretWeight, placeholdersIn, surfaceRedirectFindings };
