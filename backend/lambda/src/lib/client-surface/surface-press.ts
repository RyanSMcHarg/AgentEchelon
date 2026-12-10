/**
 * A CARD PRESSED ON A CLIENT SURFACE MOVES ITS TASK AS THE PERSON (integrated edition PLAN, Phase 4a item 2; decided 2026-11-24):
 * through a second person-pinned vended role that may only move tasks, through the task transition. The message vend's session
 * stays send-only.
 *
 * The person vend verifies the surface's signed interaction, resolves the person and the conversation exactly as it does for a
 * message, and mints a session on `<instance>-connector-task-<classification>` tagged with that person and that conversation. The
 * role may call one route, `SURFACE_PRESS_PATH` on `PersonApi`, IAM-authorized, and only with the classification, the person and
 * the conversation its session tags name in the path (`execute-api:Invoke` on `${aws:PrincipalTag/...}`). So the person and the
 * conversation the handler reads from the path are the ones IAM pinned, never a field of the body.
 *
 * The handler (`surfacePress`) refuses a caller that is not a session of that classification's role, a conversation of another
 * classification or an archived one, and a person who is not a member now or not cleared for it now; then the conversation's own task service decides the
 * rest against the row, as for the chat app's card (`advanceAsAssignee`): the caller is the assignee or holds a role that decides
 * it, the task is still in the state the card showed, and the choice is one that state declares.
 *
 * A CARD WITH A FORM OR A DOCUMENT (a client surface's modal) takes two more uses of the same route, each held to the same checks:
 *  - `view: true` reads what the card shows (`taskCardView`), only for a person who may press it now, from the record;
 *  - a press may carry the form's answers, which the task service holds to the form's own fields (`formAnswersOf`), and an approval
 *    names the version it approves by its key and the SHA-256 of the text it showed, which the task service holds to the latest version
 *    and the hash recorded at delivery (`DOCUMENT_MOVED`). A press naming a version must name its hash.
 */
import { connectorTaskRoleName } from '../../../../lib/config/connectors';
import { assumedRoleOf, userArnFor } from '../person-arn.js';
import { isArchived } from '../channel-classification.js';
import { FORM_FIELD_NAME, MAX_FORM_FIELDS, MAX_FORM_TEXT, formTextLength } from '../task-step.js';

export interface SurfacePressDeps {
  /** The conversation's tags, read live. Throws when they cannot be read. */
  tagsOf(channelArn: string): Promise<Record<string, string | undefined>>;
  /** Whether the person is a member now. Throws when it cannot be read. */
  isMember(channelArn: string, personArn: string): Promise<boolean>;
  /** Whether the person is cleared for the classification now, read from their issuer; false when it cannot be read. */
  isCleared(personArn: string, classification: string): Promise<boolean>;
  /** The roles the person holds in the conversation, from its own record. */
  rolesHeldBy(channelArn: string, personId: string): Promise<string[]>;
  /** The conversation's task service's answer, or null where none is published. */
  advance(classification: string, input: Record<string, unknown>): Promise<{ ok: boolean; to?: string; error?: string } | null>;
  /** The conversation's task service's card view (`taskCardView`), or null where none is published. */
  view?(classification: string, input: Record<string, unknown>): Promise<{ ok: boolean; view?: unknown; error?: string } | null>;
}

const SHA256 = /^[0-9a-f]{64}$/;

/**
 * A press's answers, held to their shape alone (the task service holds them to the form's fields), or null where they are not: at most
 * a form's fields (`MAX_FORM_FIELDS`), each named as a field is, a text answer measured as the task service measures it.
 */
function answersOf(v: unknown): Record<string, string | number | boolean> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length > MAX_FORM_FIELDS) return null;
  const out: Record<string, string | number | boolean> = {};
  for (const [k, x] of entries) {
    if (!FORM_FIELD_NAME.test(k)) return null;
    if (typeof x === 'string' ? formTextLength(x) > MAX_FORM_TEXT : typeof x === 'number' ? !Number.isFinite(x) : typeof x !== 'boolean') return null;
    out[k] = x as string | number | boolean;
  }
  return out;
}

export interface SurfacePressRequest {
  pathParameters?: Record<string, string | undefined> | null;
  requestContext?: { identity?: { userArn?: string | null } | null } | null;
  body?: string | null;
}

