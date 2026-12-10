/**
 * THE SUBJECT PROVISIONER: `provisionSubject` as an operation one caller may invoke (P-13).
 *
 * A `provisioned-only` issuer (a `host-assertion` host, `lib/config/issuers.ts`) is never minted for. A
 * subject of one reaches only a person somebody pre-assigned it to, with a `pending` row in `Identities`
 * that the credential exchange binds once at that subject's first sign-in. This function writes those rows
 * and nothing else (`provisionSubject`, `lib/person-identity.ts`).
 *
 * ── ONE FUNCTION PER CALLER, AND THE CALLER IS THE FUNCTION'S OWN ─────────────────────────────────
 *
 * Two callers may provision, and nobody else: the admin backend (`AdminServices`, an administrator's
 * `POST /users/provision`) and the connector resolver (`Connectors`, a person a vendor names, V8). A direct
 * invoke attests nothing about its caller, so the caller is not read from the request. Each caller has its
 * own provisioner, built from this file with `PROVISION_CALLER` fixed at synth (`SubjectProvisioner`,
 * `lib/constructs/subject-provisioner.ts`), and each caller's role holds `lambda:InvokeFunction` on its own
 * provisioner alone. So the two layers are:
 *
 *  1. IAM. Only the caller's role may invoke its provisioner, and the provisioner's role may `PutItem` on
 *     `Identities` only under the keys of the issuers that caller may provision for
 *     (`dynamodb:LeadingKeys`), and only the attributes a `pending` row carries (`dynamodb:Attributes`).
 *  2. This handler. The issuer must be one this caller may provision for (`PROVISION_ISSUERS`) and one the
 *     registry declares `provisioned-only`; the row is created and never changed; a revoked subject is left
 *     revoked. The connector caller names no existing person: it pre-assigns a fresh one, and linking a
 *     subject to a person who already exists is an administrator's decision, recorded with who made it.
 *
 * A person pre-assigned this way reaches nothing until their first sign-in binds the row (V8).
 *
 * ── THE DEPLOYMENT'S OWN APP MAKES ITS PEOPLE KNOWN BEFORE THEY SIGN IN (`apps`) ───────────────────────────
 *
 * A third caller, the connector event receiver for an app connector that declares `createsPeople` (DESIGN-EVENT-TARGETS section
 * 14.5), has a provisioner of its own whose one operation is `admitBeforeSignIn`: the person, written as their first sign-in would
 * write them, for an issuer that mints at first sign-in and is the connector's `personIssuer`, never a `provisioned-only` one. Its
 * role reaches only those issuers' keys and creates AppInstanceUsers; it writes nothing for any other issuer.
 */
import { ChimeSDKIdentityClient, DescribeAppInstanceUserCommand } from '@aws-sdk/client-chime-sdk-identity';
import { issuerById } from './lib/trusted-issuers.js';
import { isProvisionedOnly } from '../../lib/config/issuers';
import { adminTwinOwnerId, isPersonOf, personIdFromArn } from './lib/person-arn.js';
import { admitBeforeSignIn, PersonNotActive, provisionSubject, type PersonIdentityDeps, type Provisioner } from './lib/person-identity.js';
import { chimeIdentityClient } from './lib/chime/clients.js';
// The deployment's set, read at runtime from the rows its stacks publish, before the handler runs.
import { withProfileRegistry } from '../../lib/profile-registry';

/** What a caller asks. `actor` is the administrator, for the record; the connector caller names its connector. */
export interface ProvisionRequest {
  op: 'provisionSubject' | 'admitBeforeSignIn';
  issuer: string;
  subject: string;
  /** Admin only: the AppInstanceUser the subject is linked to. Absent, a fresh person is pre-assigned. */
  appInstanceUserArn?: string;
  /** Who is provisioning: the administrator's person id (admin), or the connector id (connectors). */
  actor: string;
}

export type ProvisionAnswer =
  | { ok: true; state: 'provisioned'; personArn: string }
  | { ok: true; state: 'exists'; status: string }
  /** `admitBeforeSignIn`: the person, now known (`created` when this call made their AppInstanceUser). */
  | { ok: true; state: 'admitted'; personArn: string; created: boolean }
  | { ok: false; code: 'INVALID_REQUEST' | 'ISSUER_NOT_PROVISIONABLE' | 'UNKNOWN_PERSON' | 'NOT_THIS_CALLER'; error: string };

export interface ProvisionDeps {
  caller: Provisioner | null;
  /** The issuer ids this caller may provision for, fixed at synth. */
  issuers: readonly string[];
  appInstanceArn: string;
  identity?: PersonIdentityDeps;
  /** The person written before their sign-in. Default `admitBeforeSignIn`. */
  admit?: typeof admitBeforeSignIn;
  /** True when the AppInstanceUser exists. */
  personExists?: (personArn: string) => Promise<boolean>;
}

const SUBJECT = /^[^\u0000-\u001f|]{1,256}$/;

const refuse = (code: Extract<ProvisionAnswer, { ok: false }>['code'], error: string): ProvisionAnswer => {
  console.warn('[ProvisionSubject][SecurityEvent] refused', { code });
  return { ok: false, code, error };
};

