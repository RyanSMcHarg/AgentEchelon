/**
 * THE SEAM FACTORY (C1): each trusted issuer's directory adapter and clearance source, chosen ONCE from
 * the registry and never constructed at a call site.
 *
 * Every question the platform asks about a person - their name, where to reach them, the groups they
 * hold, what they are cleared for - is asked of `Directory` (`lib/membership-source.ts`) by
 * AppInstanceUser. The directory finds the person's issuer subjects through `Identities` and asks each
 * subject's ISSUER, through the two seams this file builds for it:
 *
 *  - a DIRECTORY ADAPTER, per the entry's `directory` (C5): `cognito` reads the issuer's pool live,
 *    `claims` reads the contact copy of the last sign-in (`lib/claims-directory.ts`), `none` reads
 *    nothing. The other adapters the plan names are refused at synth as NOT BUILT.
 *  - a CLEARANCE SOURCE, per the entry's Q5 source (`lib/clearance-source.ts`): the pool's groups, a
 *    mapping, or a fixed set.
 *
 * So a second issuer is one registry entry, and nothing above the directory branches on which issuer a
 * person came from. A test selects a stub factory once (`__selectSeamsForTests`) and every consumer
 * uses it, which is how "selected once, used everywhere" is proven rather than reviewed.
 *
 * `backend/test/lib/clearance-has-one-provider-seam.test.ts` refuses an adapter constructed anywhere in
 * `backend/lambda` but here and in the adapters' own files.
 */
import { isTranslation, type TrustedIssuer } from '../../../lib/config/issuers';
import { cognitoPoolDirectory, type CognitoPoolDirectory, type PoolRecord } from './cognito-pool-directory.js';
import {
  CognitoClearanceSource,
  clearanceClient,
  fixedClearanceSource,
  groupsClearanceSource,
  translatedGroupsClearanceSource,
  mappingClearanceSource,
  type ClearanceSource,
  type IssuerClearanceSource,
} from './clearance-source.js';
import { claimsDirectory, type ClaimsDirectory } from './claims-directory.js';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { dynamoScimStore } from './scim/store.js';
import type { ScimStore } from './scim/receiver.js';

/**
 * VERIFICATION IS THE ISSUER'S, the same rule for every kind of issuer. An address its issuer marks unverified receives no
 * notification; the only mail it gets is the issuer's own verification mail. An issuer that sends no such mark has
 * verified the address itself, as a corporate directory does from the start.
 */
export function verifiedAddress<T>(email: T, verified: unknown): T | undefined {
  return String(verified).toLowerCase() === 'false' ? undefined : email;
}

/** What an issuer's store says about one subject. Display attributes and state, never an identity. */
export interface SubjectRecord {
  subject: string;
  enabled: boolean;
  email: string | null;
  /** A display name, or null when the record names nobody. */
  name: string | null;
}

/**
 * ONE ISSUER'S DIRECTORY, asked by subject, in the issuer's own terms. It never resolves identity: who a
 * subject IS is the core's question, answered through `Identities`. A method an adapter does not have is
 * a question its store cannot answer (a claims copy has no groups and no address search).
 */
export interface DirectoryAdapter {
  readonly kind: 'cognito' | 'claims' | 'none' | 'scim';
  /**
   * True where `usersInGroup` takes an AgentEchelon group and translates it to the provider's own (a SCIM store keeps the
   * provider's groups, which the issuer's clearance map translates), so an issuer whose groups are translated is still listed.
   */
  readonly translates?: boolean;
  readonly issuerId: string;
  /** The store's identity, so two entries reading one pool are asked once. */
  readonly storeKey: string;
  /** A display name for the subject, or null. */
  nameOf?(subject: string): Promise<string | null>;
  /**
   * The subject's contact, for the person it resolved to, or null when the store holds none for them or
   * reports their account disabled. Throws when the store cannot be read.
   */
  contactOf?(subject: string, personArn: string): Promise<{ email: string | null; name: string | null; phone?: string | null } | null>;
  /**
   * The subject's record with its enabled state, or null when the store has no such subject. Only a store
   * that keeps account state has this; `Directory.accountState` reads it at every vend.
   */
  record?(subject: string): Promise<SubjectRecord | null>;
  /** Every member of a group, enabled or not. Throws when the group cannot be listed. */
  usersInGroup?(group: string): Promise<SubjectRecord[]>;
  /** The store's group names that start with `prefix`. */
  listGroups?(prefix?: string): Promise<string[]>;
  /** The groups a subject holds. Throws when they cannot be read. */
  groupsOf?(subject: string): Promise<string[]>;
  /** The subjects whose address is exactly `address`. Only a store that keeps addresses has this. */
  subjectsByAddress?(address: string): Promise<SubjectRecord[]>;
}

