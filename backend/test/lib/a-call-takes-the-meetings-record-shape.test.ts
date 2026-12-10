/**
 * A CALL TAKES THE MEETING'S RECORD SHAPE (DESIGN-TELEPHONY section 4; DESIGN-ASSISTANT-MEETINGS C.9.1).
 *
 *  - A call's line is posted into the call's own transcript conversation, a `meeting-transcript` conversation at an id derived
 *    from the conversation and the call, by the classification's transcriber, with the transcript marker naming the member and
 *    the call, so `readTranscriptLine` reads it as it reads a meeting's line. A member's message carrying the marker is not one.
 *  - The router serves a call's record through its `call-record` alias alone, and that alias serves nothing else.
 *  - `started` opens the transcript conversation only for the call's first leg, watched in this classification for this
 *    conversation, naming a member who consented, in an open conversation whose type relays `call`.
 *  - `ended` posts the call's card only where the transcript conversation records this call for this conversation, and once.
 *  - The creator serves a call's transcript conversation to the router alone (the role-add alias).
 *  - At synth, the ingress may invoke its classification's router by the call-record alias alone, and the alias exists only where
 *    a twilio connector carries the classification's calls.
 */
process.env.CLASSIFICATION = 'standard';
/* eslint-disable @typescript-eslint/no-var-requires */
const { handleCallRecord } = require('../../lambda/src/lib/telephony/call-records') as typeof import('../../lambda/src/lib/telephony/call-records');
import * as fs from 'fs';
import * as path from 'path';
import { callRecordDeps } from '../../lambda/src/lib/telephony/call-leg-deps';
import { callRecordAliasRefusal, CALL_RECORD_ALIAS } from '../../lambda/src/lib/call-record-callers';
import { creatorAliasRefusal } from '../../lambda/src/lib/creator-callers';
import { callTranscriptChannelIdOf, readTranscriptLine, transcriberArnFor, transcriptChannelIdOf } from '../../lambda/src/lib/meeting-transcriber';
import { callTranscriptArnOf } from '../../lambda/src/lib/transcript-conversation';
import { shippedMessageTemplate } from '../../lambda/src/lib/shipped-message-templates';
import { renderMessageTemplate } from '../../lambda/src/lib/message-template';
import { useDefaultDeployment, useFieldServiceTypes } from '../helpers/field-service-deployment';
import { routerSource } from '../helpers/router-source';

// THE DEMO'S DECLARED TYPES, beside the core types, for every test in this file.
useFieldServiceTypes();
afterAll(() => { useDefaultDeployment(); });

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
const ROOM = `${APP}/channel/visit-1`;
const TECH = `${APP}/user/tech`;
const CLS = 'standard';
const CALL = `CA${'a'.repeat(32)}`;
const OTHER_CALL = `CA${'c'.repeat(32)}`;
const ROUTER = 'arn:aws:lambda:us-east-1:111122223333:function:AgentEchelon-Standard-AgentHandler1234';

