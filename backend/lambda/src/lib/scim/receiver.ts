/**
 * THE SCIM 2.0 RECEIVER'S PROTOCOL (ADR-070 decision 0; RFC 7643, RFC 7644): what an identity provider's provisioning asks, read and
 * answered, with no AWS call. The store, the admission of a person and the change event are the caller's (`scim-api.ts`).
 *
 * ── WHAT IS SERVED ───────────────────────────────────────────────────────────────────────────────────────────────────────────
 *
 * The subset a provider's provisioning uses (Okta's SCIM 2.0 provisioning; Entra ID's is the same subset): `GET /ServiceProviderConfig`;
 * `/Users` (create, read, list filtered by `userName eq`, replace, patch, delete as a deactivation); `/Groups` (create, read, list
 * filtered by `displayName eq`, replace, patch of `members` and `displayName`, delete). Anything else is a SCIM error, never a guess.
 *
 * ── A PERSON IS THE PROVIDER'S OWN ID ────────────────────────────────────────────────────────────────────────────────────────
 *
 * A user's `externalId` must be the provider's user id, the value its OIDC token carries as `sub`; the SCIM `id` the receiver answers
 * is that same value. A user with no `externalId`, or one outside the id alphabet, is refused: no person is ever matched by address
 * or name. A user created or reactivated is admitted (`admit`), so their person exists before their first sign-in.
 *
 * ── ONLY MAPPED GROUPS HOLD MEMBERS ──────────────────────────────────────────────────────────────────────────────────────────
 *
 * A pushed group whose display name the issuer's clearance map names keeps its members. Any other pushed group is accepted and kept by
 * name alone, with no members, so the provider's push succeeds and nothing unmapped is held.
 */

export const SCIM_USER_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:User';
export const SCIM_GROUP_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:Group';
const LIST_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
const ERROR_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:Error';
const PATCH_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';

/** A provider user id: Okta's `00u…`, Entra's object id. Letters, digits, `_` and `-`. */
const SUBJECT = /^[A-Za-z0-9_-]{1,128}$/;
/** A group id this receiver mints. */
const GROUP_ID = /^g-[a-f0-9]{32}$/;
/** Caps that keep one request and one stored row bounded. */
export const SCIM_MAX_BODY_BYTES = 256 * 1024;
export const SCIM_MAX_MEMBERS = 5000;
const MAX_TEXT = 256;

export interface ScimUserRow {
  subject: string;
  userName: string;
  active: boolean;
  givenName?: string;
  familyName?: string;
  email?: string;
}

export interface ScimGroupRow {
  id: string;
  displayName: string;
  /** The member subjects; empty for a group the clearance map does not name. */
  members: string[];
}

/** The receiver's store: one issuer's users and groups. */
export interface ScimStore {
  getUser(subject: string): Promise<ScimUserRow | null>;
  putUser(row: ScimUserRow): Promise<void>;
  /** Erases a user's row, name and address with it. */
  deleteUser(subject: string): Promise<void>;
  listUsers(): Promise<ScimUserRow[]>;
  getGroup(id: string): Promise<ScimGroupRow | null>;
  putGroup(row: ScimGroupRow): Promise<void>;
  deleteGroup(id: string): Promise<void>;
  listGroups(): Promise<ScimGroupRow[]>;
}

export interface ScimContext {
  /** The provider group names the issuer's clearance map names. */
  mapped: ReadonlySet<string>;
  store: ScimStore;
  /** Admits a subject as the credential exchange would at a first sign-in. Throws when the subject may not be admitted. */
  admit(subject: string, name: string | null): Promise<void>;
  /** Tells the platform that these provider groups' members or these users' standing changed. */
  changed(change: { groups: string[]; subjects: string[] }): Promise<void>;
  /** A group id for a new group. */
  newGroupId(): string;
}

