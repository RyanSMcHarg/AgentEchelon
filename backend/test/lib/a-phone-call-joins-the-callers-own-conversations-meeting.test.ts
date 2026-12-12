/**
 * A phone call on the account's existing PSTN Audio joins the caller's own conversation's meeting (DESIGN-ASSISTANT-MEETINGS C.2.1).
 *
 * The flow is driven event by event, as the SIP media application drives it, with the call's state carried in its
 * TransactionAttributes from one answer to the next.
 */
import { takeCall, type CallFlowDeps, type SmaEvent, type SmaResponse, RING_PAUSE_SECONDS } from '../../lambda/src/lib/pstn-audio/call-flow';

const CALLER = '+12065550123';
const OWN = 'arn:aws:chime:us-east-1:111122223333:app-instance/ai/channel/own-maria';
const CALL = 'arn:aws:chime:us-east-1:111122223333:app-instance/ai/channel/call-1';
const LINES = {
  language: 'en-US', voice: 'Joanna', greeting: 'Thank you for calling.', stillRinging: 'Still ringing.', connected: 'You are connected.',
  whichPerson: 'For {name}, press {digit}.', leaveMessage: 'Please leave a message.', messageTaken: 'Thank you, goodbye.', unavailable: 'We cannot take your call.',
};

function deps(over: Partial<CallFlowDeps> = {}) {
  const logs: string[] = [];
  const started: Array<[string, string]> = [];
  const left: string[] = [];
  const voicemails: unknown[] = [];
  const released: number[] = [];
  const opened: string[] = [];
  let now = 1_000_000;
  let here: string[] = ['maria'];
  const d: CallFlowDeps = {
    lines: LINES, ringSeconds: 30, voicemailSeconds: 120, voicemailBucket: 'vm-bucket', classification: 'customer', answerer: 'ryan',
    now: () => now,
    admit: async () => undefined,
    release: async (m) => { released.push(m); },
    openCallConversation: async () => { opened.push('phone-call'); return CALL; },
    peopleWithNumber: async (n) => (n === CALLER ? [{ personId: 'maria', name: 'Maria' }] : []),
    ownConversationOf: (p) => (p === 'maria' || p === 'mario' ? OWN : undefined),
    reaches: async () => 'reaches',
    startMeeting: async (arn, p) => { started.push([arn, p]); return { meetingId: 'm-1', meetingConversationArn: `${OWN}-meeting` }; },
    attend: async () => ({ attendeeId: 'a-caller', joinToken: 'jt-1' }),
    attendees: async () => here,
    leave: async (_m, a) => { left.push(a); },
    voicemailLeft: async (v) => { voicemails.push(v); },
    log: (code, fields) => logs.push(JSON.stringify({ code, ...fields })),
    ...over,
  };
  return { d, logs, started, left, voicemails, released, opened, advance: (s: number) => { now += s * 1000; }, setHere: (h: string[]) => { here = h; } };
}

const event = (type: string, attrs?: Record<string, string>, extra: Partial<SmaEvent> = {}, caller: string | null = CALLER): SmaEvent => ({
  InvocationEventType: type,
  CallDetails: {
    TransactionId: 'tx-1', TransactionAttributes: attrs,
    Participants: [{ CallId: 'call-1', ParticipantTag: 'LEG-A', From: '+15550000000', SipHeaders: caller ? { 'X-Original-Caller': caller } : {} }],
  },
  ...extra,
});
const types = (r: SmaResponse) => r.Actions.map((a) => a.Type);
const spoken = (r: SmaResponse) => r.Actions.filter((a) => a.Type === 'Speak').map((a) => String(a.Parameters.Text)).join(' ');

