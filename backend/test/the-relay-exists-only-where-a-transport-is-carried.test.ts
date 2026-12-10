/**
 * A CLASSIFICATION'S RELAY EXISTS WHERE THE DEPLOYMENT CARRIES SOMETHING TO RELAY, AND NOWHERE ELSE (`relayed-transports.ts`).
 *
 * The relay (`ae-transcriber-<classification>`) posts what a person said elsewhere: an email reply (`notifications` with a
 * `replyDomain`), a text or a call's line (a connector whose vendor declares `transports`), or a meeting's speech (`meetings`).
 * Through the real CDK app:
 *  - a deployment carrying none builds no relay identity, tells no function a transport, and grants the channel flow no read of
 *    a relayed turn, so no conversation it creates asks for a relay that does not exist;
 *  - each carrier builds the relay for every classification, and tells every function exactly the transports it carries;
 *  - no relay is orphaned either way: a transport is stamped only where the relay is built, and the relay is built only where a
 *    transport is stamped or meetings post transcripts.
 */
import * as path from 'path';
import { synthesizeApp, SYNTH_CALL_CARRIER } from '../lib/docs/api-contract';
import { RELAYED_TRANSPORTS_ENV } from '../lambda/src/lib/relay-vias';
import { carriedRelaysOf, CONVERSATION_TYPES } from '../lib/config/conversation-types';
import { DEFAULT_CLASSIFICATIONS } from './deploy-matrix/configurations';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SYNTH_TIMEOUT_MS = 600_000;

type Template = { Resources?: Record<string, { Type: string; Properties?: Record<string, unknown> }> };
type Templates = Record<string, Template>;

const TWILIO = SYNTH_CALL_CARRIER;

function synth(id: string, context: Record<string, unknown>): Templates {
  return synthesizeApp(REPO_ROOT, { id: `relay-${id}`, context: { analyticsMode: 'athena', ...context } }).templates as Templates;
}

/** `<stack>`: the classifications whose relay identity it creates. */
function relayIdentities(templates: Templates): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [stack, t] of Object.entries(templates)) {
    for (const [id, r] of Object.entries(t.Resources ?? {})) {
      if (r.Type !== 'AWS::CloudFormation::CustomResource' || !/^RelayIdentitiesRelay/.test(id)) continue;
      (out[stack.replace(/^AgentEchelon/, '')] ??= []).push(String(r.Properties?.Classification));
    }
  }
  return out;
}

/** Every `RELAYED_TRANSPORTS` value a function is told, deduplicated. */
function stampedTransports(templates: Templates): string[] {
  const values = new Set<string>();
  for (const t of Object.values(templates)) {
    for (const r of Object.values(t.Resources ?? {})) {
      const v = (r.Properties?.Environment as { Variables?: Record<string, unknown> } | undefined)?.Variables?.[RELAYED_TRANSPORTS_ENV];
      if (r.Type === 'AWS::Lambda::Function' && v !== undefined) values.add(String(v));
    }
  }
  return [...values];
}

/** The number of the app's functions that carry an environment (every function it builds; a vendored framework's carry none), and the number told the transports. */
function functionCounts(templates: Templates): { all: number; told: number } {
  let all = 0;
  let told = 0;
  for (const t of Object.values(templates)) {
    for (const r of Object.values(t.Resources ?? {})) {
      const variables = (r.Properties?.Environment as { Variables?: Record<string, unknown> } | undefined)?.Variables;
      if (r.Type !== 'AWS::Lambda::Function' || !variables) continue;
      all += 1;
      if (variables[RELAYED_TRANSPORTS_ENV] !== undefined) told += 1;
    }
  }
  return { all, told };
}

const relayedTurnGrants = (templates: Templates) => JSON.stringify(templates).match(/ARelayedTurnsMembership\w+/g) ?? [];

/** No relay orphaned: a stamped transport has its relay in every classification, and a relay has a transport or meetings. */
function orphans(templates: Templates, meetings: boolean): string[] {
  const relays = new Set(Object.values(relayIdentities(templates)).flat());
  const stamped = stampedTransports(templates).length > 0;
  const problems: string[] = [];
  if (stamped) for (const c of DEFAULT_CLASSIFICATIONS) if (!relays.has(c)) problems.push(`a transport is stamped and ${c} has no relay`);
  if (relays.size && !stamped && !meetings) problems.push('a relay is built and nothing carries a transport or a transcript');
  return problems;
}