export interface ScimRequest {
  method: string;
  /** The path after `/scim/v2/{issuer}`: `/Users`, `/Users/{id}`, `/Groups/{id}`, `/ServiceProviderConfig`. */
  path: string;
  query: Record<string, string | undefined>;
  body: unknown;
}

export interface ScimResponse {
  status: number;
  body?: unknown;
}

const error = (status: number, detail: string, scimType?: string): ScimResponse => ({
  status, body: { schemas: [ERROR_SCHEMA], status: String(status), detail, ...(scimType ? { scimType } : {}) },
});
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, MAX_TEXT) : undefined);

/** The one address a SCIM user carries: the primary, else the first. */
function emailOf(u: Record<string, unknown>): string | undefined {
  const emails = Array.isArray(u.emails) ? u.emails.map(obj) : [];
  return text((emails.find((e) => e.primary === true) ?? emails[0])?.value);
}

function userResource(u: ScimUserRow): Record<string, unknown> {
  return {
    schemas: [SCIM_USER_SCHEMA],
    id: u.subject,
    externalId: u.subject,
    userName: u.userName,
    name: { ...(u.givenName ? { givenName: u.givenName } : {}), ...(u.familyName ? { familyName: u.familyName } : {}) },
    ...(u.email ? { emails: [{ value: u.email, primary: true }] } : {}),
    active: u.active,
    meta: { resourceType: 'User' },
  };
}

function groupResource(g: ScimGroupRow): Record<string, unknown> {
  return { schemas: [SCIM_GROUP_SCHEMA], id: g.id, displayName: g.displayName, members: g.members.map((value) => ({ value })), meta: { resourceType: 'Group' } };
}

const list = (resources: unknown[]): ScimResponse => ({
  status: 200, body: { schemas: [LIST_SCHEMA], totalResults: resources.length, startIndex: 1, itemsPerPage: resources.length, Resources: resources },
});

/** `<attribute> eq "<value>"`, the one filter a provider's provisioning sends. Anything else is refused. */
export function eqFilter(filter: string | undefined, attribute: string): string | null | 'refused' {
  if (filter === undefined || filter === '') return null;
  const m = new RegExp(`^\\s*${attribute}\\s+eq\\s+"((?:[^"\\\\]|\\\\.){1,${MAX_TEXT}})"\\s*$`, 'i').exec(filter);
  return m ? m[1].replace(/\\(.)/g, '$1') : 'refused';
}

function userFrom(body: unknown, subject: string, prior?: ScimUserRow): ScimUserRow | ScimResponse {
  const u = obj(body);
  const userName = text(u.userName) ?? prior?.userName;
  if (!userName) return error(400, 'userName is required', 'invalidValue');
  const name = obj(u.name);
  return {
    subject,
    userName,
    active: u.active === undefined ? (prior?.active ?? true) : u.active === true,
    ...((text(name.givenName) ?? prior?.givenName) ? { givenName: text(name.givenName) ?? prior?.givenName } : {}),
    ...((text(name.familyName) ?? prior?.familyName) ? { familyName: text(name.familyName) ?? prior?.familyName } : {}),
    ...((emailOf(u) ?? prior?.email) ? { email: emailOf(u) ?? prior?.email } : {}),
  };
}

const displayNameOf = (u: ScimUserRow): string | null => [u.givenName, u.familyName].filter(Boolean).join(' ') || null;

/** The groups a user is a member of, by name, for a change event. */
async function groupsOfSubject(ctx: ScimContext, subject: string): Promise<string[]> {
  return (await ctx.store.listGroups()).filter((g) => g.members.includes(subject)).map((g) => g.displayName);
}