/** The two seams of one issuer. */
export interface IssuerSeam {
  issuer: TrustedIssuer;
  directory: DirectoryAdapter;
  clearance: IssuerClearanceSource;
}

/** Builds the seams of one registry entry. The deployment's is `deployedSeams`; a test selects a stub. */
export type SeamFactory = (issuer: TrustedIssuer) => IssuerSeam;

/** A display name from a pool record, never an address: its name, else its email's local part. */
function nameFrom(record: PoolRecord | null): string | null {
  if (!record) return null;
  return record.name || (record.email || '').split('@')[0].trim() || null;
}

const subjectRecordOf = (r: PoolRecord): SubjectRecord => ({ subject: r.subject, enabled: r.enabled, email: r.email, name: nameFrom(r) });

/** The `cognito` adapter over one pool: its records, groups and address lookup. */
export function cognitoAdapter(issuerId: string, pool: CognitoPoolDirectory, groups: ClearanceSource): DirectoryAdapter {
  return {
    kind: 'cognito',
    issuerId,
    storeKey: `cognito:${pool.poolId}`,
    async nameOf(subject) {
      return nameFrom(await pool.record(subject));
    },
    async contactOf(subject) {
      const record = await pool.record(subject);
      // AN ACCOUNT THE POOL DISABLED IS REACHED BY NOTHING: no notice is sent to it, and a reply from its
      // address is refused, because a reply is accepted only from the address this answers. An address
      // the issuer marks unverified is not reached either (`verifiedAddress`).
      if (!record || !record.enabled) return null;
      // A NUMBER is an E.164 `phone_number` the pool holds and does not mark unverified (`verifiedAddress`).
      const number = record.attributes?.phone_number;
      const phone = typeof number === 'string' && /^\+[1-9]\d{6,14}$/.test(number)
        ? verifiedAddress(number, record.attributes?.phone_number_verified) ?? null : null;
      return { email: verifiedAddress(record.email, record.attributes?.email_verified) ?? null, name: nameFrom(record), phone };
    },
    async record(subject) {
      const r = await pool.record(subject);
      return r ? subjectRecordOf(r) : null;
    },
    async usersInGroup(group) {
      return (await pool.usersInGroup(group)).map(subjectRecordOf);
    },
    listGroups: (prefix) => pool.groupNames(prefix),
    groupsOf: (subject) => groups.groupsFor(subject),
    async subjectsByAddress(address) {
      // AN ADDRESS FINDS ONLY AN ACCOUNT THE ISSUER STANDS BEHIND. A person can write their own `email`, which the pool
      // marks unverified until they prove it, so an address they have only claimed names nobody, and the account
      // that holds it verified stays the one match.
      return (await pool.byEmail(address))
        .filter((r) => r.enabled && verifiedAddress(address, r.attributes.email_verified))
        .map(subjectRecordOf);
    },
  };
}

/** The `claims` adapter: the contact copy of the last sign-in, and nothing else. */
export function claimsAdapter(issuerId: string, copy: ClaimsDirectory): DirectoryAdapter {
  return {
    kind: 'claims',
    issuerId,
    storeKey: `claims:${issuerId}`,
    contactOf: (subject, personArn) => copy.contactOf(subject, personArn),
  };
}

/** The provider groups an issuer's clearance map translates to one AgentEchelon group. */
export function providerGroupsFor(issuer: TrustedIssuer, group: string): string[] {
  const c = issuer.clearance;
  if (!('groups' in c) || !isTranslation(c.groups)) return [];
  return Object.entries(c.groups.map as Record<string, string | string[]>)
    .filter(([, to]) => (Array.isArray(to) ? to : [to]).includes(group)).map(([from]) => from);
}