describe('a known caller joins their own conversation\'s meeting, which rings the answerer', () => {
  it('starts the meeting of the caller\'s own conversation and joins the caller to it at once, as themselves', async () => {
    const h = deps();
    const r = await takeCall(event('NEW_INBOUND_CALL'), h.d);
    expect(h.started).toEqual([[OWN, 'maria']]);
    expect(types(r)).toEqual(['Speak', 'JoinChimeMeeting']);
    expect(r.Actions[1].Parameters).toEqual({ CallId: 'call-1', JoinToken: 'jt-1', MeetingId: 'm-1' });
    expect(spoken(r)).toContain('Thank you for calling.');
    expect(r.TransactionAttributes).toMatchObject({ stage: 'ringing', meetingId: 'm-1', personId: 'maria', attendeeId: 'a-caller', channelArn: OWN });
  });

  it('pauses while the call rings, says it is still ringing now and then, and tells the caller when the answerer joins', async () => {
    const h = deps();
    let r = await takeCall(event('NEW_INBOUND_CALL'), h.d);
    for (let i = 1; i <= 3; i += 1) {
      h.advance(RING_PAUSE_SECONDS);
      r = await takeCall(event('ACTION_SUCCESSFUL', r.TransactionAttributes), h.d);
      expect(types(r)).toEqual(['Speak']);
      expect(spoken(r).includes('Still ringing.')).toBe(i === 3);
    }
    h.setHere(['maria', 'ryan']);
    r = await takeCall(event('ACTION_SUCCESSFUL', r.TransactionAttributes), h.d);
    expect(spoken(r)).toContain('You are connected.');
    expect(r.TransactionAttributes?.stage).toBe('connected');
    // CONNECTED: the meeting carries the call, and nothing more is said.
    expect(types(await takeCall(event('ACTION_SUCCESSFUL', r.TransactionAttributes), h.d))).toEqual([]);
  });

  it('nobody in ring time: the caller leaves the meeting and records a voicemail kept under their conversation', async () => {
    const h = deps();
    let r = await takeCall(event('NEW_INBOUND_CALL'), h.d);
    h.advance(31);
    r = await takeCall(event('ACTION_SUCCESSFUL', r.TransactionAttributes), h.d);
    expect(h.left).toEqual(['a-caller']);
    expect(types(r)).toEqual(['Speak', 'RecordAudio']);
    expect(r.Actions[1].Parameters).toMatchObject({ DurationInSeconds: 120, RecordingTerminators: ['#'], RecordingDestination: { Type: 'S3', BucketName: 'vm-bucket', Prefix: 'voicemail/customer/own-maria/tx-1.wav' } });
    r = await takeCall(event('ACTION_SUCCESSFUL', r.TransactionAttributes, { ActionData: { Type: 'RecordAudio' } }), h.d);
    expect(h.voicemails).toEqual([{ key: 'voicemail/customer/own-maria/tx-1.wav', channelArn: OWN, personId: 'maria', transactionId: 'tx-1' }]);
    expect(types(r)).toEqual(['Speak', 'Hangup']);
    expect(spoken(r)).toContain('Thank you, goodbye.');
  });
});

describe('a number that names several people, or nobody', () => {
  it('offers each person by a digit, and the digit pressed opens that person\'s meeting', async () => {
    const h = deps({ peopleWithNumber: async () => [{ personId: 'mario', name: 'Mario' }, { personId: 'maria', name: 'Maria' }] });
    const r = await takeCall(event('NEW_INBOUND_CALL'), h.d);
    expect(types(r)).toEqual(['SpeakAndGetDigits']);
    expect(r.Actions[0].Parameters.InputDigitsRegex).toBe('^[1-2]$');
    expect(JSON.stringify(r.Actions[0].Parameters.SpeechParameters)).toContain('For Mario, press 1.');
    const chosen = await takeCall(event('ACTION_SUCCESSFUL', r.TransactionAttributes, { ActionData: { Type: 'SpeakAndGetDigits', ReceivedDigits: '2' } }), h.d);
    expect(h.started).toEqual([[OWN, 'maria']]);
    expect(types(chosen)).toEqual(['Speak', 'JoinChimeMeeting']);
  });

  it('an unknown number, a withheld one and a digit that names nobody each ring the answerer in a phone-call conversation', async () => {
    const unknown = deps();
    const r = await takeCall(event('NEW_INBOUND_CALL', undefined, {}, '+12065559999'), unknown.d);
    expect(unknown.opened).toEqual(['phone-call']);
    // The meeting is started by the answerer, and the caller joins as the call itself, never as a person.
    expect(unknown.started).toEqual([[CALL, 'ryan']]);
    expect(types(r)).toEqual(['Speak', 'JoinChimeMeeting']);
    expect(r.TransactionAttributes).toMatchObject({ stage: 'ringing', channelArn: CALL });
    expect(r.TransactionAttributes?.personId).toBeUndefined();
    const withheld = deps();
    expect(types(await takeCall(event('NEW_INBOUND_CALL', undefined, {}, null), withheld.d))).toEqual(['Speak', 'JoinChimeMeeting']);
    expect(withheld.opened).toEqual(['phone-call']);
    const several = deps({ peopleWithNumber: async () => [{ personId: 'mario', name: 'Mario' }, { personId: 'maria', name: 'Maria' }] });
    const asked = await takeCall(event('NEW_INBOUND_CALL'), several.d);
    await takeCall(event('ACTION_SUCCESSFUL', asked.TransactionAttributes, { ActionData: { ReceivedDigits: '' } }), several.d);
    expect(several.opened).toEqual(['phone-call']);
  });

  it('an unknown caller nobody answers leaves a voicemail kept under the phone-call conversation', async () => {
    const h = deps();
    let r = await takeCall(event('NEW_INBOUND_CALL', undefined, {}, '+12065559999'), h.d);
    h.advance(31);
    r = await takeCall(event('ACTION_SUCCESSFUL', r.TransactionAttributes), h.d);
    expect(r.Actions[1].Parameters.RecordingDestination).toMatchObject({ Prefix: 'voicemail/customer/call-1/tx-1.wav' });
  });

  it('where the deployment declares no phone-call type, or it cannot be opened, an unknown caller is offered voicemail', async () => {
    const none = deps({ openCallConversation: undefined });
    const r = await takeCall(event('NEW_INBOUND_CALL', undefined, {}, '+12065559999'), none.d);
    expect(types(r)).toEqual(['Speak', 'RecordAudio']);
    expect(r.Actions[1].Parameters.RecordingDestination).toMatchObject({ Prefix: 'voicemail/customer/unknown/tx-1.wav' });
    const failing = deps({ openCallConversation: async () => undefined });
    expect(types(await takeCall(event('NEW_INBOUND_CALL', undefined, {}, '+12065559999'), failing.d))).toEqual(['Speak', 'RecordAudio']);
    expect(failing.started).toEqual([]);
  });
});