async function users(req: ScimRequest, ctx: ScimContext, id: string | undefined): Promise<ScimResponse> {
  const { store } = ctx;
  if (!id) {
    if (req.method === 'GET') {
      const userName = eqFilter(req.query.filter, 'userName');
      if (userName === 'refused') return error(400, 'only userName eq "<value>" is supported', 'invalidFilter');
      const all = await store.listUsers();
      return list((userName === null ? all : all.filter((u) => u.userName.toLowerCase() === userName.toLowerCase())).map(userResource));
    }
    if (req.method !== 'POST') return error(405, 'method not allowed');
    const subject = obj(req.body).externalId;
    if (typeof subject !== 'string' || !SUBJECT.test(subject)) {
      return error(400, 'externalId must be the identity provider\'s user id (the token\'s sub)', 'invalidValue');
    }
    if (await store.getUser(subject)) return error(409, 'a user with this externalId exists', 'uniqueness');
    const row = userFrom(req.body, subject);
    if ('status' in row) return row;
    if (row.active) await ctx.admit(subject, displayNameOf(row));
    await store.putUser(row);
    return { status: 201, body: userResource(row) };
  }
  if (!SUBJECT.test(id)) return error(404, 'no such user');
  const prior = await store.getUser(id);
  if (!prior) return error(404, 'no such user');
  if (req.method === 'GET') return { status: 200, body: userResource(prior) };
  // A DELETE ERASES THE USER: out of every group first, then their row, so no name or address of someone the provider deleted is kept.
  // A subject with no row reads as gone (`accountState`), which is stronger than a deactivation.
  if (req.method === 'DELETE') {
    const held = (await store.listGroups()).filter((g) => g.members.includes(id));
    for (const g of held) await store.putGroup({ ...g, members: g.members.filter((m) => m !== id) });
    await store.deleteUser(id);
    await ctx.changed({ groups: held.map((g) => g.displayName), subjects: [id] });
    return { status: 204 };
  }
  let next: ScimUserRow;
  if (req.method === 'PUT') {
    const row = userFrom(req.body, id, prior);
    if ('status' in row) return row;
    next = row;
  } else if (req.method === 'PATCH') {
    const patched = patchUser(prior, req.body);
    if ('status' in patched) return patched;
    next = patched;
  } else return error(405, 'method not allowed');
  if (next.active && !prior.active) await ctx.admit(id, displayNameOf(next));
  await store.putUser(next);
  if (next.active !== prior.active) await ctx.changed({ groups: await groupsOfSubject(ctx, id), subjects: [id] });
  return { status: 200, body: userResource(next) };
}

/** A user patch: `replace` of `active`, `userName`, `name.*`, `emails`, by path or as a value object. */
function patchUser(prior: ScimUserRow, body: unknown): ScimUserRow | ScimResponse {
  const ops = Array.isArray(obj(body).Operations) ? (obj(body).Operations as unknown[]).map(obj) : null;
  if (!ops) return error(400, 'a PatchOp carries Operations', 'invalidSyntax');
  let next: ScimUserRow = { ...prior };
  for (const op of ops) {
    const kind = String(op.op ?? '').toLowerCase();
    if (kind !== 'replace' && kind !== 'add') return error(400, `op "${String(op.op)}" is not supported on a user`, 'invalidValue');
    const path = typeof op.path === 'string' ? op.path : '';
    const values: Record<string, unknown> = path ? { [path]: op.value } : obj(op.value);
    for (const [key, value] of Object.entries(values)) {
      if (key === 'active') next = { ...next, active: value === true || value === 'true' || value === 'True' };
      else if (key === 'userName' && text(value)) next = { ...next, userName: text(value)! };
      else if (key === 'name.givenName' && text(value)) next = { ...next, givenName: text(value) };
      else if (key === 'name.familyName' && text(value)) next = { ...next, familyName: text(value) };
      else if (key === 'name') {
        const n = obj(value);
        next = { ...next, ...(text(n.givenName) ? { givenName: text(n.givenName) } : {}), ...(text(n.familyName) ? { familyName: text(n.familyName) } : {}) };
      } else if (key === 'emails' && emailOf({ emails: value })) next = { ...next, email: emailOf({ emails: value }) };
      // Any other attribute is one this receiver does not keep: accepted and ignored, as RFC 7644 allows for an attribute it does
      // not support, so the provider's push of a profile it maps more of succeeds.
    }
  }
  return next;
}