export async function handleProvision(raw: unknown, deps: ProvisionDeps): Promise<ProvisionAnswer> {
  const req = (raw && typeof raw === 'object' ? raw : {}) as Partial<ProvisionRequest>;
  // NO CALLER CONFIGURED IS NO CALLER: a provisioner built without one writes nothing.
  if (deps.caller !== 'admin' && deps.caller !== 'connectors' && deps.caller !== 'apps') return refuse('NOT_THIS_CALLER', 'this provisioner serves no caller');
  if (deps.caller === 'apps') return admitForApp(req, deps);
  if (req.op !== 'provisionSubject') return refuse('INVALID_REQUEST', 'the operation is provisionSubject');
  const issuerId = typeof req.issuer === 'string' ? req.issuer : '';
  const subject = typeof req.subject === 'string' ? req.subject : '';
  const actor = typeof req.actor === 'string' ? req.actor.trim() : '';
  if (!issuerId || !SUBJECT.test(subject) || !actor) return refuse('INVALID_REQUEST', 'an issuer, a subject and an actor are required');

  // THE ISSUER: one this caller may provision for, and one the registry declares provisioned-only.
  const issuer = issuerById(issuerId);
  if (!deps.issuers.includes(issuerId) || !issuer || !isProvisionedOnly(issuer)) {
    return refuse('ISSUER_NOT_PROVISIONABLE', `"${issuerId}" is not a provisioned-only issuer this caller provisions for`);
  }

  // A LINK TO A PERSON WHO EXISTS IS AN ADMINISTRATOR'S DECISION.
  let personArn: string | undefined;
  if (req.appInstanceUserArn !== undefined) {
    if (deps.caller !== 'admin') return refuse('NOT_THIS_CALLER', 'a connector pre-assigns a new person and never links an existing one');
    const arn = String(req.appInstanceUserArn);
    const id = personIdFromArn(arn);
    if (!id || !isPersonOf(arn, deps.appInstanceArn) || adminTwinOwnerId(id)) {
      return refuse('INVALID_REQUEST', 'appInstanceUserArn names a person of this app instance');
    }
    if (!(await (deps.personExists ?? describedPersonExists)(arn))) return refuse('UNKNOWN_PERSON', 'no such person');
    personArn = arn;
  }

  const result = await provisionSubject(
    { issuer: issuerId, subject, ...(personArn ? { personArn } : {}), provisionedBy: deps.caller },
    { ...deps.identity, actor: `${deps.caller}:${actor}`.slice(0, 200) },
  );
  return result.state === 'provisioned'
    ? { ok: true, state: 'provisioned', personArn: result.personArn }
    : { ok: true, state: 'exists', status: result.status };
}

/**
 * THE APPS CALLER'S ONE OPERATION: a subject of one of its issuers, each an issuer that mints at first sign-in, made known now. It names
 * no existing person and takes no ARN: the person is whoever that subject's sign-in would be.
 */
async function admitForApp(req: Partial<ProvisionRequest>, deps: ProvisionDeps): Promise<ProvisionAnswer> {
  if (req.op !== 'admitBeforeSignIn') return refuse('INVALID_REQUEST', 'the operation is admitBeforeSignIn');
  if (req.appInstanceUserArn !== undefined) return refuse('NOT_THIS_CALLER', 'an app makes a subject known and never links an existing person');
  const issuerId = typeof req.issuer === 'string' ? req.issuer : '';
  const subject = typeof req.subject === 'string' ? req.subject : '';
  const actor = typeof req.actor === 'string' ? req.actor.trim() : '';
  if (!issuerId || !SUBJECT.test(subject) || !actor) return refuse('INVALID_REQUEST', 'an issuer, a subject and an actor are required');
  const issuer = issuerById(issuerId);
  // A PROVISIONED-ONLY ISSUER'S SUBJECT REACHES ONLY THE PERSON SOMEBODY PRE-ASSIGNED: never made known by an app.
  if (!deps.issuers.includes(issuerId) || !issuer || isProvisionedOnly(issuer)) {
    return refuse('ISSUER_NOT_PROVISIONABLE', `"${issuerId}" is not an issuer this app makes its people known in`);
  }
  try {
    const person = await (deps.admit ?? admitBeforeSignIn)({ issuer: issuerId, subject }, { ...deps.identity, actor: `apps:${actor}`.slice(0, 200) });
    return { ok: true, state: 'admitted', personArn: person.personArn, created: person.created };
  } catch (err) {
    if (err instanceof PersonNotActive) return { ok: true, state: 'exists', status: err.status };
    throw err;
  }
}

let chime: ChimeSDKIdentityClient | null = null;
async function describedPersonExists(personArn: string): Promise<boolean> {
  chime ??= chimeIdentityClient({ region: process.env.AWS_REGION || 'us-east-1' });
  try {
    await chime.send(new DescribeAppInstanceUserCommand({ AppInstanceUserArn: personArn }));
    return true;
  } catch (err) {
    if ((err as { name?: string }).name === 'NotFoundException') return false;
    throw err;
  }
}

function issuersFromEnv(): string[] {
  try {
    const parsed = JSON.parse(process.env.PROVISION_ISSUERS || '[]');
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

export const handler = withProfileRegistry((event: unknown): Promise<ProvisionAnswer> => {
  const caller = process.env.PROVISION_CALLER;
  return handleProvision(event, {
    caller: caller === 'admin' || caller === 'connectors' || caller === 'apps' ? caller : null,
    issuers: issuersFromEnv(),
    appInstanceArn: process.env.APP_INSTANCE_ARN || '',
  });
});
