/**
 * COMPOSING DEPLOY CONFIGURATION FRAGMENTS (docs/overview/STACKS.md, "Additivity"): each demo or edition prints only the entries
 * it declares, and a deployment that runs several composes them into one `deploy.config.json`. Composition is additive: every
 * fragment's entries are kept as they are, and two fragments that declare the same thing differently are refused, naming what
 * differs, rather than one silently winning.
 *
 *  - `capabilities`: the union, in first-seen order.
 *  - `issuers`, by `id`: an entry declared once is kept; the same id twice must be the same entry, except that its
 *    `clearance.groups.map` and `clearance.classifications` are unions (two demos signing in through one provider each map their
 *    own groups). A group mapped to different values is refused. An issuer's `accountProvisioning` is kept from the fragment that
 *    declares it, and two different ones are refused.
 *  - `connectors`, by `id`: the same id twice must be the same entry.
 *  - `conversationTypes`, `eventBusPublishers` and `membershipGroups`, by key: the same key twice must be the same declaration.
 *  - `profiles`: declared by one fragment at most, or the same in each.
 * Any other key is refused, so a fragment never carries a setting this composition does not know how to keep additive.
 */
const { isDeepStrictEqual } = require('node:util');

const KNOWN = ['capabilities', 'issuers', 'connectors', 'conversationTypes', 'eventBusPublishers', 'membershipGroups', 'profiles', 'locationTracking'];

const clone = (v) => JSON.parse(JSON.stringify(v));

/** Two declarations of one issuer id as one, or a refusal naming what differs. */
function mergeIssuer(a, b) {
  const strip = (e) => { const c = clone(e); delete c.accountProvisioning; if (c.clearance) { delete c.clearance.classifications; if (c.clearance.groups && typeof c.clearance.groups === 'object') delete c.clearance.groups.map; } return c; };
  if (!isDeepStrictEqual(strip(a), strip(b))) throw new Error(`issuer "${a.id}" is declared twice with different settings; only its group map, classifications and accountProvisioning may differ`);
  // ONE FRAGMENT'S ACCOUNT PROVISIONING IS KEPT: declared by one, or the same in each.
  if (a.accountProvisioning && b.accountProvisioning && !isDeepStrictEqual(a.accountProvisioning, b.accountProvisioning)) throw new Error(`issuer "${a.id}" declares two different accountProvisioning`);
  const out = clone(a);
  if (!out.accountProvisioning && b.accountProvisioning) out.accountProvisioning = clone(b.accountProvisioning);
  const mapA = a.clearance?.groups?.map;
  const mapB = b.clearance?.groups?.map;
  if (mapA || mapB) {
    const map = { ...(mapA ?? {}) };
    for (const [group, to] of Object.entries(mapB ?? {})) {
      if (group in map && !isDeepStrictEqual(map[group], to)) throw new Error(`issuer "${a.id}" maps group "${group}" to different values`);
      map[group] = clone(to);
    }
    out.clearance.groups.map = map;
  }
  const cls = [...(a.clearance?.classifications ?? []), ...(b.clearance?.classifications ?? [])];
  if (cls.length) out.clearance.classifications = [...new Set(cls)];
  return out;
}

/** Entries keyed by `id`, two of one id made one by `same`. */
function byId(lists, kind, same) {
  const out = [];
  for (const list of lists) {
    for (const entry of list ?? []) {
      if (!entry || typeof entry.id !== 'string') throw new Error(`a ${kind} entry names no id`);
      const at = out.findIndex((e) => e.id === entry.id);
      if (at < 0) out.push(clone(entry));
      else out[at] = same(out[at], entry);
    }
  }
  return out;
}

/** Declarations keyed by name, the same key twice the same declaration. */
function byKey(objs, kind) {
  const out = {};
  for (const obj of objs) {
    for (const [k, v] of Object.entries(obj ?? {})) {
      if (k in out && !isDeepStrictEqual(out[k], v)) throw new Error(`${kind} "${k}" is declared twice, differently`);
      out[k] = clone(v);
    }
  }
  return out;
}

/** Compose fragments into one deploy configuration. Throws, naming the conflict, where two fragments disagree. */
function composeDeployConfig(...fragments) {
  for (const f of fragments) for (const k of Object.keys(f ?? {})) if (!KNOWN.includes(k)) throw new Error(`a fragment declares "${k}", which composition does not keep additive`);
  const out = {};
  const caps = [...new Set(fragments.flatMap((f) => f.capabilities ?? []))];
  if (caps.length) out.capabilities = caps;
  const issuers = byId(fragments.map((f) => f.issuers), 'issuer', mergeIssuer);
  if (issuers.length) out.issuers = issuers;
  const connectors = byId(fragments.map((f) => f.connectors), 'connector', (a, b) => {
    if (!isDeepStrictEqual(a, b)) throw new Error(`connector "${a.id}" is declared twice, differently`);
    return a;
  });
  if (connectors.length) out.connectors = connectors;
  const types = byKey(fragments.map((f) => f.conversationTypes), 'conversation type');
  if (Object.keys(types).length) out.conversationTypes = types;
  const publishers = byKey(fragments.map((f) => f.eventBusPublishers), 'event bus');
  if (Object.keys(publishers).length) out.eventBusPublishers = publishers;
  const groups = byKey(fragments.map((f) => f.membershipGroups), 'membership group');
  if (Object.keys(groups).length) out.membershipGroups = groups;
  const profiles = fragments.map((f) => f.profiles).filter((p) => p !== undefined);
  if (profiles.some((p) => !isDeepStrictEqual(p, profiles[0]))) throw new Error('two fragments declare different profiles; a deployment declares one profiles set');
  if (profiles.length) out.profiles = clone(profiles[0]);
  // ONE LOCATION STORE PER DEPLOYMENT: a fragment that tracks location names it, and two that name it agree.
  const location = fragments.map((f) => f.locationTracking).filter((l) => l !== undefined);
  if (location.some((l) => !isDeepStrictEqual(l, location[0]))) throw new Error('two fragments declare different locationTracking; a deployment declares one');
  if (location.length) out.locationTracking = clone(location[0]);
  return out;
}

/**
 * Fragments composed onto a deployment's own `deploy.config.json`: its keys this composition knows are composed with the
 * fragments, and every other key (analytics mode, sender email, ...) is kept exactly as it is.
 */
function composeOnto(base, ...fragments) {
  const known = {};
  const rest = {};
  for (const [k, v] of Object.entries(base ?? {})) (KNOWN.includes(k) ? known : rest)[k] = v;
  return { ...clone(rest), ...composeDeployConfig(known, ...fragments) };
}

module.exports = { composeDeployConfig, composeOnto, COMPOSED_KEYS: KNOWN };