describe('a call\'s line is a line of its own transcript conversation', () => {
  it('is posted bearing the transcriber, into the call\'s transcript conversation, and read back as the member\'s line of the call', async () => {
    const sent: any[] = [];
    const deps = callRecordDeps({ appInstanceArn: APP, classification: CLS, routerArnParameter: '/p' }, { send: async (c: any) => { sent.push(c.input); return { MessageId: 'm1' }; } })!;
    expect(await deps.line({ room: ROOM, callId: CALL, memberArn: TECH, text: 'Which door?', at: 1_700_000_000_000, requestToken: 'tr-1' })).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].ChannelArn).toBe(callTranscriptArnOf(ROOM, CALL));
    expect(sent[0].ChannelArn).not.toBe(ROOM);
    expect(sent[0].ChimeBearer).toBe(transcriberArnFor(APP, CLS));
    const line = readTranscriptLine({ Sender: { Arn: sent[0].ChimeBearer }, Content: sent[0].Content, Metadata: sent[0].Metadata }, CLS);
    expect(line).toEqual({ speaker: 'tech', meetingId: CALL, at: 1_700_000_000_000, text: 'Which door?' });
    // DENY: the same message from a member is that member's chat, never a line.
    expect(readTranscriptLine({ Sender: { Arn: TECH }, Content: sent[0].Content, Metadata: sent[0].Metadata }, CLS)).toBeNull();
  });

  it('answers false, and throws nothing, where the transcript conversation does not take the line', async () => {
    const deps = callRecordDeps({ appInstanceArn: APP, classification: CLS, routerArnParameter: '/p' }, { send: async () => { throw Object.assign(new Error('x'), { name: 'NotFoundException' }); } })!;
    expect(await deps.line({ room: ROOM, callId: CALL, memberArn: TECH, text: 'x', at: 1, requestToken: 'tr-2' })).toBe(false);
  });

  it('is at an id of its own: one per conversation and call, never a meeting\'s', () => {
    expect(callTranscriptChannelIdOf(ROOM, CALL)).toBe(callTranscriptChannelIdOf(ROOM, CALL));
    expect(callTranscriptChannelIdOf(ROOM, CALL)).not.toBe(callTranscriptChannelIdOf(ROOM, OTHER_CALL));
    expect(callTranscriptChannelIdOf(ROOM, CALL)).not.toBe(transcriptChannelIdOf(ROOM));
    expect(callTranscriptChannelIdOf(ROOM, CALL)).toMatch(/^trn-[0-9a-f]{32}$/);
  });

  it('builds no record without the router\'s parameter', () => {
    expect(callRecordDeps({ appInstanceArn: APP, classification: CLS }, { send: async () => ({}) })).toBeUndefined();
  });
});

describe('the router serves a call\'s record through its call-record alias alone', () => {
  it('refuses a call\'s record through anything but the alias, and anything else through it', () => {
    expect(callRecordAliasRefusal(true, ROUTER)).toBe('NOT_THE_INGRESS');
    expect(callRecordAliasRefusal(true, `${ROUTER}:live`)).toBe('NOT_THE_INGRESS');
    expect(callRecordAliasRefusal(true, `${ROUTER}:${CALL_RECORD_ALIAS}`)).toBeUndefined();
    expect(callRecordAliasRefusal(false, `${ROUTER}:${CALL_RECORD_ALIAS}`)).toBe('CALL_RECORD_ONLY');
    expect(callRecordAliasRefusal(false, ROUTER)).toBeUndefined();
  });

  it('the creator serves a call\'s transcript conversation to the router alone', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../lambda/src/typed-conversation-from-event.ts'), 'utf8');
    expect(src).toContain('|| isCallTranscriptRequest(event), context?.invokedFunctionArn)');
    expect(creatorAliasRefusal(true, 'arn:aws:lambda:us-east-1:111122223333:function:creator')).toBe('NOT_THE_ROUTER');
  });
});

