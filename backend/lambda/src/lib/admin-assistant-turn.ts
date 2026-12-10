/**
 * THE ADMIN ASSISTANT'S TURN (DESIGN-ADMIN-AGENT-NOTIFICATIONS section 5.1): an admin asks the admin assistant, privately, in the
 * admin conversation, and it answers them privately with what is waiting and what is in alarm. Read-only: approving, rejecting,
 * accepting and declining stay console actions, reached from the link it gives.
 *
 * Every rule of section 5 holds:
 *  - ONLY IN THE ADMIN CONVERSATION, ONLY FOR AN ADMIN: a message from any other channel, from a bot, or from a person who is not
 *    an admin at the moment it is answered (the roster reconcile runs on a schedule, so membership alone is not enough) gets
 *    nothing, and is not answered.
 *  - A DEPUTY, NEVER AN AMPLIFIER: each read is offered only where the asking admin's own role holds the console capability that
 *    reads the same thing (`approve-registrations` for the waiting registrations, `manage-event-triggers` for the alarms), and
 *    each turn that reads is recorded in the access log first, naming the admin and the capabilities; a turn that cannot be
 *    recorded reads nothing.
 */
import { capabilitiesForRole } from '../../../lib/config/admin-capabilities';
import { personIdFromArn } from './person-arn';

export const ADMIN_ASSISTANT_MAX_TOOL_ROUNDS = 3;
export const ADMIN_TURN_MAX_CHARS = 2_000;

/** The default persona, where the admin assistant's active version carries none. */
export const DEFAULT_ADMIN_PERSONA = [
  'You are the admin assistant, in the admin conversation. Be direct and brief.',
  'You tell the admin what is waiting on them, such as registrations awaiting approval, each with its console link, and what is in alarm and since when.',
  'Approving, rejecting, accepting or declining is done in the console from the link; you never approve anything yourself, and you say so if asked.',
  'For analytics, point to the console\'s Analytics view.',
].join('\n');

/** The reads, each with the console capability that reads the same thing. */
export const ADMIN_TURN_READS = {
  list_waiting_registrations: 'approve-registrations',
  list_alarms: 'manage-event-triggers',
} as const;
export type AdminTurnRead = keyof typeof ADMIN_TURN_READS;

export interface AdminTurnInput {
  channelArn: string;
  senderArn: string;
  text: string;
}

export interface WaitingRegistration { registrationId: string; name?: string; kind?: string; company?: string; createdAt?: string }
export interface AlarmInState { name: string; since?: string; reason?: string }

export interface ConverseTurn {
  /** One model call with the tools offered; answers text, or the tool calls it asks for. */
  (args: { system: string; messages: unknown[]; tools: unknown[] }): Promise<{ text?: string; toolUses: { id: string; name: string; input: Record<string, unknown> }[]; assistantMessage: unknown }>;
}

export interface AdminTurnDeps {
  adminChannelArn: string;
  adminBotArn: string;
  /** Every person who is an admin now, by AppInstanceUser ARN. */
  admins: () => Promise<Set<string>>;
  /** Records the turn's reads in the access log; throws when it cannot, and the turn then reads nothing. */
  record: (line: { adminPersonId: string; channelArn: string; capabilities: string[] }) => Promise<void>;
  /** Present where the deployment routes registrations to an admin; reads the index directly, never through path B's function. */
  waitingRegistrations?: () => Promise<WaitingRegistration[]>;
  alarms?: () => Promise<AlarmInState[]>;
  converse: ConverseTurn;
  /** Posts the answer to the asking admin alone, as the admin assistant. */
  reply: (text: string) => Promise<void>;
  persona?: string;
  consoleOrigin?: string;
}

const personIdOf = (arn: string): string => personIdFromArn(arn) ?? '';

/** Whether this message is one the admin assistant answers, and why not when it is not. */
export function admitted(input: AdminTurnInput, deps: Pick<AdminTurnDeps, 'adminChannelArn' | 'adminBotArn'>): { ok: true } | { ok: false; why: string } {
  if (!deps.adminChannelArn || input.channelArn !== deps.adminChannelArn) return { ok: false, why: 'not-the-admin-conversation' };
  if (!/\/user\/[^/]+$/.test(input.senderArn) || input.senderArn === deps.adminBotArn) return { ok: false, why: 'not-a-person' };
  if (!input.text.trim()) return { ok: false, why: 'empty' };
  return { ok: true };
}