const CLASSIFICATION = /^[a-z][a-z0-9-]{0,31}$/;
const ID = /^[A-Za-z0-9-]{1,64}$/;
const TASK_ID = /^[A-Za-z0-9_.:#-]{1,128}$/;
const TOKEN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export async function surfacePress(
  event: SurfacePressRequest,
  c: { appInstanceArn: string; resourcePrefix: string },
  deps: SurfacePressDeps,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const refuse = (status: number, code: string) => ({ status, body: { error: 'That choice could not be taken', code } });
  const p = event.pathParameters ?? {};
  const classification = String(p.classification ?? '');
  const personId = String(p.personId ?? '');
  const conversationId = String(p.conversationId ?? '');
  if (!CLASSIFICATION.test(classification) || !ID.test(personId) || !ID.test(conversationId)) return refuse(400, 'MALFORMED_PATH');
  // THE CALLER IS A SESSION OF THIS CLASSIFICATION'S CARD-PRESS ROLE, whose policy admits this path for its tags alone.
  const role = assumedRoleOf(event.requestContext?.identity?.userArn);
  if (role !== connectorTaskRoleName(c.resourcePrefix, classification)) return refuse(403, 'NOT_A_SURFACE_PRESS');
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(event.body || '{}') as Record<string, unknown>;
  } catch {
    return refuse(400, 'MALFORMED_BODY');
  }
  const taskId = typeof body.taskId === 'string' && TASK_ID.test(body.taskId) ? body.taskId : '';
  const state = typeof body.state === 'string' && TOKEN.test(body.state) ? body.state : '';
  const viewing = body.view === true;
  const choice = typeof body.choice === 'string' && TOKEN.test(body.choice) ? body.choice : '';
  if (!taskId || !state || (!viewing && !choice)) return refuse(400, 'MALFORMED_BODY');
  // A VIEW NAMES THE CARD AND NOTHING ELSE; A PRESS'S ANSWERS AND ITS VERSION ARE OF THEIR SHAPES, a version always with its hash.
  if (viewing && Object.keys(body).some((k) => !['taskId', 'state', 'view'].includes(k))) return refuse(400, 'MALFORMED_BODY');
  const answers = body.answers === undefined ? undefined : answersOf(body.answers);
  if (body.answers !== undefined && !answers) return refuse(400, 'MALFORMED_BODY');
  const document = typeof body.document === 'string' && body.document.length > 0 && body.document.length <= 300 ? body.document : undefined;
  const documentSha256 = typeof body.documentSha256 === 'string' && SHA256.test(body.documentSha256) ? body.documentSha256 : undefined;
  if ((body.document !== undefined && !document) || (body.documentSha256 !== undefined && !documentSha256) || !!document !== !!documentSha256) return refuse(400, 'MALFORMED_BODY');
  const channelArn = `${c.appInstanceArn}/channel/${conversationId}`;
  const personArn = userArnFor(c.appInstanceArn, personId);
  try {
    const tags = await deps.tagsOf(channelArn);
    if (tags.classification !== classification) return refuse(403, 'OTHER_CLASSIFICATION');
    if (isArchived(tags)) return refuse(409, 'CONVERSATION_ARCHIVED');
    if (!(await deps.isMember(channelArn, personArn))) return refuse(403, 'NOT_A_MEMBER');
    // CLEARED HERE TOO, not only where the press session was minted: a person whose clearance was removed since is refused.
    if (!(await deps.isCleared(personArn, classification).catch(() => false))) return refuse(403, 'NOT_CLEARED');
    const callerRoles = await deps.rolesHeldBy(channelArn, personId);
    if (viewing) {
      const seen = deps.view ? await deps.view(classification, { taskId, channelArn, callerPersonId: personId, state, ...(callerRoles.length ? { callerRoles } : {}) }) : null;
      if (!seen) return refuse(503, 'TASK_SERVICE_UNAVAILABLE');
      return seen.ok ? { status: 200, body: { view: seen.view } } : refuse(409, seen.error ?? 'REFUSED');
    }
    const out = await deps.advance(classification, {
      taskId, channelArn, callerPersonId: personId, state, choice, ...(callerRoles.length ? { callerRoles } : {}),
      ...(answers ? { answers } : {}), ...(document ? { document, documentSha256 } : {}),
    });
    if (!out) return refuse(503, 'TASK_SERVICE_UNAVAILABLE');
    return out.ok ? { status: 200, body: { taskId, state: out.to } } : refuse(409, out.error ?? 'REFUSED');
  } catch (err) {
    console.error('[surface-press] the press could not be taken', { classification, err: (err as Error)?.name });
    return refuse(503, 'UNAVAILABLE');
  }
}
