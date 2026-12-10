/**
 * A TASK CARD, AS EVERY CLIENT READS AND ANSWERS IT (ADR-063 decision 2): a workflow's task step offers its choices on a
 * targeted message's Metadata, which only the person it waits on receives, and the person takes one through
 * `POST /tasks/advance` on the person API (`backend/lambda/src/user-tasks-api.ts`). The caller is the person the edge
 * authorizer resolved from the bearer, so nothing here names whose choice it is: the server takes it only for the task's
 * current assignee, in the state the card was drawn for, and only a choice that state declares.
 *
 * The chat app and the widget both read cards with `taskCardFromMetadata` and answer with `advanceTask`, each with its
 * own bearer, so a card means the same thing on either surface.
 */
import { personUrl } from '../platform/config';

/** One field of a form a card asks for (ADR-067 WT50): its name, what it takes, and whether it may be left empty. */
export interface FormFieldOnCard { name: string; type: 'text' | 'number' | 'yes-no'; required?: boolean }

/** What a task card is drawn from: the task's id, the state it was drawn in, its choices and when it ends (epoch seconds). */
export interface TaskCardOnMessage {
  id: string; state: string; choices: string[]; expiresAt?: number; fields?: FormFieldOnCard[];
  /** It approves a document with versions: the card reads them and names the one it approves. */
  documents?: boolean;
  /** Its choices are offered at the top of the conversation, not on its message. */
  pinned?: boolean;
}

/** The answer choice of a form: the one its fields are submitted with. */
export const FORM_ANSWER_CHOICE = 'answered';

/**
 * THE TASK CARD A MESSAGE CARRIES, lifted from its Metadata by the one function the live path and the history load both
 * use, so a reload shows the card the live message showed. Anything malformed is no card.
 */
export function taskCardFromMetadata(metadata: Record<string, unknown>): TaskCardOnMessage | undefined {
  const raw = metadata.task as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== 'object') return undefined;
  const id = typeof raw.id === 'string' && raw.id.length <= 128 ? raw.id : '';
  const state = typeof raw.state === 'string' && raw.state.length <= 64 ? raw.state : '';
  const choices = Array.isArray(raw.choices) ? raw.choices.filter((c): c is string => typeof c === 'string' && c.length <= 64).slice(0, 8) : [];
  const expiresAt = typeof raw.expiresAt === 'number' && Number.isFinite(raw.expiresAt) ? raw.expiresAt : undefined;
  const fields = Array.isArray(raw.fields)
    ? raw.fields.filter((f): f is FormFieldOnCard => !!f && typeof f === 'object' && typeof (f as FormFieldOnCard).name === 'string'
      && ['text', 'number', 'yes-no'].includes((f as FormFieldOnCard).type)).slice(0, 8)
      .map((f) => ({ name: f.name, type: f.type, ...(f.required ? { required: true } : {}) }))
    : [];
  return id && state && choices.length
    ? { id, state, choices, ...(expiresAt !== undefined ? { expiresAt } : {}), ...(fields.length ? { fields } : {}), ...(raw.documents === true ? { documents: true } : {}), ...(raw.pinned === true ? { pinned: true } : {}) }
    : undefined;
}

/** A refusal the server named, shown in the client's own words (tenet D11). */
export class TaskCardError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'TaskCardError';
    this.code = code;
  }
}

/** What one answer on a card sends: the task, the state it was drawn in, and the choice, with a form's answers or a document. */
export interface TaskAdvance {
  channelArn: string;
  taskId: string;
  state: string;
  choice: string;
  answers?: Record<string, string | number | boolean>;
  document?: string;
  /** Taken from the pinned band, where the person already confirmed it. */
  confirmed?: boolean;
}

/** Take one choice on a task, as the person the bearer names. Resolves to the state the task moved to. */
export async function advanceTask(bearer: string | null | undefined, advance: TaskAdvance): Promise<{ state: string }> {
  if (!bearer) throw new TaskCardError('UNAUTHENTICATED', 'Not authenticated');
  const resp = await fetch(personUrl('/tasks/advance'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` },
    body: JSON.stringify({
      channelArn: advance.channelArn, taskId: advance.taskId, state: advance.state, choice: advance.choice,
      ...(advance.answers ? { answers: advance.answers } : {}),
      ...(advance.document ? { document: advance.document } : {}),
      ...(advance.confirmed ? { confirmed: true } : {}),
    }),
  });
  const body = await resp.json().catch(() => ({})) as { state?: string; code?: string; error?: string };
  if (!resp.ok) throw new TaskCardError(body.code || `HTTP_${resp.status}`, body.error || resp.statusText);
  return { state: body.state ?? advance.choice };
}
