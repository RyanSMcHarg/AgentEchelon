/**
 * THE PEOPLE AN OPENING EVENT NAMES BY FIELD, ADMITTED AGAINST THE CONVERSATION'S CLASSIFICATION (DESIGN-CONVERSATION-TYPES
 * section 6.1, the `{ event: 'person', field }` source).
 *
 * An opener declares its named person fields in `people` (`lib/config/event-openers.ts`), and the creator reads only those
 * (`openerPeople`). Each is resolved as `forPerson` is, then admitted the way any membership is: the person's clearance
 * reaches the classification the conversation is created at. A person who resolves to nobody, or whose clearance does
 * not reach it, is refused: not added, holding nothing. The lead (the person the conversation is for) is held to the same
 * admission, and a refused lead refuses the open.
 *
 * ON A SHARED CLASSIFICATION (`audience: 'shared'`), whose conversations hold people from outside the deployment, two
 * powers stay with the deployment's own people: the lead, who is the conversation's moderator by creation, and a role's
 * moderation. Each needs a clearance whose token is a member classification's, so a customer an event names is a member
 * and never a moderator.
 *
 * Pure: the directory and the registry are passed in, so the rules are tested without AWS.
 */
import type { PersonClearance } from './membership-source.js';
import type { ProfileRegistry } from '../../../lib/profile-registry';
import { participantRolesOf } from '../../../lib/config/participant-roles';

/** The person fields some participant role of a type takes its holder from. A field no role names is never resolved. */
export function namedPersonFieldsOf(typeKey: string): string[] {
  const fields = new Set<string>();
  for (const decl of Object.values(participantRolesOf(typeKey))) {
    for (const source of decl.from) if ('event' in source && source.event === 'person') fields.add(source.field);
  }
  return [...fields].sort();
}

export interface NamedPeopleDeps {
  /** The person an entry names (an ARN, an address, a subject), or '' when it names nobody. */
  resolve(entry: string): Promise<string>;
  clearanceOf(personArn: string): Promise<PersonClearance>;
  registry: Pick<ProfileRegistry, 'holderReaches' | 'audienceOf'>;
}

export interface NamedPeopleAdmission {
  /** Field name to the admitted person's AppInstanceUser ARN. */
  admitted: Record<string, string>;
  /** The fields whose person was refused, with why: never a person id or an address. */
  refused: Array<{ field: string; reason: 'nobody' | 'not-cleared' }>;
  /** The admitted people whose clearance is the deployment's own (a member classification's token): who may moderate. */
  ownPeople: Set<string>;
}

/** Whether a clearance reaches `classification` now. */
function reaches(clearance: PersonClearance, classification: string, registry: NamedPeopleDeps['registry']): boolean {
  return clearance.state === 'held' && registry.holderReaches({ token: clearance.token, adminPlane: clearance.adminPlane === true, held: clearance.held }, classification);
}

/** Whether a clearance is one of the deployment's own people's: its token is a member classification's. */
export function ownPerson(clearance: PersonClearance, registry: NamedPeopleDeps['registry']): boolean {
  if (clearance.state !== 'held' || !clearance.token) return false;
  try {
    return registry.audienceOf(clearance.token) === 'members';
  } catch {
    return false;
  }
}

/**
 * WHETHER A PERSON IS ONE OF THE DEPLOYMENT'S OWN PEOPLE WHERE IT MATTERS: at a shared classification, their clearance is a
 * member classification's; at any other, everyone who reaches it is. A clearance that cannot be read is not (fail closed).
 */
export async function ownPersonAt(classification: string, personArn: string, deps: Omit<NamedPeopleDeps, 'resolve'>): Promise<boolean> {
  if (deps.registry.audienceOf(classification) !== 'shared') return true;
  const clearance = await deps.clearanceOf(personArn).catch(() => ({ state: 'none' as const }));
  return ownPerson(clearance, deps.registry);
}

/**
 * THE LEAD'S ADMISSION: why the open is refused, or undefined when the lead may open it. Asked for a type whose roles take
 * a named person field, and for every open at a shared classification.
 */
export async function leadRefusal(leadArn: string, classification: string, deps: Omit<NamedPeopleDeps, 'resolve'>): Promise<string | undefined> {
  const clearance = await deps.clearanceOf(leadArn);
  if (!reaches(clearance, classification, deps.registry)) {
    return `the person this event names is not cleared for "${classification}"; refusing rather than opening a conversation they cannot read`;
  }
  if (deps.registry.audienceOf(classification) === 'shared' && !ownPerson(clearance, deps.registry)) {
    return `the person this event names is from outside the deployment, and a "${classification}" conversation is led by one of its own people; refusing`;
  }
  return undefined;
}

/**
 * EACH NAMED PERSON THE TYPE READS, RESOLVED AND ADMITTED. `people` is what the opener read from the event
 * (`openerPeople`); only the fields some role of the type names are resolved.
 */
export async function admitNamedPeople(
  typeKey: string,
  classification: string,
  people: Readonly<Record<string, string>> | undefined,
  deps: NamedPeopleDeps,
): Promise<NamedPeopleAdmission> {
  const out: NamedPeopleAdmission = { admitted: {}, refused: [], ownPeople: new Set() };
  for (const field of namedPersonFieldsOf(typeKey)) {
    const entry = people?.[field]?.trim();
    if (!entry) continue;
    const arn = await deps.resolve(entry);
    if (!arn) { out.refused.push({ field, reason: 'nobody' }); continue; }
    const clearance = await deps.clearanceOf(arn);
    if (!reaches(clearance, classification, deps.registry)) { out.refused.push({ field, reason: 'not-cleared' }); continue; }
    out.admitted[field] = arn;
    if (ownPerson(clearance, deps.registry)) out.ownPeople.add(arn);
  }
  return out;
}

/**
 * Whether a holding of a role that confers moderation may make its holder a moderator: always, except at a shared
 * classification, where the holder is one of the deployment's own people.
 */
export function eventModeratorAdmits(classification: string, personId: string, admission: Pick<NamedPeopleAdmission, 'ownPeople'>, registry: Pick<ProfileRegistry, 'audienceOf'>): boolean {
  if (registry.audienceOf(classification) !== 'shared') return true;
  return [...admission.ownPeople].some((arn) => arn === personId || arn.endsWith(`/user/${personId}`));
}