describe('a person is taken as the caller only while they still reach their own conversation', () => {
  it('reads the person now, against their own conversation, before the call is theirs', async () => {
    const asked: Array<[string, string]> = [];
    const h = deps({ reaches: async (p, c) => { asked.push([p, c]); return 'reaches'; } });
    await takeCall(event('NEW_INBOUND_CALL'), h.d);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every(([p, c]) => p === 'maria' && c === OWN)).toBe(true);
    expect(h.started).toEqual([[OWN, 'maria']]);
  });

  it.each(['not-a-member', 'not-cleared', 'unread'] as const)('DENY: a person who is %s is never joined as themselves; the call rings as an unknown caller', async (answer) => {
    const attended: string[] = [];
    const h = deps({ reaches: async () => answer, attend: async (_m, x) => { attended.push(x); return { attendeeId: 'a-caller', joinToken: 'jt-1' }; } });
    const r = await takeCall(event('NEW_INBOUND_CALL'), h.d);
    expect(h.opened).toEqual(['phone-call']);
    expect(h.started).toEqual([[CALL, 'ryan']]);
    expect(attended).toEqual(['pstn-tx-1']);
    expect(r.TransactionAttributes?.personId).toBeUndefined();
    expect(spoken(r)).not.toContain('maria');
  });

  it('DENY: a check that throws is a failed read, and refuses the same way', async () => {
    const h = deps({ reaches: async () => { throw new Error('directory down'); } });
    await takeCall(event('NEW_INBOUND_CALL'), h.d);
    expect(h.started).toEqual([[CALL, 'ryan']]);
  });

  it('DENY: a person who no longer reaches is never named among a number\'s choices', async () => {
    const h = deps({
      peopleWithNumber: async () => [{ personId: 'mario', name: 'Mario' }, { personId: 'maria', name: 'Maria' }, { personId: 'marta', name: 'Marta' }],
      ownConversationOf: (p) => (p === 'marta' ? undefined : OWN),
      reaches: async (p) => (p === 'mario' ? 'not-cleared' : 'reaches'),
    });
    const r = await takeCall(event('NEW_INBOUND_CALL'), h.d);
    // Mario is no longer cleared and Marta has no own conversation: Maria alone is left, and the call is hers with no choice spoken.
    expect(types(r)).toEqual(['Speak', 'JoinChimeMeeting']);
    expect(JSON.stringify(r)).not.toContain('Mario');
    expect(h.started).toEqual([[OWN, 'maria']]);
  });

  it('DENY: a person chosen by a digit who stopped reaching meanwhile is not joined as themselves', async () => {
    let cleared = true;
    const h = deps({
      peopleWithNumber: async () => [{ personId: 'mario', name: 'Mario' }, { personId: 'maria', name: 'Maria' }],
      reaches: async () => (cleared ? 'reaches' : 'not-a-member'),
    });
    const r = await takeCall(event('NEW_INBOUND_CALL'), h.d);
    expect(types(r)).toEqual(['SpeakAndGetDigits']);
    cleared = false;
    const chosen = await takeCall(event('ACTION_SUCCESSFUL', r.TransactionAttributes, { ActionData: { Type: 'SpeakAndGetDigits', ReceivedDigits: '2' } }), h.d);
    expect(h.started).toEqual([[CALL, 'ryan']]);
    expect(chosen.TransactionAttributes?.personId).toBeUndefined();
  });
});

