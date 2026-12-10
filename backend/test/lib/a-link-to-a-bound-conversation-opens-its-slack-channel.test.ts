/**
 * A LINK TO A BOUND CONVERSATION OPENS ITS SLACK CHANNEL (integrated edition PLAN, "Where a participant still leaves Slack", items 5
 * and 7).
 *
 *  - In Slack, an assistant's message that links another conversation (the team's `incident-declared`, `child-conversation-opened`)
 *    links that conversation's bound Slack channel: the platform's own link (`?conversation=<id>`) is resolved by the mirror to the
 *    channel that conversation's own row and its channel's watch bind it to, at the same connector and workspace, or binds now as its
 *    declared type says, and Slack says it as its own channel mention built from that binding (`<#C...>`), never from any text. The
 *    record keeps the chat app's link; the template stays a template.
 *  - A notice email (added to a conversation, a task's assignment) opens the conversation's bound Slack channel for a person who
 *    linked their Slack account, with the template's words (`openOnSurface`, `viewItOnSurface`); anyone else gets the chat app.
 *  - DENY: a person's message, a conversation not bound, a link whose target is not exactly the platform's link, a URL that is not
 *    Slack's channel link of a channel bound at this classification, and a direct channel each keep the chat app's link or are refused.
 */
import { CLIENT_SURFACES } from '../../lambda/src/lib/client-surface/registry';
import { mirrorMessage, surfaceCallMisfit, type MirrorDeps, type MirroredMessage, type SurfaceBinding, type SurfaceCall, type SurfaceSelf } from '../../lambda/src/lib/client-surface/surface';
import { slackChannelLink, slackSurface } from '../../lambda/src/lib/client-surface/slack';
import { _resetSurfaceSenderCache, handleSurfaceCall, type SurfaceSenderConfig } from '../../lambda/src/surface-sender';
import { emailPeople } from '../../lambda/src/lib/channel-notify';
import { defaultEmailVoice } from '../../lambda/src/lib/email-copy';
import { renderMessageTemplate } from '../../lambda/src/lib/message-template';
import { shippedMessageTemplate } from '../../lambda/src/lib/shipped-message-templates';
import { composeEmail, type EmailContent, type EmailRecipient } from '../../lambda/src/lib/notification';
import { memoryRefs } from './surface-refs-fixture';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const TEAM_ROOM = `${APP}/channel/team-checkout`;
const INCIDENT = `${APP}/channel/inc-2`;
const OPS_BOT = `${APP}/bot/bot-ops`;
const JORDAN = `${APP}/user/person-jordan`;
const SAM = `${APP}/user/person-sam`;
const B: SurfaceBinding & SurfaceSelf = { connectorId: 'slack-premium', vendor: 'slack', teamId: 'T0STRATUM', channelId: 'C0TEAM', selfUserIds: ['U0APP'] };
const INC_B: SurfaceBinding & SurfaceSelf = { ...B, channelId: 'G0INC2' };
const DECLARED = '**Incident conversation opened for Checkout:** [open it](?conversation=inc-2)';

function world(o: { incident?: Array<SurfaceBinding & SurfaceSelf>; binds?: Array<SurfaceBinding & SurfaceSelf>; parent?: string } = {}) {
  const calls: SurfaceCall[] = [];
  const bound: string[] = [];
  const deps: MirrorDeps = {
    bindingsOf: async (arn) => (arn === TEAM_ROOM ? [B] : arn === INCIDENT ? o.incident ?? [INC_B] : []),
    conversationMembers: async () => [JORDAN], personOf: async () => JORDAN, accountOf: async () => 'U0JORDAN',
    admits: async () => 'admitted' as const,
    call: async (_b, call) => {
      calls.push(call);
      if (call.op === 'members') return { ok: true, members: ['U0APP', 'U0JORDAN'] };
      if (call.op === 'create-channel') return { ok: true, channel: 'G0NEW', self: 'U0APP' };
      return { ok: true, messageRef: '1800000000.000100' };
    },
    refs: memoryRefs(),
    textOf: async () => null, cameFromSurface: async () => false,
    declaredBindings: async (arn) => { bound.push(arn); return o.binds ? [{ connectorId: 'slack-premium', vendor: 'slack', teamId: 'T0STRATUM', create: { prefix: 'inc' } }] : []; },
    claimBinding: async () => true,
    writeBinding: async () => true,
    parentOf: async () => o.parent ?? TEAM_ROOM,
  };
  return { calls, bound, deps };
}
const msg = (over: Partial<MirroredMessage> = {}): MirroredMessage => ({ event: 'CREATE_CHANNEL_MESSAGE', channelArn: TEAM_ROOM, messageId: 'm-1', senderArn: OPS_BOT, text: DECLARED, targets: [], ...over });

