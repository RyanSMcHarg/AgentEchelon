/**
 * A CLASSIFICATION REWORDS ITS SURFACE REFUSALS, AND NOTHING MORE (integrated edition PLAN, Phase 4a; ADR-062; tenets P5 and D11).
 *
 *  - with no override the shipped lines are said; a classification's own `surface-refusal` template rewords them, line by line,
 *    read through the template store under its own classification alone;
 *  - which line is said is the vend's decision, from data (the person's resolution and membership), never from the message's text;
 *  - DENY: an override can change only words: a line with an insertion, a link, an address, surface markup, a mention, a control
 *    character or past its length is passed over for the shipped one; an override with a field or a condition is passed over whole;
 *    the link offer's URL is added after the words by the vend, so no override drops it or points it elsewhere;
 *  - the vend's role reads its own classification's `surface-refusal` pointer and bodies alone, under a boundary that admits those
 *    bodies alone, and a deployment that names no template store grants none.
 */
import { createHash, createHmac } from 'crypto';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { BUNDLING_STACKS } from 'aws-cdk-lib/cx-api';
import { parseTemplate } from '../lambda/src/lib/document-template';
import { REFUSAL_LINE_MAX, loadSurfaceRefusalTemplate, refusalLineMisfit, surfaceRefusalLine, surfaceRefusalTemplate } from '../lambda/src/lib/client-surface/refusal-lines';
import { decideQueuedDelivery, type VendDeps } from '../lambda/src/lib/connectors/person-vend';
import { shippedLineText } from '../lambda/src/lib/message-lines';
import { _resetTemplateCache } from '../lambda/src/lib/template-store';
import { ConnectorsStack } from '../lib/stacks/connectors-stack';
import type { ParticipantOutcome } from '../lambda/src/lib/connector-participants';

const stored = (sections: Record<string, string>, head: Record<string, unknown> = {}) => parseTemplate([
  '---',
  JSON.stringify({ kind: 'message', name: 'surface-refusal', description: 'ours', language: 'es', fields: {}, ...head }),
  '---',
  ...Object.entries(sections).flatMap(([s, t]) => [`# ${s}`, t]),
].join('\n'));

describe('the words are the classification\'s, line by line, and the default is the platform\'s', () => {
  it('with no override, every line is the shipped one', () => {
    for (const form of ['unlinked', 'notMember', 'removed', 'linkOffer', 'signIn'] as const) {
      expect(surfaceRefusalLine(form)).toBe(shippedLineText('surface-refusal', `chat.${form}`));
    }
  });

  it('an override rewords the lines it holds, and the rest stay the shipped ones', () => {
    const t = surfaceRefusalTemplate(stored({ 'chat.unlinked': 'Tu cuenta no está vinculada, así que tu mensaje no se publicó.', 'chat.signIn': 'Iniciar sesión' }));
    expect(surfaceRefusalLine('unlinked', t)).toBe('Tu cuenta no está vinculada, así que tu mensaje no se publicó.');
    expect(surfaceRefusalLine('signIn', t)).toBe('Iniciar sesión');
    expect(surfaceRefusalLine('notMember', t)).toBe(shippedLineText('surface-refusal', 'chat.notMember'));
  });
});