describe('the call limits', () => {
  it('a call a limit refuses hears the unavailable line and ends, opening nothing and holding no place', async () => {
    for (const refusal of ['number', 'concurrent', 'minutes', 'breaker-open', 'unreadable']) {
      const h = deps({ admit: async () => refusal });
      const r = await takeCall(event('NEW_INBOUND_CALL'), h.d);
      expect(types(r)).toEqual(['Speak', 'Hangup']);
      expect(spoken(r)).toContain('We cannot take your call.');
      expect(h.started).toEqual([]);
      expect(h.opened).toEqual([]);
      await takeCall(event('HANGUP', r.TransactionAttributes), h.d);
      expect(h.released).toEqual([]);
    }
  });

  it('the limits are asked with the caller\'s number, or with none for a withheld one', async () => {
    const asked: Array<string | undefined> = [];
    const h = deps({ admit: async (n) => { asked.push(n); return undefined; } });
    await takeCall(event('NEW_INBOUND_CALL'), h.d);
    await takeCall(event('NEW_INBOUND_CALL', undefined, {}, null), h.d);
    expect(asked).toEqual([CALLER, undefined]);
  });

  it('an admitted call gives its place back and counts every started minute when it ends, wherever it ended', async () => {
    const h = deps();
    let r = await takeCall(event('NEW_INBOUND_CALL'), h.d);
    h.advance(61);
    r = await takeCall(event('ACTION_SUCCESSFUL', r.TransactionAttributes), h.d);
    await takeCall(event('HANGUP', r.TransactionAttributes), h.d);
    expect(h.released).toEqual([2]);
  });

  it('a caller who hangs up first ends the call quietly: nothing is said to a disconnected call', async () => {
    const h = deps();
    const r = await takeCall(event('ACTION_FAILED', { stage: 'voicemail' }, { ActionData: { Type: 'Speak', ErrorType: 'CallAlreadyDisconnected' } }), h.d);
    expect(types(r)).toEqual([]);
  });
});

describe('no caller is left in silence', () => {
  it('a meeting that will not start still takes a message under the conversation', async () => {
    const h = deps({ startMeeting: async () => ({ refused: 'MEETINGS_OFF' }) });
    const r = await takeCall(event('NEW_INBOUND_CALL'), h.d);
    expect(types(r)).toEqual(['Speak', 'RecordAudio']);
    expect(r.Actions[1].Parameters.RecordingDestination).toMatchObject({ Prefix: 'voicemail/customer/own-maria/tx-1.wav' });
  });

  it('a step that throws says the deployment\'s unavailable line and ends the call', async () => {
    const h = deps({ attend: async () => { throw Object.assign(new Error('x'), { name: 'ThrottlingException' }); } });
    const r = await takeCall(event('NEW_INBOUND_CALL'), h.d);
    expect(types(r)).toEqual(['Speak', 'Hangup']);
    expect(spoken(r)).toContain('We cannot take your call.');
  });

  it('a failed action while ringing goes to voicemail; any other failed action ends kindly', async () => {
    const h = deps();
    const ringing = await takeCall(event('NEW_INBOUND_CALL'), h.d);
    expect(types(await takeCall(event('ACTION_FAILED', ringing.TransactionAttributes, { ActionData: { Type: 'JoinChimeMeeting', ErrorType: 'X' } }), h.d))).toEqual(['Speak', 'RecordAudio']);
    expect(types(await takeCall(event('ACTION_FAILED', { stage: 'voicemail' }, { ActionData: { Type: 'RecordAudio' } }), h.d))).toEqual(['Speak', 'Hangup']);
  });

  it('a line carrying markup is spoken as plain words, never as SSML', async () => {
    const h = deps({ lines: { ...LINES, greeting: 'Hi <break time="9s"/> there' } });
    const r = await takeCall(event('NEW_INBOUND_CALL'), h.d);
    expect(spoken(r)).not.toContain('<break time="9s"/>');
  });
});

describe('a number is never written to a log', () => {
  it('across every branch', async () => {
    const all: string[] = [];
    for (const d of [deps(), deps({ peopleWithNumber: async () => [] }), deps({ attend: async () => { throw new Error(CALLER); } })]) {
      let r = await takeCall(event('NEW_INBOUND_CALL'), d.d);
      d.advance(31);
      r = await takeCall(event('ACTION_SUCCESSFUL', r.TransactionAttributes), d.d);
      await takeCall(event('ACTION_SUCCESSFUL', r.TransactionAttributes, { ActionData: { Type: 'RecordAudio' } }), d.d);
      await takeCall(event('HANGUP', r.TransactionAttributes), d.d);
      all.push(...d.logs);
    }
    expect(all.length).toBeGreaterThan(5);
    expect(all.join('\n')).not.toMatch(/\+?1?2065550123/);
  });
});