/** The members a group's value names, each a known subject, within the cap. */
function memberIds(value: unknown): string[] | ScimResponse {
  const raw = Array.isArray(value) ? value.map(obj) : [];
  const ids = raw.map((m) => m.value).filter((v): v is string => typeof v === 'string' && SUBJECT.test(v));
  if (ids.length !== raw.length) return error(400, 'each member names a user id', 'invalidValue');
  return ids;
}

async function groups(req: ScimRequest, ctx: ScimContext, id: string | undefined): Promise<ScimResponse> {
  const { store } = ctx;
  if (!id) {
    if (req.method === 'GET') {
      const name = eqFilter(req.query.filter, 'displayName');
      if (name === 'refused') return error(400, 'only displayName eq "<value>" is supported', 'invalidFilter');
      const all = await store.listGroups();
      return list((name === null ? all : all.filter((g) => g.displayName === name)).map(groupResource));
    }
    if (req.method !== 'POST') return error(405, 'method not allowed');
    const body = obj(req.body);
    const displayName = text(body.displayName);
    if (!displayName) return error(400, 'displayName is required', 'invalidValue');
    if ((await store.listGroups()).some((g) => g.displayName === displayName)) return error(409, 'a group with this displayName exists', 'uniqueness');
    const members = memberIds(body.members);
    if (!Array.isArray(members)) return members;
    const row: ScimGroupRow = { id: ctx.newGroupId(), displayName, members: ctx.mapped.has(displayName) ? unique(members) : [] };
    if (row.members.length > SCIM_MAX_MEMBERS) return error(400, `a group holds at most ${SCIM_MAX_MEMBERS} members`, 'invalidValue');
    await store.putGroup(row);
    if (row.members.length) await ctx.changed({ groups: [displayName], subjects: row.members });
    return { status: 201, body: groupResource(row) };
  }
  if (!GROUP_ID.test(id)) return error(404, 'no such group');
  const prior = await store.getGroup(id);
  if (!prior) return error(404, 'no such group');
  if (req.method === 'GET') return { status: 200, body: groupResource(prior) };
  if (req.method === 'DELETE') {
    await store.deleteGroup(id);
    if (prior.members.length) await ctx.changed({ groups: [prior.displayName], subjects: prior.members });
    return { status: 204 };
  }
  let next: ScimGroupRow;
  if (req.method === 'PUT') {
    const body = obj(req.body);
    const members = memberIds(body.members);
    if (!Array.isArray(members)) return members;
    next = { ...prior, displayName: text(body.displayName) ?? prior.displayName, members };
  } else if (req.method === 'PATCH') {
    const patched = patchGroup(prior, req.body);
    if ('status' in patched) return patched;
    next = patched;
  } else return error(405, 'method not allowed');
  // A GROUP THE MAP DOES NOT NAME HOLDS NO MEMBERS, whatever was pushed; one renamed out of the map loses them.
  next = { ...next, members: ctx.mapped.has(next.displayName) ? unique(next.members) : [] };
  if (next.members.length > SCIM_MAX_MEMBERS) return error(400, `a group holds at most ${SCIM_MAX_MEMBERS} members`, 'invalidValue');
  await store.putGroup(next);
  const moved = [...new Set([...prior.members.filter((m) => !next.members.includes(m)), ...next.members.filter((m) => !prior.members.includes(m))])];
  if (moved.length || prior.displayName !== next.displayName) {
    await ctx.changed({ groups: [...new Set([prior.displayName, next.displayName])], subjects: moved });
  }
  return { status: 200, body: groupResource(next) };
}

const unique = (ids: string[]): string[] => [...new Set(ids)];