describe('a deployment that carries nothing to relay', () => {
  let chatOnly: Templates;
  let base: Templates;
  beforeAll(() => {
    chatOnly = synth('chat', { capabilities: ['chat'] });
    base = synth('base', { capabilities: ['chat', 'admin', 'operations', 'notifications'] });
  }, SYNTH_TIMEOUT_MS);

  it('builds no relay identity', () => {
    expect(relayIdentities(chatOnly)).toEqual({});
    expect(relayIdentities(base)).toEqual({});
  });

  it('tells no function a transport, so no conversation it creates adds a relay', () => {
    expect(stampedTransports(chatOnly)).toEqual([]);
    expect(stampedTransports(base)).toEqual([]);
    // Every core type that may relay an email reply relays nothing here.
    const mayRelay = Object.keys(CONVERSATION_TYPES).filter((k) => (CONVERSATION_TYPES[k].relays ?? []).length);
    expect(mayRelay.length).toBeGreaterThan(0);
    for (const k of mayRelay) expect(carriedRelaysOf(k, {})).toEqual([]);
  });

  it('grants the channel flow no read of a relayed turn', () => {
    expect(relayedTurnGrants(chatOnly)).toEqual([]);
    expect(relayedTurnGrants(base)).toEqual([]);
  });

  it('orphans no relay', () => {
    expect(orphans(chatOnly, false)).toEqual([]);
    expect(orphans(base, false)).toEqual([]);
  });
});

describe('a deployment that carries a transport or a transcript', () => {
  let email: Templates;
  let twilio: Templates;
  let meetings: Templates;
  beforeAll(() => {
    email = synth('email', { capabilities: ['chat', 'notifications'], replyDomain: 'reply.example.com', replyRuleSet: 'inbound' });
    twilio = synth('twilio', { capabilities: ['chat', 'connectors'], connectors: [TWILIO] });
    meetings = synth('meetings', { capabilities: ['chat', 'meetings'] });
  }, SYNTH_TIMEOUT_MS);

  it('builds the relay of every classification in the stack of the capability that carries it', () => {
    expect(TWILIO).toBeDefined();
    expect(relayIdentities(email)).toEqual({ Notifications: [...DEFAULT_CLASSIFICATIONS] });
    expect(relayIdentities(twilio)).toEqual({ Connectors: [...DEFAULT_CLASSIFICATIONS] });
    expect(relayIdentities(meetings)).toEqual({ Meetings: [...DEFAULT_CLASSIFICATIONS] });
  });

  it('tells every function exactly the transports it carries, and meetings none', () => {
    expect(stampedTransports(email)).toEqual(['email:turn']);
    expect(stampedTransports(twilio)).toEqual(['sms:turn,call:record']);
    expect(stampedTransports(meetings)).toEqual([]);
    const counts = functionCounts(twilio);
    expect(counts.all).toBeGreaterThan(20);
    expect(counts.told).toBe(counts.all);
  });

  it('grants the channel flow the read of a relayed turn where a turn is relayed, and not for transcripts', () => {
    expect(relayedTurnGrants(email).sort()).toEqual(['ARelayedTurnsMembershipAsARelay', 'ARelayedTurnsMembershipInAClassifiedConversation']);
    expect(relayedTurnGrants(twilio).sort()).toEqual(['ARelayedTurnsMembershipAsARelay', 'ARelayedTurnsMembershipInAClassifiedConversation']);
    expect(relayedTurnGrants(meetings)).toEqual([]);
  });

  it('adds the relay to a type only for a transport the deployment carries', () => {
    expect(carriedRelaysOf('general', { [RELAYED_TRANSPORTS_ENV]: 'email:turn' })).toEqual(['email']);
    expect(carriedRelaysOf('general', { [RELAYED_TRANSPORTS_ENV]: 'sms:turn,call:record' })).toEqual([]);
  });

  it('orphans no relay', () => {
    expect(orphans(email, false)).toEqual([]);
    expect(orphans(twilio, false)).toEqual([]);
    expect(orphans(meetings, true)).toEqual([]);
  });
});
