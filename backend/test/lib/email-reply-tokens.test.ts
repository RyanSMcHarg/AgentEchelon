/**
 * B10: A REPLY BY EMAIL IS POSTED ONLY THROUGH A VALID REPLY TOKEN, ONLY WITH DMARC, AND ONLY ATTRIBUTED TO THE TOKEN'S PERSON.
 *
 *  - mail without a valid reply token posts nothing (no token, a token on another domain, an unknown or
 *    an expired token);
 *  - a reply with a valid token whose From fails DMARC posts nothing, even with SPF and DKIM passing;
 *  - a From that is not the address the person's issuer holds for them now posts nothing, and a person
 *    offboarded or disabled at their pool (no address) posts nothing;
 *  - a person whose current clearance does not reach the conversation's classification posts nothing, and
 *    neither does one whose clearance or conversation classification cannot be read;
 *  - an accepted reply is posted to the token's conversation by the classification's relay, attributed to the token's person
 *    (`relayed: { speaker, via: 'email' }`), never to anyone a header names, and only while that person is a member;
 *  - DENY: the poster bears no person: no role trusts it with a `person` tag, and its grants name only the relays;
 *  - a reply token is valid 14 days, is minted per (conversation, person, notice), and is stored only as its hash;
 *  - the receipt rule and the poster's grants, at synth.
 */
jest.unmock('../../lambda/src/lib/email-consent');


import * as cdk from 'aws-cdk-lib';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import { Template } from 'aws-cdk-lib/assertions';
import { createHash } from 'crypto';
import {
  addressOf, decideReply, replyAddressFor, replyTextOf, tokenOfRecipient, REPLY_TOKEN_TTL_SECONDS, type ReceivedMail, type ReplyDeps,
} from '../../lambda/src/lib/reply-tokens';
import { newCaseFreeToken, tokenRecordOf, TOKEN_KINDS } from '../../lambda/src/lib/tokens';
import { deployedEmailConsent } from '../../lambda/src/lib/email-consent';
import { handleReceived, relayPoster, assumedRelaySession, replySessionPolicy, receivedMailOf, type EmailReplyDeps } from '../../lambda/src/email-reply';
import type { RelayMembership } from '../../lambda/src/lib/relayed-message';
import type { Directory } from '../../lambda/src/lib/membership-source';
import { NotificationStack } from '../../lib/stacks/notification-stack';
import { assistantClassifications } from '../../lib/config/profiles';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
const PERSON_ID = '0192f0e0-0000-7000-8000-000000000001';
const RILEY = `${APP}/user/${PERSON_ID}`;
const CHANNEL = `${APP}/channel/c1`;
const DOMAIN = 'replies.example.com';
const NOW = 1_800_000_000;
const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const TOKEN = newCaseFreeToken();

const mail = (over: Partial<ReceivedMail> = {}, verdicts: ReceivedMail['verdicts'] = {}): ReceivedMail => ({
  messageId: 'm-1',
  recipients: [replyAddressFor(TOKEN, DOMAIN)],
  from: 'Riley <Riley@Example.com>',
  verdicts: { spf: 'PASS', dkim: 'PASS', dmarc: 'PASS', spam: 'PASS', virus: 'PASS', ...verdicts },
  ...over,
});

function deps(over: Partial<ReplyDeps> = {}): ReplyDeps {
  return {
    replyDomain: DOMAIN,
    now: NOW,
    token: async (t) => (t === TOKEN ? { ok: true, record: { channelArn: CHANNEL, personArn: RILEY, expiresAt: NOW + 60, noticeId: 'n-1' } } : { ok: false, reason: 'unknown' }),
    contactOf: async (arn) => (arn === RILEY ? 'riley@example.com' : null),
    cleared: async () => ({ ok: true, classification: 'premium' }),
    text: async () => 'Sounds good, ship it.',
    ...over,
  };
}