/** A group patch: `add`, `remove` and `replace` of `members`, and `replace` of `displayName`. */
function patchGroup(prior: ScimGroupRow, body: unknown): ScimGroupRow | ScimResponse {
  const ops = Array.isArray(obj(body).Operations) ? (obj(body).Operations as unknown[]).map(obj) : null;
  if (!ops) return error(400, 'a PatchOp carries Operations', 'invalidSyntax');
  let next: ScimGroupRow = { ...prior, members: [...prior.members] };
  for (const op of ops) {
    const kind = String(op.op ?? '').toLowerCase();
    const path = typeof op.path === 'string' ? op.path.trim() : '';
    // `members[value eq "<id>"]`: one member named in the path (Entra's and Okta's remove).
    const one = /^members\[\s*value\s+eq\s+"([A-Za-z0-9_-]{1,128})"\s*\]$/i.exec(path);
    if (kind === 'add' && (path === 'members' || (!path && obj(op.value).members !== undefined))) {
      const ids = memberIds(path ? op.value : obj(op.value).members);
      if (!Array.isArray(ids)) return ids;
      next = { ...next, members: unique([...next.members, ...ids]) };
    } else if (kind === 'remove' && one) {
      next = { ...next, members: next.members.filter((m) => m !== one[1]) };
    } else if (kind === 'remove' && path === 'members') {
      const ids = op.value === undefined ? next.members : memberIds(op.value);
      if (!Array.isArray(ids)) return ids;
      next = { ...next, members: next.members.filter((m) => !ids.includes(m)) };
    } else if (kind === 'replace' && path === 'members') {
      const ids = memberIds(op.value);
      if (!Array.isArray(ids)) return ids;
      next = { ...next, members: unique(ids) };
    } else if (kind === 'replace' && (path === 'displayName' || (!path && text(obj(op.value).displayName)))) {
      const name = text(path ? op.value : obj(op.value).displayName);
      if (!name) return error(400, 'displayName is required', 'invalidValue');
      next = { ...next, displayName: name };
      if (!path && obj(op.value).members !== undefined) {
        const ids = memberIds(obj(op.value).members);
        if (!Array.isArray(ids)) return ids;
        next = { ...next, members: unique(ids) };
      }
    } else {
      return error(400, `op "${String(op.op)}" on "${path || '(value)'}" is not supported on a group`, 'invalidValue');
    }
  }
  return next;
}

const SERVICE_PROVIDER_CONFIG = {
  schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
  patch: { supported: true },
  bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
  filter: { supported: true, maxResults: 200 },
  changePassword: { supported: false },
  sort: { supported: false },
  etag: { supported: false },
  authenticationSchemes: [{ type: 'oauthbearertoken', name: 'Bearer token', description: 'A bearer token the provider holds' }],
};

/** One SCIM request, answered. */
export async function handleScimRequest(req: ScimRequest, ctx: ScimContext): Promise<ScimResponse> {
  const m = /^\/(Users|Groups|ServiceProviderConfig)(?:\/([^/]+))?\/?$/.exec(req.path);
  if (!m) return error(404, 'no such resource');
  const [, resource, id] = m;
  if (resource === 'ServiceProviderConfig') return req.method === 'GET' && !id ? { status: 200, body: SERVICE_PROVIDER_CONFIG } : error(404, 'no such resource');
  if (req.method === 'PATCH' && !(Array.isArray(obj(req.body).schemas) && (obj(req.body).schemas as unknown[]).includes(PATCH_SCHEMA))) {
    return error(400, `a PATCH body names ${PATCH_SCHEMA}`, 'invalidSyntax');
  }
  // AN ID THAT DOES NOT DECODE NAMES NO RESOURCE: it is answered as an unknown one is, never as a fault.
  let decoded: string | undefined;
  try {
    decoded = id ? decodeURIComponent(id) : undefined;
  } catch {
    return error(404, 'no such resource');
  }
  return resource === 'Users' ? users(req, ctx, decoded) : groups(req, ctx, decoded);
}
