/**
 * ONE IDENTITY PROVIDER'S ADAPTER (SPEC-CONNECTORS, "Linking from the identity provider's assignment"): what the generic linker
 * (`idp-account-linker.ts`) asks of a provider, and nothing more.
 *
 *  - `hintsOf`: which user, and which app, an event is about. A hint is a reason to read the provider again, never a fact: nothing in
 *    an event is written. The linker has already checked the event's source and `detail-type` against the issuer's declaration.
 *  - `user`, `assignment`, `assignments`: the provider's own record, read with the deployment's own credential. Each answers a state
 *    the linker decides from; an id of the wrong shape is never sent, and a provider that cannot answer throws `IdpUnavailable`.
 *  - UNCLEAR IS NOT ABSENT: an answer that does not say which (a not-found that could be a wrong or deleted app, a user outside the
 *    API client's reach, a refusal of scope) is `unclear` with its reason, never `gone` or `absent`. The linker changes nothing on
 *    it and tells the admins; an adapter answers `gone` or `absent` only once it has confirmed what the not-found means.
 *
 * An adapter decides nothing: which person, which account, whether to link, unlink or refuse, and what is recorded, are the linker's.
 */
import type { RuntimeIdpProvisioning } from '../../../../lib/config/idp-provisioning';

/** A user, and the app, an event names. Ids of the provider's own shapes. */
export interface ProvisioningHint {
  userId: string;
  appId?: string;
}

/** A user's state at the provider: `active` links, `inactive` and `gone` unlink, `other` changes nothing, `unclear` changes nothing and is told. */
export type IdpUserState = 'active' | 'inactive' | 'gone' | 'other' | { state: 'unclear'; reason: IdpUnclearReason };

/** Why a provider's answer does not say whether a user or an assignment exists. */
export type IdpUnclearReason = 'app-not-found' | 'app-inactive' | 'user-not-found' | 'forbidden';

/** An app assignment: `absent` and `inactive` unlink, `active` links from its fields, `other` changes nothing, `unclear` changes nothing and is told. */
export type IdpAssignment = { state: 'absent' } | { state: 'active' | 'inactive' | 'other'; fields: Record<string, string> } | { state: 'unclear'; reason: IdpUnclearReason };

export type FetchLike = (url: string, init: {
  method: string; headers: Record<string, string>; body?: URLSearchParams; signal?: AbortSignal; redirect?: 'error';
}) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; headers?: { get(name: string): string | null } }>;

/** What a provider's API calls are given: the network, the issuer's one secret, the clock and randomness. */
export interface IdpApiDeps {
  fetch: FetchLike;
  /** The issuer's API client secret (`<instance>/idp/<issuer id>/api-client`), parsed. */
  secret(): Promise<unknown>;
  now(): Date;
  random(n: number): Buffer;
}

export class IdpUnavailable extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = 'IdpUnavailable';
  }
}

/** A provider answer that does not say whether the thing asked for exists, where the linker cannot go on (the catch-up's listing). */
export class IdpUnclear extends Error {
  constructor(readonly reason: IdpUnclearReason) {
    super(`the identity provider's answer is unclear: ${reason}`);
    this.name = 'IdpUnclear';
  }
}

export interface IdpProvisioningAdapter {
  readonly adapter: string;
  hintsOf(detail: unknown): ProvisioningHint[];
  /**
   * The user's state. With `appId`, the app the user is read for, a not-found is `gone` only once the adapter has confirmed that app
   * and its own reach over users; without it, or on anything less certain, a not-found is `unclear`.
   */
  user(p: RuntimeIdpProvisioning, userId: string, d: IdpApiDeps, appId?: string): Promise<IdpUserState>;
  assignment(p: RuntimeIdpProvisioning, appId: string, userId: string, d: IdpApiDeps): Promise<IdpAssignment>;
  /**
   * The users an app is assigned to now, each with its assignment as the listing gave it, for the operator's catch-up. A listing the
   * adapter could not read whole (a page it could not parse, more pages than it follows) throws `IdpUnavailable`, never a shorter list.
   */
  assignments(p: RuntimeIdpProvisioning, appId: string, d: IdpApiDeps): Promise<Array<{ userId: string; assignment: IdpAssignment }>>;
}