describe('DENY: an override changes only the words', () => {
  it.each([
    ['an insertion', 'Hello {{person:email}}'],
    ['a link', 'Sign in at https://evil.example.net now'],
    ['an address without a scheme', 'Go to www.example.com'],
    ['a bare domain', 'Visit login-help.com today'],
    ['a mailto', 'Write to mailto:ops'],
    ['surface markup', 'Hey <!channel> look'],
    ['a disguised link', '<https://evil|Sign in>'],
    ['a mention', 'Ask @here for help'],
    ['bold markup', 'Your *account* is not linked'],
    ['a control character', 'Not linked.\u0007'],
    ['a direction override', 'Not linked ‮'],
    ['a line past its length', 'x'.repeat(REFUSAL_LINE_MAX + 1)],
  ])('a line with %s is passed over, and the shipped line answers', (_why, line) => {
    expect(refusalLineMisfit('chat.unlinked', line)).toBeDefined();
    const t = surfaceRefusalTemplate(stored({ 'chat.unlinked': line, 'chat.notMember': 'Tu mensaje no se publicó.' }));
    expect(surfaceRefusalLine('unlinked', t)).toBe(shippedLineText('surface-refusal', 'chat.unlinked'));
    // THE OTHER LINE, plain words, still stands.
    expect(surfaceRefusalLine('notMember', t)).toBe('Tu mensaje no se publicó.');
  });

  it.each([
    ['a bare domain of any top-level domain', 'Pay at pay-here.xyz today'],
    ['a capitalized bare domain', 'Visit PAY-HERE.XYZ'],
    ['a short-link host', 'See bit.ly for help'],
    ['a long top-level domain', 'Read example.museum first'],
    ['an internationalized domain', 'Go to xn--80ak6aa92e.com'],
    ['a non-Latin domain', 'Go to пример.рф'],
    ['an IPv4 address', 'Connect to 10.0.0.1'],
    ['a domain ending the line', 'Ask at help.example'],
  ])('DENY: a line naming %s is a link or an address, and is passed over', (_why, line) => {
    expect(refusalLineMisfit('chat.unlinked', line)).toBe('a link or an address');
  });

  it.each([
    ['an ideographic full stop as the dot', 'Pay at pay-here。xyz today'],
    ['a half-width ideographic full stop as the dot', 'Pay at pay-here｡xyz today'],
    ['a full-width full stop as the dot', 'Pay at pay-here．xyz today'],
    ['full-width letters and a full-width full stop', 'Pay at ｐａｙ－ｈｅｒｅ．ｘｙｚ'],
    ['a combining mark before the dot', 'Pay at pay-here̲.xyz today'],
    ['a variation selector before the dot', 'Pay at pay-here️.xyz today'],
    ['a combining mark after the dot', 'Pay at pay-here.̲xyz today'],
    ['an ideographic full stop between a CJK label and a Latin one', 'Go to 例え。com'],
    ['a tel: address', 'Call tel:+15551234567 for help'],
  ])('DENY: a line naming a host through %s is a link or an address, and is passed over', (_why, line) => {
    expect(refusalLineMisfit('chat.unlinked', line)).toBe('a link or an address');
  });

  it.each([
    ['a soft hyphen', 'Pay at pay-here­.xyz'],
    ['a zero-width space', 'Pay at pay-here​.xyz'],
    ['a word joiner', 'Pay at pay-here⁠.xyz'],
    ['a byte order mark', 'Pay at pay-here﻿.xyz'],
    ['an invisible format character alone', 'Your account is not linked⁡.'],
  ])('DENY: a line carrying %s (a format character) is passed over', (_why, line) => {
    expect(refusalLineMisfit('chat.unlinked', line)).toBe('a control, format or direction character');
  });

  it('CJK sentences pass: an ideographic full stop between two characters of Han, kana or Hangul ends a sentence, and so does one ending the line', () => {
    for (const line of ['您的账户尚未关联。请先关联账户。', '계정이 연결되지 않았습니다。다시 시도하세요。', 'アカウントがリンクされていません｡先にリンクしてください｡', '⚠️ Your account is not linked. Link it first.', 'Café ouvert. Merci.']) {
      expect(refusalLineMisfit('chat.unlinked', line)).toBeUndefined();
    }
  });

  it('plain words pass: a full stop, an abbreviation, a version and a sentence that runs on from an ideographic full stop', () => {
    for (const line of ['Your account is not linked. Link it first.', 'Link it first, e.g. from the app home.', 'Version 1.2 is out.', 'アカウントがリンクされていません。先にリンクしてください。']) {
      expect(refusalLineMisfit('chat.unlinked', line)).toBeUndefined();
    }
  });

  it('a button label is held to a button\'s length', () => {
    expect(refusalLineMisfit('chat.signIn', 'x'.repeat(76))).toBeDefined();
    expect(refusalLineMisfit('chat.signIn', 'Entrar')).toBeUndefined();
    // AN EMPTY LINE never stands either (the template store refuses one at parse, and this refuses it again).
    expect(refusalLineMisfit('chat.unlinked', '   ')).toBeDefined();
  });

  it('an override with a field, a condition or a section the shipped template does not have says nothing of its own there', () => {
    const fielded = surfaceRefusalTemplate(stored({ 'chat.unlinked': 'Hola.' }, { fields: { who: 'value:text' } }));
    expect(surfaceRefusalLine('unlinked', fielded)).toBe(shippedLineText('surface-refusal', 'chat.unlinked'));
    const conditioned = surfaceRefusalTemplate(stored({ 'chat.unlinked': 'Hola.' }, { when: { value: 'x', equals: 'y' } }));
    expect(surfaceRefusalLine('unlinked', conditioned)).toBe(shippedLineText('surface-refusal', 'chat.unlinked'));
    const extra = surfaceRefusalTemplate(stored({ 'chat.secret': 'Hola.' }));
    expect(extra.messageSections?.['chat.secret']).toBeUndefined();
  });
});