describe('a call\'s record, as the router reads it', () => {
  const OPEN_TAGS = { classification: CLS };
  const world = (over: Partial<{ tags: Record<string, string> | null; roomType: string; leg: any; transcriptRow: any }> = {}) => {
    const opened: string[] = [];
    const carded: string[] = [];
    const deps = {
      tags: async () => (over.tags === undefined ? OPEN_TAGS : over.tags),
      row: async (arn: string) => (arn === ROOM ? { conversationType: over.roomType ?? 'service-visit' } : over.transcriptRow) as any,
      leg: async () => (over.leg === undefined ? { room: ROOM, classification: CLS, member: TECH, consentedAt: 't' } : over.leg),
      openTranscript: async (_room: string, callId: string) => { opened.push(callId); return true; },
      card: async (_room: string, _t: string, callId: string) => { carded.push(callId); return true; },
    };
    return { deps, opened, carded };
  };
  const started = { aeCall: { event: 'started' as const, room: ROOM, callId: CALL } };
  const ended = { aeCall: { event: 'ended' as const, room: ROOM, callId: CALL } };

  it('started: opens the call\'s transcript conversation for a consented first leg of this conversation', async () => {
    const w = world();
    expect(await handleCallRecord(started, w.deps)).toEqual({ ok: true });
    expect(w.opened).toEqual([CALL]);
  });

  it.each([
    ['a closed conversation', { tags: { classification: CLS, archived: 'true' } }],
    ['another classification\'s conversation', { tags: { classification: 'premium' } }],
    ['a type that relays no call', { roomType: 'meeting' }],
    ['no watched leg', { leg: null }],
    ['a leg of another conversation', { leg: { room: `${APP}/channel/other`, classification: CLS, member: TECH, consentedAt: 't' } }],
    ['a leg of another classification', { leg: { room: ROOM, classification: 'premium', member: TECH, consentedAt: 't' } }],
    ['a leg that is not the call\'s first', { leg: { room: ROOM, classification: CLS, member: TECH, consentedAt: 't', peer: OTHER_CALL } }],
    ['a leg whose member has not consented', { leg: { room: ROOM, classification: CLS, member: TECH } }],
  ])('DENY started: %s opens nothing', async (_label, over) => {
    const w = world(over as never);
    expect((await handleCallRecord(started, w.deps)).ok).toBe(false);
    expect(w.opened).toEqual([]);
  });

  it('DENY: a malformed conversation or call id reads nothing', async () => {
    const w = world();
    expect((await handleCallRecord({ aeCall: { event: 'started', room: 'not-an-arn', callId: CALL } }, w.deps)).ok).toBe(false);
    expect((await handleCallRecord({ aeCall: { event: 'started', room: ROOM, callId: 'CA1' } }, w.deps)).ok).toBe(false);
    expect(w.opened).toEqual([]);
  });

  const record = { transcriptOf: ROOM, lastMeeting: { meetingId: CALL, createdAt: '2026-11-23T10:00:00Z', createdBy: 'tech', startedVia: 'call' } };

  it('ended: posts the call\'s card where its transcript conversation records this call for this conversation', async () => {
    const w = world({ transcriptRow: record });
    expect(await handleCallRecord(ended, w.deps)).toEqual({ ok: true });
    expect(w.carded).toEqual([CALL]);
  });

  it.each([
    ['no record', { transcriptRow: undefined }],
    ['a record of another conversation', { transcriptRow: { ...record, transcriptOf: `${APP}/channel/other` } }],
    ['a record of another call', { transcriptRow: { ...record, lastMeeting: { ...record.lastMeeting, meetingId: OTHER_CALL } } }],
    ['a meeting\'s record', { transcriptRow: { ...record, lastMeeting: { ...record.lastMeeting, startedVia: 'person' } } }],
    ['a closed conversation', { transcriptRow: record, tags: { classification: CLS, archived: 'true' } }],
  ])('DENY ended: %s posts no card', async (_label, over) => {
    const w = world(over as never);
    expect((await handleCallRecord(ended, w.deps)).ok).toBe(false);
    expect(w.carded).toEqual([]);
  });

  it('ended twice posts one card', async () => {
    const w = world({ transcriptRow: { ...record, lastMeeting: { ...record.lastMeeting, endedCardMessageId: 'm1' } } });
    expect(await handleCallRecord(ended, w.deps)).toEqual({ ok: true });
    expect(w.carded).toEqual([]);
  });
});

describe('the call\'s cards and summary', () => {
  it('says a call\'s end in its own templates, and its summary in the meeting\'s summary turn', () => {
    const said = (name: string, values: Record<string, string>) => {
      const r = renderMessageTemplate(shippedMessageTemplate(name), values, { sections: ['chat'], refusedValue: 'empty' });
      return r.ok ? r.sections.chat : '';
    };
    expect(said('call-ended-card', { duration_minutes: '4', people_names: 'Ana', transcript_link: '?conversation=trn-1' })).toContain('(?conversation=trn-1)');
    expect(said('call-summary', { duration_minutes: '4', people_names: 'Ana', transcript_link: '?conversation=trn-1', summary: 'Door fixed.' })).toContain('Door fixed.');
    const router = routerSource();
    // THE SAME SUMMARY TURN: the call's summary is scheduled as a meeting's, at the call's transcript conversation.
    expect(router).toMatch(/scheduleMeetingSummary\(transcriptArn, callId\)/);
    expect(router).toMatch(/const s = isCall \? null : await summarizeConversationMeeting/);
  });
});