describe('the reply token', () => {
  it('is 256 bits in lowercase base32, valid 14 days, and is carried in the reply address', () => {
    expect(TOKEN).toMatch(/^[a-z2-7]{52}$/);
    expect(REPLY_TOKEN_TTL_SECONDS).toBe(14 * 86_400);
    expect(TOKEN_KINDS.reply).toMatchObject({ redemption: 'bounded', built: true, writer: 'notifications' });
    expect(replyAddressFor(TOKEN, 'Replies.Example.com')).toBe(`reply+${TOKEN}@replies.example.com`);
    expect(tokenOfRecipient(`REPLY+${TOKEN.toUpperCase()}@REPLIES.EXAMPLE.COM`, DOMAIN)).toBe(TOKEN);
    expect(tokenOfRecipient(`reply+${TOKEN}@other.example.com`, DOMAIN)).toBeNull();
    expect(tokenOfRecipient('support@replies.example.com', DOMAIN)).toBeNull();
    expect(addressOf('"Riley Chen" <Riley@Example.com>')).toBe('riley@example.com');
  });

  it('is minted per (conversation, person, notice), and the store keeps only its hash', async () => {
    const rows = new Map<string, any>();
    const doc = { send: async (cmd: any) => { rows.set(cmd.input.Item.pk, cmd.input.Item); return {}; } };
    const consent = deployedEmailConsent({ TOKENS_TABLE: 'Tokens', REPLY_DOMAIN: DOMAIN } as never, { doc, ssm: { send: async () => ({}) }, now: () => NOW * 1000 });
    const address = await consent.replyAddress({ personArn: RILEY, channelArn: CHANNEL, noticeId: 'n-1', kind: 'conversation' });
    const token = tokenOfRecipient(address!, DOMAIN)!;
    const rec = rows.get(`reply#${sha(token)}`);
    expect(rec).toMatchObject({ kind: 'reply', channelArn: CHANNEL, personArn: RILEY, noticeId: 'n-1', redemption: 'bounded', expiresAt: NOW + REPLY_TOKEN_TTL_SECONDS });
    expect(JSON.stringify([...rows.values()])).not.toContain(token);
  });
});

describe('mail without a valid reply token posts nothing', () => {
  it.each([
    ['no reply address at all', mail({ recipients: ['support@replies.example.com'] }), 'no-token'],
    ['a token on another domain', mail({ recipients: [`reply+${TOKEN}@attacker.example`] }), 'no-token'],
    ['a token this deployment never minted', mail({ recipients: [replyAddressFor(newCaseFreeToken(), DOMAIN)] }), 'token-unknown'],
  ])('%s', async (_name, m, reason) => {
    expect(await decideReply(m, deps())).toEqual({ post: false, reason });
  });

  it('an expired token, before TTL has deleted it', async () => {
    expect(await decideReply(mail(), deps({ token: async () => ({ ok: false, reason: 'expired' }) }))).toEqual({ post: false, reason: 'token-expired' });
    expect(await decideReply(mail(), deps({ token: async () => ({ ok: true, record: { channelArn: CHANNEL, personArn: RILEY, expiresAt: NOW } }) })))
      .toEqual({ post: false, reason: 'token-expired' });
  });

  it('a virus or a spam verdict', async () => {
    expect(await decideReply(mail({}, { virus: 'FAIL' }), deps())).toEqual({ post: false, reason: 'virus' });
    expect(await decideReply(mail({}, { spam: 'FAIL' }), deps())).toEqual({ post: false, reason: 'spam' });
  });
});

describe('a valid token is not enough', () => {
  it.each(['FAIL', 'GRAY', 'PROCESSING_FAILED', undefined])('DMARC %s posts nothing, even with SPF and DKIM passing', async (dmarc) => {
    expect(await decideReply(mail({}, { spf: 'PASS', dkim: 'PASS', dmarc }), deps())).toEqual({ post: false, reason: 'dmarc' });
  });

  it('a From that is not the person\'s address now posts nothing', async () => {
    expect(await decideReply(mail({ from: 'riley@example.org' }), deps())).toEqual({ post: false, reason: 'from-not-the-person' });
  });

  it('a person offboarded or disabled at their pool (the directory holds no address for them) posts nothing', async () => {
    expect(await decideReply(mail(), deps({ contactOf: async () => null }))).toEqual({ post: false, reason: 'person-not-reachable' });
  });

  it('a reply with nothing left once the quote is removed posts nothing', async () => {
    expect(await decideReply(mail(), deps({ text: async () => '   ' }))).toEqual({ post: false, reason: 'empty' });
  });

  it('otherwise, it is posted to the token\'s conversation as the token\'s person', async () => {
    expect(await decideReply(mail(), deps())).toEqual({ post: true, channelArn: CHANNEL, personArn: RILEY, classification: 'premium', text: 'Sounds good, ship it.', noticeId: 'n-1' });
  });
});