/** The AgentEchelon groups an issuer's clearance map translates a person's provider groups to. */
export function translatedGroups(issuer: TrustedIssuer, providerGroups: readonly string[]): string[] {
  const c = issuer.clearance;
  if (!('groups' in c) || !isTranslation(c.groups)) return [];
  const map = c.groups.map as Record<string, string | string[]>;
  return [...new Set(providerGroups.flatMap((g) => (map[g] === undefined ? [] : Array.isArray(map[g]) ? map[g] as string[] : [map[g] as string])))];
}

/**
 * THE `scim` ADAPTER (ADR-070 decision 0): the people and groups the provider pushed to the receiver, read from its store. A group's
 * members are the subjects of the pushed groups the clearance map translates to it, a deactivated user is disabled, and a user the
 * provider never pushed is not in the directory.
 */
export function scimAdapter(issuer: TrustedIssuer, store: ScimStore): DirectoryAdapter {
  const recordOf = (u: { subject: string; active: boolean; email?: string; givenName?: string; familyName?: string }): SubjectRecord => ({
    subject: u.subject, enabled: u.active, email: u.email ?? null, name: [u.givenName, u.familyName].filter(Boolean).join(' ') || null,
  });
  return {
    kind: 'scim',
    issuerId: issuer.id,
    storeKey: `scim:${issuer.id}`,
    translates: true,
    async usersInGroup(group) {
      const from = new Set(providerGroupsFor(issuer, group));
      if (!from.size) return [];
      const subjects = new Set((await store.listGroups()).filter((g) => from.has(g.displayName)).flatMap((g) => g.members));
      if (!subjects.size) return [];
      return (await store.listUsers()).filter((u) => subjects.has(u.subject)).map(recordOf);
    },
    async record(subject) {
      const u = await store.getUser(subject);
      return u ? recordOf(u) : null;
    },
    async contactOf(subject) {
      const u = await store.getUser(subject);
      if (!u || !u.active) return null;
      const r = recordOf(u);
      return { email: r.email, name: r.name };
    },
    async nameOf(subject) {
      const u = await store.getUser(subject);
      return u ? recordOf(u).name : null;
    },
  };
}

/**
 * A SCIM ISSUER'S CLEARANCE: the person's pushed groups, translated by the issuer's map (and bounded by its classifications where the
 * clearance is resolved, as for every issuer). A deactivated user, or one the provider never pushed, holds no group: the provider
 * pushes everyone it assigns, so one it did not push is not assigned. A store that cannot be read throws, which the reader takes as
 * undetermined, never a grant.
 */
export function scimClearanceSource(issuer: TrustedIssuer, store: ScimStore): IssuerClearanceSource {
  return {
    source: 'groups',
    issuerId: issuer.id,
    async heldFor(subject) {
      const u = await store.getUser(subject);
      if (!u || !u.active) return { groups: [] };
      const mine = (await store.listGroups()).filter((g) => g.members.includes(subject)).map((g) => g.displayName);
      return { groups: translatedGroups(issuer, mine) };
    },
  };
}

let scimDoc: DynamoDBDocumentClient | null = null;
/**
 * The store a SCIM issuer's directory reads: the receiver's table (SCIM_TABLE), granted to every directory reader. Resolved at each
 * call, so a function never asked about the issuer is not refused for lacking the table; one that is asked and lacks it throws, which
 * its caller takes as undetermined.
 */
function scimStoreOf(issuer: TrustedIssuer): ScimStore {
  const store = (): ScimStore => {
    const table = process.env.SCIM_TABLE || '';
    if (!table) throw new Error(`the ${issuer.id} directory is SCIM, and this function is not given its store (SCIM_TABLE)`);
    scimDoc ??= DynamoDBDocumentClient.from(new DynamoDBClient({}));
    return dynamoScimStore(scimDoc, table, issuer.id);
  };
  return {
    getUser: (s) => store().getUser(s), putUser: (r) => store().putUser(r), deleteUser: (s) => store().deleteUser(s), listUsers: () => store().listUsers(),
    getGroup: (id) => store().getGroup(id), putGroup: (r) => store().putGroup(r), deleteGroup: (id) => store().deleteGroup(id),
    listGroups: () => store().listGroups(),
  };
}