describe('in Slack, a link to a bound conversation opens its channel', () => {
  it('the incident-declared message links the incident\'s bound channel, by the binding, and the record keeps the chat app\'s link', async () => {
    const w = world();
    await mirrorMessage(msg(), CLIENT_SURFACES, w.deps);
    const post = w.calls.find((c) => c.op === 'post') as Extract<SurfaceCall, { op: 'post' }>;
    expect(post.text).toBe(DECLARED);
    expect(post.links).toEqual([{ ref: '?conversation=inc-2', teamId: 'T0STRATUM', channelId: 'G0INC2' }]);
    const blocks = JSON.parse(slackSurface.request(post)!.form.blocks);
    expect(blocks[0].text.text).toContain('<#G0INC2>');
    expect(blocks[0].text.text).not.toContain('?conversation=');
  });

  it('DENY: a link to a conversation this one did not open never makes a channel for it', async () => {
    const w = world({ incident: [], binds: [INC_B], parent: `${APP}/channel/elsewhere` });
    await mirrorMessage(msg(), CLIENT_SURFACES, w.deps);
    expect(w.bound).not.toContain(INCIDENT);
    expect(w.calls.some((c) => c.op === 'create-channel')).toBe(false);
    expect((w.calls.find((c) => c.op === 'post') as Extract<SurfaceCall, { op: 'post' }>).links).toBeUndefined();
  });

  it('a conversation this one opened, of a type bound by creation, is bound now, so its first link already opens its channel', async () => {
    const w = world({ incident: [], binds: [INC_B] });
    await mirrorMessage(msg(), CLIENT_SURFACES, w.deps);
    expect(w.bound).toContain(INCIDENT);
    expect((w.calls.find((c) => c.op === 'post') as Extract<SurfaceCall, { op: 'post' }>).links).toEqual([{ ref: '?conversation=inc-2', teamId: 'T0STRATUM', channelId: 'G0NEW' }]);
  });

  it('a response in parts keeps its links when a later part renders: the update says the channel link, never the raw link', async () => {
    const w = world();
    const parts = { responseGroup: 'g-1', parentMessageId: 'm-1' };
    w.deps.textOf = async (_arn, id) => (id === 'm-1' ? DECLARED : null);
    await mirrorMessage(msg(), CLIENT_SURFACES, w.deps);
    await mirrorMessage(msg({ messageId: 'm-2', text: 'and the rest of it.', ...parts, part: 2 }), CLIENT_SURFACES, w.deps);
    const update = w.calls.find((c) => c.op === 'update') as Extract<SurfaceCall, { op: 'update' }>;
    expect(update.text).toBe(`${DECLARED}\nand the rest of it.`);
    expect(update.links).toEqual([{ ref: '?conversation=inc-2', teamId: 'T0STRATUM', channelId: 'G0INC2' }]);
    expect(JSON.parse(slackSurface.request(update)!.form.blocks)[0].text.text).toContain('<#G0INC2>');
  });

  it('the shipped templates stay templates: the chat app\'s link is the one value they carry', () => {
    for (const name of ['incident-declared', 'child-conversation-opened']) {
      const t = shippedMessageTemplate(name)!;
      expect(Object.keys(t.fields ?? {})).toContain('conversation_link');
      const r = renderMessageTemplate(t, { conversation_link: '?conversation=inc-2', label: 'Checkout' }, { sections: ['chat'] });
      expect(r.ok && r.sections.chat).toContain('](?conversation=inc-2)');
    }
  });

  it.each<[string, Partial<MirroredMessage>, Parameters<typeof world>[0]]>([
    ['a person\'s message', { senderArn: JORDAN }, {}],
    ['a conversation not bound, of no bound type', {}, { incident: [] }],
    ['a link of another connector\'s binding', {}, { incident: [{ ...INC_B, connectorId: 'slack-other' }] }],
    ['a direct channel', {}, { incident: [{ ...INC_B, channelId: 'D0JORDAN' }] }],
  ])('DENY: %s keeps the chat app\'s link', async (_why, over, o) => {
    const w = world(o);
    await mirrorMessage(msg(over), CLIENT_SURFACES, w.deps);
    expect((w.calls.find((c) => c.op === 'post') as Extract<SurfaceCall, { op: 'post' }>).links).toBeUndefined();
  });

  it('DENY: only a link whose target is exactly the platform\'s link is rewritten, and its label cannot break out', () => {
    const req = slackSurface.request({ op: 'post', channel: 'C0TEAM', text: '[a|b>c](?conversation=inc-2) and [x](?conversation=inc-22) and [y](https://evil.example)', links: [{ ref: '?conversation=inc-2', teamId: 'T0STRATUM', channelId: 'G0INC2' }] })!;
    const text = JSON.parse(req.form.blocks)[0].text.text;
    expect(text).toContain('<#G0INC2>');
    expect(text).not.toContain('a|b');
    expect(text).toContain('[x](?conversation=inc-22)');
    expect(text).toContain('[y](https://evil.example)');
  });

  it.each([
    ['a channel of another shape', [{ ref: '?conversation=inc-2', teamId: 'T0STRATUM', channelId: 'evil.example' }]],
    ['a workspace of another shape', [{ ref: '?conversation=inc-2', teamId: 'slack.com/x', channelId: 'G0INC2' }]],
    ['a direct channel', [{ ref: '?conversation=inc-2', teamId: 'T0STRATUM', channelId: 'D0JORDAN' }]],
    ['a target that is not the platform\'s link', [{ ref: 'https://chat.example.com', teamId: 'T0STRATUM', channelId: 'G0INC2' }]],
    ['more than three', Array.from({ length: 4 }, (_x, i) => ({ ref: `?conversation=c${i}`, teamId: 'T0STRATUM', channelId: 'G0INC2' }))],
  ])('DENY: %s is refused before any vendor is asked', (_why, links) => {
    expect(surfaceCallMisfit(slackSurface, { op: 'post', channel: 'C0TEAM', text: 'x', links })).toBeDefined();
  });

  describe('the sender says a link only to a channel bound at its classification, in its workspace', () => {
    const C: SurfaceSenderConfig = { connectorId: 'slack-premium', vendor: 'slack', classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS'], botTokenSecret: 's', channelContextParameter: '/cc', identitiesTable: 'Identities', killSwitchParameter: '/ks' };
    const watches: Record<string, unknown> = { 'watch#slack#premium#slack-premium#T0STRATUM#C0TEAM': { classification: 'premium' }, 'watch#slack#premium#slack-premium#T0STRATUM#G0INC2': { classification: 'premium' }, 'watch#slack#premium#slack-premium#T0STRATUM#G0STD': { classification: 'standard' } };
    const sender = (o: { linkedWatchFails?: boolean } = {}) => {
      const posted: string[] = [];
      const deps = {
        paused: async () => false, token: async () => 'xoxb', linked: async () => true,
        watch: async (k: string) => { if (o.linkedWatchFails && !k.endsWith('#C0TEAM')) throw new Error('ProvisionedThroughputExceededException'); return (watches[k] as never) ?? null; },
        fetch: async (url: string, init: { body: string }) => {
          if (url.endsWith('/chat.postMessage')) posted.push(JSON.parse(new URLSearchParams(init.body).get('blocks')!)[0].text.text);
          return { status: 200, json: async () => (url.endsWith('/conversations.info') ? { ok: true, channel: { is_private: true } } : { ok: true, ts: '1800000000.000100' }) };
        },
      };
      return { deps, posted };
    };
    const post = (channel: string, team = 'T0STRATUM') => ({ teamId: 'T0STRATUM', call: { op: 'post', channel: 'C0TEAM', text: '[open it](?conversation=inc-2)', app: 'A0OPS', links: [{ ref: '?conversation=inc-2', teamId: team, channelId: channel }] } });

    it('says a link to a channel bound at its classification as that channel', async () => {
      _resetSurfaceSenderCache();
      const s = sender();
      expect((await handleSurfaceCall(post('G0INC2'), 'mirror', C, s.deps)).ok).toBe(true);
      expect(s.posted[0]).toContain('<#G0INC2>');
    });

    it.each([['an unbound channel', 'G0UNBOUND'], ['a channel bound at another classification', 'G0STD']])('DENY: %s is left the chat app\'s link, and the message is said', async (_why, channel) => {
      _resetSurfaceSenderCache();
      const s = sender();
      expect((await handleSurfaceCall(post(channel), 'mirror', C, s.deps)).ok).toBe(true);
      expect(s.posted[0]).toContain('[open it](?conversation=inc-2)');
      expect(s.posted[0]).not.toContain('app_redirect');
    });

    it('a linked channel\'s watch that cannot be read now leaves that link the chat app\'s, and the message is said', async () => {
      _resetSurfaceSenderCache();
      const s = sender({ linkedWatchFails: true });
      expect((await handleSurfaceCall(post('G0INC2'), 'mirror', C, s.deps)).ok).toBe(true);
      expect(s.posted[0]).toContain('[open it](?conversation=inc-2)');
    });

    it('DENY: a link to a channel of another workspace refuses the message', async () => {
      _resetSurfaceSenderCache();
      const s = sender();
      expect(await handleSurfaceCall(post('G0INC2', 'T0OTHER'), 'mirror', C, s.deps)).toEqual({ ok: false, error: 'foreign-link' });
      expect(s.posted).toEqual([]);
    });
  });
});

describe('a notice email opens the bound channel for a person who works in Slack', () => {
  const sends: Array<{ to: string[]; bodyText: string; bodyHtml?: string }> = [];
  const directory = { contactFor: async (arn: string) => ({ address: `${arn.split('/').pop()}@example.com`, name: '' }) };
  const consent = { preferences: async () => ({ muted: {} }), unsubscribeUrl: async () => 'https://chat.example.com/unsubscribe', replyAddress: async () => null };
  // EACH RECIPIENT'S MAIL AS IT IS COMPOSED (`composeEmail`): where it opens is the recipient's own, else the mail's.
  const send = async (to: EmailRecipient[], content: EmailContent) => {
    for (const r of to) {
      const mail = composeEmail(r, content);
      sends.push({ to: [r.email], bodyText: mail.text, bodyHtml: mail.html });
    }
    return { sent: to.map((t) => t.email), failed: [] };
  };

  it('one send carries every recipient, each mail opening its own place', async () => {
    const calls: number[] = [];
    await emailPeople({
      personArns: [JORDAN, SAM], kind: 'conversation-shared', subject: 's', bodyText: 'b', conversationId: 'inc-2', appUrl: 'https://chat.example.com/', voice: defaultEmailVoice(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      deps: { directory: directory as any, consent: consent as any, send: (async (to: EmailRecipient[], c: EmailContent) => { calls.push(to.length); return send(to, c); }) as any, surfaceLink: async (arn) => (arn === JORDAN ? { url: slackChannelLink('T0STRATUM', 'G0INC2'), surface: 'Slack' } : null) },
    });
    expect(calls).toEqual([2]);
  });

  it('a linked person is sent the Slack channel in the template\'s words; anyone else the chat app', async () => {
    sends.length = 0;
    const res = await emailPeople({
      personArns: [JORDAN, SAM], kind: 'conversation-shared', subject: 's', bodyText: 'You were added to the incident.', conversationId: 'inc-2', appUrl: 'https://chat.example.com/',
      voice: defaultEmailVoice(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      deps: { directory: directory as any, consent: consent as any, send: send as any, surfaceLink: async (arn) => (arn === JORDAN ? { url: slackChannelLink('T0STRATUM', 'G0INC2'), surface: 'Slack' } : null) },
    });
    expect(res.emailed.sort()).toEqual(['person-jordan@example.com', 'person-sam@example.com']);
    const toJordan = sends.find((s) => s.to.includes('person-jordan@example.com'))!;
    const toSam = sends.find((s) => s.to.includes('person-sam@example.com'))!;
    expect(toJordan.bodyText).toContain('Open it in Slack: https://slack.com/app_redirect?channel=G0INC2&team=T0STRATUM');
    expect(toJordan.bodyHtml).toContain('Open in Slack');
    expect(toJordan.bodyText).not.toContain('chat.example.com/?conversation');
    expect(toSam.bodyText).toContain('https://chat.example.com/?conversation=inc-2');
    expect(toSam.bodyText).not.toContain('slack.com');
  });

  it('DENY: a surface link that is not https, or that cannot be read, leaves the chat app\'s link', async () => {
    for (const surfaceLink of [async () => ({ url: 'javascript:alert(1)', surface: 'Slack' }), async () => { throw new Error('unreadable'); }]) {
      sends.length = 0;
      await emailPeople({
        personArns: [JORDAN], kind: 'conversation-shared', subject: 's', bodyText: 'b', conversationId: 'inc-2', appUrl: 'https://chat.example.com/', voice: defaultEmailVoice(),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        deps: { directory: directory as any, consent: consent as any, send: send as any, surfaceLink: surfaceLink as any },
      });
      expect(sends[0].bodyText).toContain('https://chat.example.com/?conversation=inc-2');
      expect(sends[0].bodyText).not.toContain('javascript');
    }
  });

  it('a meeting\'s email keeps the chat app\'s meeting window', async () => {
    sends.length = 0;
    await emailPeople({
      personArns: [JORDAN], kind: 'conversation-shared', subject: 's', bodyText: 'b', conversationId: 'inc-2', link: 'meeting', appUrl: 'https://chat.example.com/', voice: defaultEmailVoice(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      deps: { directory: directory as any, consent: consent as any, send: send as any, surfaceLink: async () => ({ url: slackChannelLink('T0STRATUM', 'G0INC2'), surface: 'Slack' }) },
    });
    expect(sends[0].bodyText).toContain('meeting=inc-2');
  });
});