describe('the handler', () => {
  type Clearance = Awaited<ReturnType<Directory['clearanceOf']>>;
  const held = (token: string): Clearance => ({ state: 'held', token, adminPlane: false, held: [token], groups: [], admin: false, issuers: ['deployment'] });
  /**
   * One received reply's world: the token names `channelArn`, whose tags read `tags`, and the person's
   * clearance now is `clearance`. Each case that changes the conversation names a conversation of its own,
   * so no tag a previous case read is remembered.
   */
  function world(opts: {
    channelArn?: string;
    clearance?: () => Promise<Clearance>;
    tags?: () => Promise<{ Tags?: Array<{ Key?: string; Value?: string }> }>;
    membership?: RelayMembership;
  } = {}) {
    const channelArn = opts.channelArn ?? CHANNEL;
    const record = tokenRecordOf('reply', TOKEN, { channelArn, personArn: RILEY, issuer: '', expiresAt: NOW + 60 });
    const s3Calls: string[] = [];
    const posted: any[] = [];
    const clearanceAsked: string[] = [];
    const d: EmailReplyDeps = {
      replyDomain: DOMAIN, tokensTable: 'Tokens', inboundBucket: 'inbound', inboundPrefix: 'replies/',
      doc: { send: async (cmd: any) => ({ Item: cmd.input.Key.pk === record.pk ? record : undefined }) },
      s3: {
        send: async (cmd: any) => {
          s3Calls.push(`${cmd.constructor.name} ${cmd.input.Key}`);
          return cmd.constructor.name === 'GetObjectCommand'
            ? { Body: { transformToString: async () => 'Content-Type: text/plain\r\n\r\nYes, Thursday works.\r\n\r\nOn Mon, Oct 19, 2026 at 9:00 AM Aurora wrote:\r\n> The earlier message\r\n' } }
            : {};
        },
      },
      directory: {
        contactFor: async () => ({ route: 'email', address: 'riley@example.com', name: 'Riley' }),
        clearanceOf: async (arn: string) => { clearanceAsked.push(arn); return (opts.clearance ?? (async () => held('premium')))(); },
      } as never,
      tags: { send: async () => (opts.tags ?? (async () => ({ Tags: [{ Key: 'classification', Value: 'premium' }] })))() },
      membership: async () => opts.membership ?? 'member',
      postRelayed: async (a) => { posted.push(a); return 'msg-1'; },
      now: () => NOW * 1000,
    };
    return { d, s3Calls, posted, clearanceAsked };
  }
  const quiet = () => [jest.spyOn(console, 'log').mockImplementation(() => undefined)];

  it('a mail without a token posts nothing, reads no body, and deletes the stored copy', async () => {
    const spies = quiet();
    const w = world();
    const res = await handleReceived(mail({ recipients: ['someone@replies.example.com'] }), w.d);
    spies.forEach((s) => s.mockRestore());
    expect(res).toEqual({ post: false, reason: 'no-token' });
    expect(w.posted).toEqual([]);
    expect(w.s3Calls).toEqual(['DeleteObjectCommand replies/m-1']);
  });

  it('an accepted reply is posted once per message, attributed to the token\'s person, with the quoted thread removed', async () => {
    const spies = quiet();
    const w = world();
    const res = await handleReceived(mail(), w.d);
    spies.forEach((s) => s.mockRestore());
    expect(res).toMatchObject({ post: true });
    expect(w.posted).toEqual([{ personArn: RILEY, channelArn: CHANNEL, classification: 'premium', text: 'Yes, Thursday works.', idempotencyKey: sha('m-1') }]);
    // The replier's clearance was read now, by person.
    expect(w.clearanceAsked).toEqual([RILEY]);
  });

  it('DENY: a person who is no longer a member, or a conversation with no relay, posts nothing, and the stored copy is deleted', async () => {
    const spies = quiet();
    for (const membership of ['not-a-member', 'relay-absent'] as const) {
      const w = world({ membership });
      const res = await handleReceived(mail(), w.d);
      expect(res).toMatchObject({ post: true });
      expect(w.posted).toEqual([]);
      expect(w.s3Calls).toContain('DeleteObjectCommand replies/m-1');
    }
    spies.forEach((s) => s.mockRestore());
  });

  /**
   * A REPLY IS POSTED ONLY FOR A PERSON WHOSE CURRENT CLEARANCE REACHES THE CONVERSATION (`lib/email-clearance.ts`).
   * A member whose clearance was lowered keeps their membership and their 14-day reply address until the
   * membership audit acts; their reply is refused here, counted by reason, and nothing is posted.
   */
  describe('the replier\'s clearance', () => {
    /** The decision, and every line logged while it was made (the EMF count among them). */
    const refusedWith = async (w: ReturnType<typeof world>) => {
      const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const res = await handleReceived(mail(), w.d);
        return { res, logged: JSON.stringify(log.mock.calls) };
      } finally {
        log.mockRestore();
        warn.mockRestore();
      }
    };

    it('a member whose clearance does not reach the conversation is refused, and nothing is posted', async () => {
      const w = world({ channelArn: `${APP}/channel/lowered`, clearance: async () => held('basic') });
      const { res, logged } = await refusedWith(w);
      expect(res).toEqual({ post: false, reason: 'not-cleared' });
      expect(w.posted).toEqual([]);
      // Recorded the way every refusal is: logged and counted by its reason.
      expect(logged).toContain('Refused_not-cleared');
      // The stored copy is still deleted.
      expect(w.s3Calls).toContain('DeleteObjectCommand replies/m-1');
    });

    it('a person whose clearance cannot be read, or only a sign-in token could establish, is refused', async () => {
      const failed = world({ channelArn: `${APP}/channel/unread-clearance`, clearance: async () => { throw Object.assign(new Error('x'), { name: 'TooManyRequestsException' }); } });
      expect((await refusedWith(failed)).res).toEqual({ post: false, reason: 'clearance-unresolved' });
      const token = world({ channelArn: `${APP}/channel/token-only`, clearance: async () => ({ state: 'undetermined', issuers: ['partner'] }) });
      expect((await refusedWith(token)).res).toEqual({ post: false, reason: 'clearance-unresolved' });
      expect([...failed.posted, ...token.posted]).toEqual([]);
    });

    it('a conversation whose classification tag cannot be read, or names none, refuses before any clearance is read', async () => {
      const cases = [
        world({ channelArn: `${APP}/channel/tag-denied`, tags: async () => { throw Object.assign(new Error('x'), { name: 'ForbiddenException' }); } }),
        world({ channelArn: `${APP}/channel/untagged`, tags: async () => ({ Tags: [] }) }),
        world({ channelArn: `${APP}/channel/unknown-tag`, tags: async () => ({ Tags: [{ Key: 'classification', Value: 'not-a-classification' }] }) }),
      ];
      for (const w of cases) {
        expect((await refusedWith(w)).res).toEqual({ post: false, reason: 'classification-unreadable' });
        expect(w.posted).toEqual([]);
        expect(w.clearanceAsked).toEqual([]);
      }
    });
  });

  it('reads SES\'s receipt event: recipients, From and every verdict', () => {
    expect(receivedMailOf({ ses: {
      mail: { messageId: 'm', commonHeaders: { from: ['a@b.example'] } },
      receipt: { recipients: ['r@x'], spfVerdict: { status: 'PASS' }, dkimVerdict: { status: 'FAIL' }, dmarcVerdict: { status: 'FAIL' }, spamVerdict: { status: 'PASS' }, virusVerdict: { status: 'PASS' } },
    } })).toEqual({ messageId: 'm', recipients: ['r@x'], from: 'a@b.example', verdicts: { spf: 'PASS', dkim: 'FAIL', dmarc: 'FAIL', spam: 'PASS', virus: 'PASS' } });
  });
});