/** The reads this admin may be offered: their role's capabilities, intersected with what the deployment wires. */
export function readsFor(deps: Pick<AdminTurnDeps, 'waitingRegistrations' | 'alarms'>): AdminTurnRead[] {
  const held = new Set(capabilitiesForRole('admins').map((c) => c.key));
  return (Object.keys(ADMIN_TURN_READS) as AdminTurnRead[]).filter((read) => held.has(ADMIN_TURN_READS[read])
    && (read === 'list_waiting_registrations' ? !!deps.waitingRegistrations : !!deps.alarms));
}

const TOOL_SPECS: Record<AdminTurnRead, unknown> = {
  list_waiting_registrations: {
    toolSpec: {
      name: 'list_waiting_registrations',
      description: 'The visitors\' registrations waiting for an admin\'s approval: who, what they asked for, when, and the console link that opens each one.',
      inputSchema: { json: { type: 'object', properties: {} } },
    },
  },
  list_alarms: {
    toolSpec: {
      name: 'list_alarms',
      description: 'The deployment\'s alarms that are in alarm now, with when each went into alarm and why.',
      inputSchema: { json: { type: 'object', properties: {} } },
    },
  },
};

/** Answers one admin message, or answers nothing where it is not admitted. */
export async function runAdminTurn(input: AdminTurnInput, deps: AdminTurnDeps): Promise<{ answered: boolean; why?: string; reads: string[] }> {
  const gate = admitted(input, deps);
  if (!gate.ok) return { answered: false, why: gate.why, reads: [] };
  // AN ADMIN NOW, not when the roster was last reconciled.
  if (!(await deps.admins()).has(input.senderArn)) {
    console.warn('[AdminAssistant][SecurityEvent] refused: the sender is not an admin', JSON.stringify({ sender: personIdOf(input.senderArn) }));
    return { answered: false, why: 'not-an-admin', reads: [] };
  }
  const reads = readsFor(deps);
  // RECORDED BEFORE ANYTHING IS READ, naming the admin and the capabilities the turn may exercise.
  if (reads.length) {
    try {
      await deps.record({ adminPersonId: personIdOf(input.senderArn), channelArn: input.channelArn, capabilities: reads.map((r) => ADMIN_TURN_READS[r]) });
    } catch (err) {
      console.error('[AdminAssistant] the turn could not be recorded, so it reads nothing:', (err as Error)?.message);
      await deps.reply('I cannot read anything right now because the access log is unavailable. The console still shows what is waiting.');
      return { answered: true, why: 'unrecorded', reads: [] };
    }
  }
  const origin = (deps.consoleOrigin ?? '').replace(/\/+$/, '');
  const system = [
    deps.persona?.trim() || DEFAULT_ADMIN_PERSONA,
    origin ? `The console is at ${origin}.` : '',
    reads.length ? '' : 'You have no reads in this deployment; say what the console shows instead.',
  ].filter(Boolean).join('\n\n');
  const tools = reads.map((r) => TOOL_SPECS[r]);
  const messages: unknown[] = [{ role: 'user', content: [{ text: input.text.slice(0, ADMIN_TURN_MAX_CHARS) }] }];
  const used: string[] = [];
  for (let round = 0; round <= ADMIN_ASSISTANT_MAX_TOOL_ROUNDS; round++) {
    const out = await deps.converse({ system, messages, tools: round < ADMIN_ASSISTANT_MAX_TOOL_ROUNDS ? tools : [] });
    if (!out.toolUses.length) {
      await deps.reply((out.text ?? '').trim() || 'I have nothing to report.');
      return { answered: true, reads: used };
    }
    messages.push(out.assistantMessage);
    const results = [];
    for (const use of out.toolUses) {
      // ONLY A READ THIS TURN OFFERED: a tool name the model invents is answered as unknown and runs nothing.
      const read = reads.find((r) => r === use.name);
      let json: unknown;
      if (read === 'list_waiting_registrations') {
        const waiting = await deps.waitingRegistrations!();
        json = { count: waiting.length, registrations: waiting.map((w) => ({ ...w, ...(origin ? { console: `${origin}/?admin=users&registration=${encodeURIComponent(w.registrationId)}` } : {}) })) };
      } else if (read === 'list_alarms') {
        const alarms = await deps.alarms!();
        json = { count: alarms.length, alarms };
      } else {
        json = { error: `unknown tool: ${use.name}` };
      }
      if (read) used.push(read);
      results.push({ toolResult: { toolUseId: use.id, content: [{ json }] } });
    }
    messages.push({ role: 'user', content: results });
  }
  await deps.reply('I could not finish that. The console shows what is waiting.');
  return { answered: true, reads: used };
}