/** The `none` adapter: an issuer whose people are named by their AppInstanceUser alone. */
export function noDirectory(issuerId: string): DirectoryAdapter {
  return { kind: 'none', issuerId, storeKey: `none:${issuerId}` };
}

/** The clearance source an entry's Q5 declaration names. */
export function clearanceSourceFor(issuer: TrustedIssuer, adapter: DirectoryAdapter): IssuerClearanceSource {
  const c = issuer.clearance;
  if ('groups' in c && isTranslation(c.groups)) {
    // A PROVIDER'S GROUPS, TRANSLATED: they arrive on the person's token and nowhere else this deployment
    // reads (a federated pool account's custom:groups is a copy of the last sign-in), so offline the
    // clearance is undetermined, and the exchange's recorded decision is evidence, never a grant.
    return translatedGroupsClearanceSource(issuer.id);
  }
  if ('groups' in c) {
    // THE POOL'S GROUPS, through its adapter. `groups: true` is a cognito-pool's (synth refuses any other),
    // so its adapter reads them; one that somehow cannot is undetermined, never cleared.
    return adapter.groupsOf
      ? groupsClearanceSource(issuer.id, { name: `${issuer.id} groups`, groupsFor: (s) => adapter.groupsOf!(s) })
      : mappingClearanceSource(issuer.id);
  }
  if ('mapping' in c) return mappingClearanceSource(issuer.id);
  return fixedClearanceSource(issuer.id, c.fixed);
}

// ── THE DEPLOYED FACTORY ─────────────────────────────────────────────────────────────────────────

/** One pool adapter per pool per container, whichever entries name it. */
const pools = new Map<string, { pool: CognitoPoolDirectory; groups: ClearanceSource }>();

/** The pool adapter of one pool, for the console that administers it and the offboarding of its accounts. */
export function poolAdapter(poolId: string, client?: { send(command: unknown): Promise<any> }): CognitoPoolDirectory {
  if (client) return cognitoPoolDirectory(poolId, client);
  return poolOf(poolId).pool;
}

/** The pool's clearance groups provider, for the console that administers the pool. */
export function poolGroups(poolId: string, client?: { send(command: unknown): Promise<any> }): ClearanceSource {
  if (client) return new CognitoClearanceSource(client as never, poolId);
  return poolOf(poolId).groups;
}

function poolOf(poolId: string): { pool: CognitoPoolDirectory; groups: ClearanceSource } {
  let hit = pools.get(poolId);
  if (!hit) {
    hit = { pool: cognitoPoolDirectory(poolId), groups: new CognitoClearanceSource(clearanceClient(), poolId) };
    pools.set(poolId, hit);
  }
  return hit;
}

/** The deployment's factory: each entry's declared adapter and source. */
export const deployedSeams: SeamFactory = (issuer) => {
  let directory: DirectoryAdapter;
  if (issuer.directory === 'cognito' && issuer.pool) {
    const { pool, groups } = poolOf(issuer.pool);
    directory = cognitoAdapter(issuer.id, pool, groups);
  } else if (issuer.directory === 'scim') {
    const store = scimStoreOf(issuer);
    return { issuer, directory: scimAdapter(issuer, store), clearance: scimClearanceSource(issuer, store) };
  } else if (issuer.directory === 'claims') {
    directory = claimsAdapter(issuer.id, claimsDirectory(issuer.id));
  } else {
    directory = noDirectory(issuer.id);
  }
  return { issuer, directory, clearance: clearanceSourceFor(issuer, directory) };
};

/** A factory whose every issuer reads its groups from one provider and names nobody: a test's clearance seam. */
export function groupsOnlySeams(provider: ClearanceSource): SeamFactory {
  return (issuer) => ({ issuer, directory: noDirectory(issuer.id), clearance: groupsClearanceSource(issuer.id, provider) });
}

let selected: SeamFactory | null = null;

/** The factory this container uses, selected once. */
export function selectedSeams(): SeamFactory {
  return selected ?? deployedSeams;
}

/** Test seam: select a factory for every consumer in this container. `null` restores the deployed one. */
export function __selectSeamsForTests(f: SeamFactory | null): void {
  selected = f;
  pools.clear();
}