describe('posted by the classification\'s relay, attributed to the person, never as the person (tenet D1)', () => {
  const RELAY = `${APP}/user/ae-transcriber-premium`;
  it('reads the person\'s membership and posts bearing the relay of the conversation\'s classification, with the relayed marker', async () => {
    const sent: any[] = [];
    const client = { send: async (cmd: any) => { sent.push(cmd); return { MessageId: 'msg-1' }; } };
    const sessions: any[] = [];
    const relay = relayPoster(async (a) => { sessions.push(a); return client; });
    expect(await relay.membership({ personArn: RILEY, channelArn: CHANNEL, classification: 'premium' })).toBe('member');
    const id = await relay.postRelayed({ personArn: RILEY, channelArn: CHANNEL, classification: 'premium', text: 'Yes, Thursday works.', idempotencyKey: 'k' });
    expect(id).toBe('msg-1');
    expect(sent[0].constructor.name).toBe('DescribeChannelMembershipCommand');
    expect(sent[0].input).toEqual({ ChannelArn: CHANNEL, MemberArn: RILEY, ChimeBearer: RELAY });
    expect(sent[1].constructor.name).toBe('SendChannelMessageCommand');
    expect(sent[1].input).toMatchObject({ ChannelArn: CHANNEL, ChimeBearer: RELAY, Content: encodeURIComponent('Yes, Thursday works.'), ClientRequestToken: 'email-k' });
    expect(JSON.parse(sent[1].input.Metadata)).toEqual({ relayed: { speaker: PERSON_ID, via: 'email' } });
    // Nothing bears the person.
    expect(JSON.stringify(sent.map((c) => c.input.ChimeBearer))).not.toContain(PERSON_ID);
    // Each call is made on a session of the conversation's own classification, for its one conversation.
    expect(sessions.map((s) => [s.classification, s.channelArn])).toEqual([['premium', CHANNEL], ['premium', CHANNEL]]);
  });

  it('a member the service does not hold is not a member, and a relay that is not a member is relay-absent', async () => {
    const failing = (name: string) => ({ send: async () => { const e = new Error(name); e.name = name; throw e; } });
    expect(await relayPoster(async () => failing('NotFoundException')).membership({ personArn: RILEY, channelArn: CHANNEL, classification: 'premium' })).toBe('not-a-member');
    expect(await relayPoster(async () => failing('ForbiddenException')).membership({ personArn: RILEY, channelArn: CHANNEL, classification: 'premium' })).toBe('relay-absent');
    await expect(relayPoster(async () => failing('ThrottledClientException')).membership({ personArn: RILEY, channelArn: CHANNEL, classification: 'premium' })).rejects.toThrow();
  });

  it('refuses a person and a conversation of different app instances, and a reply that names no classification', async () => {
    const client = { send: jest.fn() };
    await expect(relayPoster(async () => client).postRelayed({ personArn: RILEY, channelArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/other/channel/c', classification: 'premium', text: 'x', idempotencyKey: 'k' }))
      .rejects.toThrow(/one app instance/);
    await expect(relayPoster(async () => client).postRelayed({ personArn: RILEY, channelArn: CHANNEL, classification: '', text: 'x', idempotencyKey: 'k' }))
      .rejects.toThrow(/no classification/);
    expect(await relayPoster(async () => client).membership({ personArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/other/user/x', channelArn: CHANNEL, classification: 'premium' })).toBe('not-a-member');
    expect(client.send).not.toHaveBeenCalled();
  });
});

describe('the session a reply is posted on is its conversation\'s classification\'s poster, for that one conversation (tenets D3, D12)', () => {
  const ROLES = { premium: 'arn:aws:iam::111122223333:role/poster-premium', basic: 'arn:aws:iam::111122223333:role/poster-basic' };
  const env = { RELAY_POSTER_ROLES: JSON.stringify(ROLES) } as NodeJS.ProcessEnv;
  const creds = { Credentials: { AccessKeyId: 'AKIA', SecretAccessKey: 's', SessionToken: 't' } };

  it('assumes the role of the conversation\'s classification alone, with a session policy naming the one conversation and its relay', async () => {
    const asked: any[] = [];
    const session = assumedRelaySession(env, { send: async (cmd: any) => { asked.push(cmd.input); return creds; } });
    await session({ classification: 'premium', channelArn: CHANNEL, personArn: RILEY });
    expect(asked).toHaveLength(1);
    expect(asked[0].RoleArn).toBe(ROLES.premium);
    expect(asked[0].RoleSessionName).toBe(`email-reply-${PERSON_ID}`);
    expect(JSON.parse(asked[0].Policy)).toEqual(JSON.parse(replySessionPolicy(APP, { classification: 'premium', channelArn: CHANNEL })));
    expect(JSON.parse(asked[0].Policy).Statement[0].Resource).toEqual([CHANNEL, `${APP}/user/ae-transcriber-premium`]);
  });

  it('DENIED: a classification with no poster role posts nothing, and no session is asked for', async () => {
    const asked: any[] = [];
    const session = assumedRelaySession(env, { send: async (cmd: any) => { asked.push(cmd); return creds; } });
    await expect(session({ classification: 'restricted', channelArn: CHANNEL, personArn: RILEY })).rejects.toThrow(/no reply poster/);
    expect(asked).toEqual([]);
  });

  it('DENIED: a session that is not granted posts nothing', async () => {
    const session = assumedRelaySession(env, { send: async () => { throw Object.assign(new Error('denied'), { name: 'AccessDenied' }); } });
    await expect(relayPoster(session).postRelayed({ personArn: RILEY, channelArn: CHANNEL, classification: 'premium', text: 'x', idempotencyKey: 'k' })).rejects.toThrow();
  });
});

describe('the reply text', () => {
  it('is the first text part, decoded, without the quoted thread', () => {
    const qp = [
      'Content-Type: multipart/alternative; boundary="b1"', '', '--b1', 'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: quoted-printable', '', 'Caf=C3=A9 at noon? A long line that is wrapped =', 'here.', '',
      '> quoted', '--b1', 'Content-Type: text/html', '', '<p>ignored</p>', '--b1--',
    ].join('\r\n');
    expect(replyTextOf(qp)).toBe('Café at noon? A long line that is wrapped here.');
    const html = ['Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', Buffer.from('<div>Hi<br>there &amp; you</div>').toString('base64')].join('\r\n');
    expect(replyTextOf(html)).toBe('Hi\nthere & you');
  });
});

describe('the receipt rule and the poster, at synth', () => {
  const app = new cdk.App({ context: { replyDomain: 'Replies.Example.com', replyRuleSet: 'active-set' } });
  const env = { account: '111122223333', region: 'us-east-1' };
  const host = new cdk.Stack(app, 'Host', { env });
  const t = Template.fromStack(new NotificationStack(app, 'N', {
    env, appInstanceArn: APP, userPoolId: 'us-east-1_PRIMARY', classifications: assistantClassifications(),
    senderEmail: 'assistant@example.com', appUrl: 'https://app.example.com', notifyBridge: true,
    messageStream: kinesis.Stream.fromStreamArn(host, 'S', 'arn:aws:kinesis:us-east-1:111122223333:stream/s'),
    tokens: dynamodb.Table.fromTableArn(host, 'T', 'arn:aws:dynamodb:us-east-1:111122223333:table/tokens'),
    replyPoster: { roleArn: 'arn:aws:iam::111122223333:role/poster' },
  }));

  it('is a rule on the reply subdomain in the named active rule set: store, then invoke', () => {
    const rules = Object.values(t.findResources('AWS::SES::ReceiptRule')) as any[];
    expect(rules).toHaveLength(1);
    expect(rules[0].Properties.RuleSetName).toBe('active-set');
    expect(rules[0].Properties.Rule.Recipients).toEqual(['replies.example.com']);
    expect(rules[0].Properties.Rule.ScanEnabled).toBe(true);
    expect(rules[0].Properties.Rule.Actions.map((a: any) => Object.keys(a)[0])).toEqual(['S3Action', 'LambdaAction']);
  });

  it('every sender\'s mail carries a reply address on that domain', () => {
    const fns = Object.values(t.findResources('AWS::Lambda::Function')) as any[];
    const senders = fns.filter((f) => f.Properties.Environment?.Variables?.TOKENS_TABLE && f.Properties.Environment?.Variables?.PERSON_API_URL_PARAM);
    expect(senders.length).toBeGreaterThanOrEqual(2);
    for (const f of senders) expect(f.Properties.Environment.Variables.REPLY_DOMAIN).toBe('replies.example.com');
  });

  const posterStatements = () => (Object.values(t.findResources('AWS::IAM::Policy')) as any[])
    .filter((p) => JSON.stringify(p.Properties.Roles).includes('poster'))
    .flatMap((p) => p.Properties.PolicyDocument.Statement);

  it('the poster reads `reply#*` tokens and nothing else in the store, and sends no mail', () => {
    const statements = posterStatements();
    const tokenReads = statements.filter((s) => JSON.stringify(s.Resource).includes('tokens'));
    expect(tokenReads).toEqual([expect.objectContaining({ Action: 'dynamodb:GetItem', Condition: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['reply#*'] } } })]);
    expect(JSON.stringify(statements)).not.toMatch(/ses:Send/);
  });

  it('DENY: the poster\'s own role sends nothing and reads no membership; it assumes its classifications\' reply posters alone', () => {
    const statements = posterStatements();
    expect(statements.filter((s) => [s.Action].flat().some((x: string) => x.startsWith('chime:Send') || x === 'chime:DescribeChannelMembership'))).toEqual([]);
    const assume = statements.filter((s) => [s.Action].flat().includes('sts:AssumeRole'));
    expect(assume).toHaveLength(1);
    expect([assume[0].Resource].flat()).toHaveLength(assistantClassifications().length);
    expect(JSON.stringify(statements)).not.toMatch(/sts:TagSession|PrincipalTag\/person/);
    const fns = Object.values(t.findResources('AWS::Lambda::Function')) as any[];
    expect(JSON.stringify(fns)).not.toContain('RESTRICTED_ROLE_ARN');
    expect(JSON.stringify(fns)).toContain('RELAY_POSTER_ROLES');
  });

  // THE IAM EVALUATION OF ONE POST, as the Amazon Chime SDK asks it: the send is authorized on the channel (with its tags) and on
  // the bearer, and each must be allowed by the role's policy and by its boundary.
  type St = { Effect?: string; Action: string | string[]; Resource: unknown; Condition?: Record<string, Record<string, unknown>> };
  const glob = (pattern: string, value: string) => new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(value);
  const matches = (st: St, action: string, resource: string, tags: Record<string, string>) =>
    [st.Action].flat().includes(action)
    && [st.Resource].flat().some((r) => typeof r === 'string' && glob(r, resource))
    && Object.entries(st.Condition?.StringEquals ?? {}).every(([k, v]) => k.startsWith('aws:ResourceTag/') ? [v].flat().includes(tags[k.slice('aws:ResourceTag/'.length)]) : true);
  const allows = (sts: St[], action: string, resource: string, tags: Record<string, string> = {}) =>
    sts.some((st) => (st.Effect ?? 'Allow') === 'Allow' && matches(st, action, resource, tags))
    && !sts.some((st) => st.Effect === 'Deny' && matches(st, action, resource, tags));
  const roles = () => Object.entries(t.findResources('AWS::IAM::Role') as Record<string, any>).filter(([id]) => id.startsWith('EmailReplyRelayPoster'));
  const boundaryOf = (role: any): St[] => {
    const ref = role.Properties.PermissionsBoundary?.Ref;
    return (t.findResources('AWS::IAM::ManagedPolicy') as Record<string, any>)[ref].Properties.PolicyDocument.Statement;
  };
  const posts = (role: any, channelTag: string, bearer: string) => {
    const policy: St[] = role.Properties.Policies.flatMap((p: any) => p.PolicyDocument.Statement);
    const boundary = boundaryOf(role);
    const channel = `${APP}/channel/c-${channelTag}`;
    return ['chime:SendChannelMessage', 'chime:DescribeChannelMembership'].every((action) =>
      allows(policy, action, channel, { classification: channelTag }) && allows(boundary, action, channel, { classification: channelTag })
      && allows(policy, action, bearer) && allows(boundary, action, bearer));
  };
  const relay = (cls: string) => `${APP}/user/ae-transcriber-${cls}`;

  it('builds one reply poster per declared classification, each trusting the poster\'s role alone and carrying its own boundary', () => {
    expect(roles()).toHaveLength(assistantClassifications().length);
    for (const [, role] of roles()) {
      expect(JSON.stringify(role.Properties.AssumeRolePolicyDocument.Statement.map((st: any) => st.Principal))).toContain('role/poster');
      expect(role.Properties.PermissionsBoundary).toBeDefined();
    }
  });

  it('each reply poster posts into its own classification\'s conversation, bearing its own relay', () => {
    for (const cls of assistantClassifications()) {
      const [, role] = roles().find(([id]) => id.startsWith(`EmailReplyRelayPoster${cls.replace(/[^A-Za-z0-9]/g, '')}`))!;
      expect(posts(role, cls, relay(cls))).toBe(true);
    }
  });

  it('DENIED by IAM: a reply poster posting into a conversation of another classification, bearing another relay, or bearing a person', () => {
    const all = [...assistantClassifications()];
    for (const cls of all) {
      const [, role] = roles().find(([id]) => id.startsWith(`EmailReplyRelayPoster${cls.replace(/[^A-Za-z0-9]/g, '')}`))!;
      for (const other of all.filter((o) => o !== cls)) {
        expect(posts(role, other, relay(cls))).toBe(false);
        expect(posts(role, cls, relay(other))).toBe(false);
        expect(posts(role, other, relay(other))).toBe(false);
      }
      expect(posts(role, cls, RILEY)).toBe(false);
      expect(posts(role, cls, `${APP}/user/*`)).toBe(false);
    }
  });

  it('the poster reads a conversation\'s tags and a person\'s groups, for the clearance check, and nothing broader', () => {
    const statements = (Object.values(t.findResources('AWS::IAM::Policy')) as any[])
      .filter((p) => JSON.stringify(p.Properties.Roles).includes('poster'))
      .flatMap((p) => p.Properties.PolicyDocument.Statement);
    const tagReads = statements.filter((s) => [s.Action].flat().includes('chime:ListTagsForResource'));
    expect(tagReads).toEqual([expect.objectContaining({ Action: 'chime:ListTagsForResource', Resource: `${APP}/channel/*` })]);
    expect(statements.some((s) => [s.Action].flat().includes('cognito-idp:AdminListGroupsForUser'))).toBe(true);
  });

  it('the bridge reads each recipient\'s groups, for the clearance check', () => {
    const statements = (Object.values(t.findResources('AWS::IAM::Policy')) as any[])
      .filter((p) => JSON.stringify(p.Properties.Roles).includes('NotificationBridge'))
      .flatMap((p) => p.Properties.PolicyDocument.Statement);
    expect(statements.some((s) => [s.Action].flat().includes('cognito-idp:AdminListGroupsForUser'))).toBe(true);
  });
});

describe('DENY: the email-reply function bears no person and assumes no role, at synth', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { MessagingStack } = require('../../lib/stacks/messaging-stack');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { IdentityStack } = require('../../lib/stacks/identity-stack');
  const app = new cdk.App();
  const env = { account: '111122223333', region: 'us-east-1' };
  const messaging = new MessagingStack(app, 'M', { env, appInstanceName: 'test-instance' });
  const identity = new IdentityStack(app, 'I', { env, appInstanceArn: messaging.appInstanceArn, emailReplies: true });
  const t = Template.fromStack(identity);
  const roles = t.findResources('AWS::IAM::Role') as Record<string, any>;
  const posterId = Object.keys(roles).find((id) => id.startsWith('EmailReplyPosterRole'))!;

  it('no role trusts the poster role, and no membership-bounded vend role exists for it to reach', () => {
    expect(posterId).toBeDefined();
    expect(Object.keys(roles).some((id) => id.startsWith('ExchangeRoleRestricted'))).toBe(false);
    for (const role of Object.values(roles)) {
      for (const st of role.Properties.AssumeRolePolicyDocument?.Statement ?? []) expect(JSON.stringify(st.Principal ?? {})).not.toContain(posterId);
    }
    expect(identity.replyPoster).toEqual({ roleArn: expect.anything() });
  });

  it('the poster role holds no sts:AssumeRole or sts:TagSession here: its one assume, of its classifications\' reply posters, is the Notifications stack\'s', () => {
    const policies = (Object.values(t.findResources('AWS::IAM::Policy')) as any[]).filter((p) => JSON.stringify(p.Properties.Roles).includes(posterId));
    expect(JSON.stringify(policies)).not.toMatch(/sts:AssumeRole|sts:TagSession/);
    expect(JSON.stringify(roles[posterId].Properties.Policies ?? [])).not.toMatch(/sts:AssumeRole|sts:TagSession/);
  });

  it('with no reply domain there is no poster role', () => {
    const app2 = new cdk.App();
    const m2 = new MessagingStack(app2, 'M', { env, appInstanceName: 'test-instance' });
    const i2 = new IdentityStack(app2, 'I', { env, appInstanceArn: m2.appInstanceArn });
    expect(i2.replyPoster).toBeUndefined();
    expect(Object.keys(Template.fromStack(i2).findResources('AWS::IAM::Role')).some((id) => id.startsWith('EmailReplyPosterRole'))).toBe(false);
  });
});