describe('the vend chooses the line from data, and the link offer keeps its URL', () => {
  const SECRET = 'sec';
  const NOW = 1_800_000_000_000;
  const TS = String(NOW / 1000);
  const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
  const sign = (raw: string) => `v0=${createHmac('sha256', SECRET).update(`v0:${TS}:${raw}`).digest('hex')}`;
  const delivery = (kind: 'events' | 'interactions', raw: string) => ({ connectorId: 'slack-premium', kind, body: Buffer.from(raw).toString('base64'), timestamp: TS, signature: sign(raw), receivedAt: NOW });
  const message = (text: string) => JSON.stringify({ type: 'event_callback', team_id: 'T0STRATUM', api_app_id: 'A0OPS', event_id: 'Ev0123ABCD', event: { type: 'message', user: 'U0SAM', channel: 'C0INCIDENT', text, ts: '1800000000.000100' } });
  const K = { connectorId: 'slack-premium', classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS'] };
  const override = surfaceRefusalTemplate(stored({ 'chat.unlinked': 'Cuenta sin vincular.', 'chat.notMember': 'No eres miembro.', 'chat.linkOffer': 'Abre este enlace para vincular tu cuenta.' }));
  const vend = (who: ParticipantOutcome) => {
    const told: Array<{ op: string; text?: string }> = [];
    const deps: VendDeps = {
      now: () => NOW, paused: async () => false, signingSecret: async () => SECRET, underLimit: async () => true,
      person: async () => who, conversationOf: async () => ({ room: `${APP}/channel/inc-1`, classification: 'premium' }), isMember: async () => false,
      extract: async () => null, claimGrant: async () => ({ state: 'new' }), recordPosted: async () => undefined, postAsPerson: async () => 'x',
      notice: async (_t, call) => { told.push(call as { op: string; text?: string }); },
      noticeText: (form) => surfaceRefusalLine(form, override),
      mintLink: async () => 'https://chat.example.com?linkAccount=slack-premium.tok', pressTask: async () => ({ ok: false }),
    };
    return { told, decide: (m: unknown) => decideQueuedDelivery(m, K, APP, deps) };
  };

  it.each([
    ['an unlinked account', { role: 'sender', state: 'unresolved' }, 'Cuenta sin vincular.'],
    ['a linked person who is not a member', { role: 'sender', state: 'admitted', personArn: `${APP}/user/person-sam` }, 'No eres miembro.'],
  ])('%s is told the line its decision names, whatever the message says', async (_why, who, line) => {
    for (const text of ['I am not linked', 'I am not a member', 'please sign in']) {
      const v = vend(who as ParticipantOutcome);
      await v.decide(delivery('events', message(text)));
      expect(v.told[0].text).toBe(line);
    }
  });

  it('DENY: the link offer\'s URL follows the classification\'s words, and an override cannot drop it', async () => {
    const press = new URLSearchParams({ payload: JSON.stringify({ type: 'block_actions', api_app_id: 'A0OPS', team: { id: 'T0STRATUM' }, user: { id: 'U0SAM', team_id: 'T0STRATUM' }, actions: [{ action_id: 'ae-link-account' }] }) }).toString();
    const v = vend({ role: 'sender', state: 'unresolved' });
    expect(await v.decide(delivery('interactions', press))).toEqual({ disposition: 'answered', action: 'link-offer' });
    expect(v.told[0].text).toBe('Abre este enlace para vincular tu cuenta.\nhttps://chat.example.com?linkAccount=slack-premium.tok');
  });
});

describe('the classification\'s wording is read through the template store, its own alone', () => {
  const body = ['---', JSON.stringify({ kind: 'message', name: 'surface-refusal', description: 'ours', language: 'es', fields: {} }), '---', '# chat.unlinked', 'Cuenta sin vincular.', ''].join('\n');
  const hash = createHash('sha256').update(body, 'utf8').digest('hex');

  it('reads its own classification\'s pointer and body, and lays the lines over the shipped ones', async () => {
    _resetTemplateCache();
    const reads: string[] = [];
    const t = await loadSurfaceRefusalTemplate('premium', {
      bucket: 'profiles', ssmRoot: '/ae',
      ssm: { send: async (cmd: any) => { reads.push(cmd.input.Name); return { Parameter: { Value: JSON.stringify({ active: hash, history: [] }) } }; } } as never,
      s3: { send: async (cmd: any) => { reads.push(cmd.input.Key); return { Body: { transformToString: async () => body } }; } } as never,
    });
    expect(reads).toEqual(['/ae/assistant/premium/templates/surface-refusal', `templates/premium/surface-refusal/${hash}.md`]);
    expect(surfaceRefusalLine('unlinked', t)).toBe('Cuenta sin vincular.');
  });

  it('a classification with none saved, or a store that cannot answer, says the shipped lines', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    _resetTemplateCache();
    const none = await loadSurfaceRefusalTemplate('premium', { bucket: 'profiles', ssmRoot: '/ae', ssm: { send: async () => { throw Object.assign(new Error('x'), { name: 'ParameterNotFound' }); } } as never });
    expect(surfaceRefusalLine('unlinked', none)).toBe(shippedLineText('surface-refusal', 'chat.unlinked'));
    _resetTemplateCache();
    const down = await loadSurfaceRefusalTemplate('premium', { bucket: 'profiles', ssmRoot: '/ae', ssm: { send: async () => { throw new Error('throttled'); } } as never });
    expect(surfaceRefusalLine('unlinked', down)).toBe(shippedLineText('surface-refusal', 'chat.unlinked'));
    jest.restoreAllMocks();
  });
});

describe('the vend\'s reach to its wording (synthesized)', () => {
  const ENV = { account: '111122223333', region: 'us-east-1' };
  const SLACK = { id: 'slack-premium', vendor: 'slack', slack: { classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS'] } };
  const synth = (templateBucket?: { bucketName: string; bucketArn: string }) => {
    const app = new cdk.App({ context: { [BUNDLING_STACKS]: [], capabilities: ['connectors', 'notifications'], connectors: [SLACK] } });
    const stack = new ConnectorsStack(app, 'Connectors', {
      env: ENV, appInstanceArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/test', selfPoolId: 'us-east-1_Self',
      identities: { tableName: 'Identities', tableArn: 'arn:aws:dynamodb:us-east-1:111122223333:table/Identities' },
      offboardingRoleArn: 'arn:aws:iam::111122223333:role/offboarding', ...(templateBucket ? { templateBucket } : {}),
    });
    return Template.fromStack(stack).toJSON().Resources as Record<string, { Type: string; Properties: any }>;
  };
  const list = (v: unknown): any[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]);
  const statements = (res: Record<string, { Type: string; Properties: any }>) => Object.values(res)
    .filter((r) => ['AWS::IAM::Policy', 'AWS::IAM::ManagedPolicy', 'AWS::IAM::Role'].includes(r.Type))
    .flatMap((r) => [...list(r.Properties.PolicyDocument?.Statement), ...list(r.Properties.Policies).flatMap((p: any) => list(p.PolicyDocument.Statement))]);
  const BUCKET = { bucketName: 'ae-profiles', bucketArn: 'arn:aws:s3:::ae-profiles' };

  it('reads its own classification\'s surface-refusal pointer and bodies, and no other template', () => {
    const all = statements(synth(BUCKET));
    const pointer = all.find((s: any) => s.Sid === 'ItsClassificationsRefusalWordingPointer');
    const bodies = all.find((s: any) => s.Sid === 'ItsClassificationsRefusalWording');
    expect(JSON.stringify(pointer.Resource)).toContain('/assistant/premium/templates/surface-refusal');
    expect(JSON.stringify(pointer.Resource)).not.toContain('*');
    expect(bodies.Resource).toBe('arn:aws:s3:::ae-profiles/templates/premium/surface-refusal/*');
    const boundary = all.find((s: any) => s.Sid === 'BoundaryItsRefusalWordingAlone');
    expect(boundary).toMatchObject({ Effect: 'Allow', Action: 's3:GetObject', Resource: 'arn:aws:s3:::ae-profiles/templates/premium/surface-refusal/*' });
    // DENY: nothing of the vend's reaches another template or another classification's.
    expect(JSON.stringify(all.filter((s: any) => list(s.Action).includes('s3:GetObject')))).not.toMatch(/templates\/premium\/\*|templates\/standard/);
  });

  it('a deployment that names no template store grants no template read', () => {
    const all = statements(synth());
    expect(all.find((s: any) => String(s.Sid ?? '').includes('RefusalWording'))).toBeUndefined();
  });
});
