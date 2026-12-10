/**
 * A REGISTRATION AWAITS APPROVAL (DESIGN-EVENT-TARGETS 13.11), as units: the notice carries the platform's identifiers and nothing a
 * visitor typed; the writer raises it only on entering the wait, and a notice that cannot be raised never fails the registration;
 * the run renders it from its checked fields alone, with its own console link, refuses any field outside the table by the field's
 * name, and posts at most 20 an hour, then one coalesced notice. The bus statement that pins the writer is the synth test
 * `only-the-writer-raises-a-registration-notice`.
 */
import { register } from '../lambda/src/guest-upgrade';
import { placeInHour, runAdminNotice, type AdminNoticeInput, type AdminNoticeRunDeps } from '../lambda/src/admin-notice-run';
import type { AdminNotice } from '../lambda/src/lib/admin-notice';
import {
  REGISTRATION_NOTICE, REGISTRATION_NOTICES_PER_HOUR, registrationNoticeFieldError, registrationNoticeOf,
} from '../lambda/src/lib/registration-notice';
import { REGISTRATION_DAYS } from '../lambda/src/lib/upgrade';
import { edgeContext } from './helpers/edge-context';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
const GUEST_ISS = 'https://guest.example.com/guest';
const VISITOR_ID = '0190c0de-0000-7000-8000-00000000000a';
const NOW = 1_800_000_000;
const REG_ID = '0192f3a4-5b6c-7d8e-9f01-23456789abcd';
const TYPED = { name: 'Ada Lovelace', company: 'Analytical Engines', role: 'Founder', note: 'call me about the order' };
const ADDRESS = 'ada@example.com';

beforeAll(() => {
  process.env.APP_INSTANCE_ARN = APP;
  process.env.TRUSTED_ISSUERS = JSON.stringify([
    { id: 'guest', kind: 'guest', iss: GUEST_ISS, subject: ['sub'], clearance: { fixed: ['guest'], classifications: ['guest'] }, admin: false, groupsClaim: 'cognito:groups' },
  ]);
});

const scope = { guestIssuers: ['guest'], conversationTypes: ['customer-engagement'], raisedAt: NOW };
const fields = { registrationId: REG_ID, issuer: 'guest', into: 'customer-engagement', expiresAt: NOW + 86_400 };

describe('the notice the builder makes', () => {
  it('carries the four identifiers and nothing else', () => {
    const notice = registrationNoticeOf(fields, scope);
    expect(notice.messageType).toBe(REGISTRATION_NOTICE);
    expect(Object.keys(notice.words!.values).sort()).toEqual(['expiresAt', 'into', 'issuer', 'registrationId']);
    expect(notice.subject).toBe('A registration waits for approval');
  });

  it('DENY: refuses an identifier that is not the platform\'s, by the field\'s name', () => {
    expect(() => registrationNoticeOf({ ...fields, registrationId: 'Ada Lovelace' }, scope)).toThrow(/registrationId/);
    expect(() => registrationNoticeOf({ ...fields, issuer: 'customers' }, scope)).toThrow(/issuer/);
    expect(() => registrationNoticeOf({ ...fields, into: 'general' }, scope)).toThrow(/into/);
    expect(() => registrationNoticeOf({ ...fields, expiresAt: NOW - 1 }, scope)).toThrow(/expiresAt/);
    expect(() => registrationNoticeOf({ ...fields, expiresAt: NOW + REGISTRATION_DAYS * 86_400 + 1 }, scope)).toThrow(/expiresAt/);
  });

  it('DENY: the check fails any value outside the table, such as a name or an address', () => {
    const values = { registrationId: REG_ID, issuer: 'guest', into: 'customer-engagement', expiresAt: String(NOW + 60) };
    expect(registrationNoticeFieldError(values, scope)).toBeNull();
    expect(registrationNoticeFieldError({ ...values, name: TYPED.name }, scope)).toBe('unexpected');
    expect(registrationNoticeFieldError({ ...values, deliverTo: ADDRESS }, scope)).toBe('unexpected');
  });
});

// ── THE WRITER ──────────────────────────────────────────────────────────────────────────────────

function tokens() {
  const rows = new Map<string, Record<string, any>>();
  return {
    rows,
    async send(cmd: any) {
      const name = cmd.constructor.name;
      if (name === 'GetCommand') return { Item: rows.get(cmd.input.Key.pk) };
      if (name === 'PutCommand') { rows.set(cmd.input.Item.pk, cmd.input.Item); return {}; }
      if (name === 'UpdateCommand') return {};
      throw new Error(name);
    },
  };
}
const guestEvent = () => ({
  httpMethod: 'POST', resource: '/guest/register',
  requestContext: { authorizer: edgeContext({ claims: { sub: 'g-sub', iss: GUEST_ISS, ch: 'guest-ch-1' }, personId: VISITOR_ID }) },
  body: JSON.stringify({ fields: TYPED, email: ADDRESS }),
});
const writerDeps = (doc: ReturnType<typeof tokens>, raised: AdminNotice[], at = NOW, raise?: (n: AdminNotice) => Promise<boolean>) => ({
  doc, tokensTable: 'tokens', appInstanceArn: APP, creators: { customer: 'c' }, guestCreator: 'g', guestClassification: 'guest',
  approval: 'admin' as const, appUrl: 'https://chat.example.com', now: () => at * 1000,
  raise: raise ?? (async (n: AdminNotice) => { raised.push(n); return true; }),
});

describe('the writer raises it on entering the wait alone', () => {
  it('raises one notice for a new registration, holding nothing the visitor typed', async () => {
    const doc = tokens();
    const raised: AdminNotice[] = [];
    const res = await register(guestEvent(), writerDeps(doc, raised));
    expect(JSON.parse(res.body).status).toBe('awaiting-approval');
    expect(raised).toHaveLength(1);
    const said = JSON.stringify(raised[0]);
    for (const typed of [...Object.values(TYPED), ADDRESS, VISITOR_ID, 'guest-ch-1']) expect(said).not.toContain(typed);
    expect(raised[0].words!.values.registrationId).toBe(JSON.parse(res.body).registrationId);
  });

  it('raises nothing when the visitor registers again while it waits', async () => {
    const doc = tokens();
    const raised: AdminNotice[] = [];
    await register(guestEvent(), writerDeps(doc, raised));
    await register(guestEvent(), writerDeps(doc, raised, NOW + 60));
    expect(raised).toHaveLength(1);
  });

  it('raises again for a registration written over one that lapsed, as it re-enters the list', async () => {
    const doc = tokens();
    const raised: AdminNotice[] = [];
    await register(guestEvent(), writerDeps(doc, raised));
    await register(guestEvent(), writerDeps(doc, raised, NOW + REGISTRATION_DAYS * 86_400 + 1));
    expect(raised).toHaveLength(2);
  });

  it('keeps the registration when the notice cannot be raised (best effort, tenet D5)', async () => {
    for (const raise of [async () => false, async () => { throw new Error('bus down'); }]) {
      const res = await register(guestEvent(), writerDeps(tokens(), [], NOW, raise));
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body).status).toBe('awaiting-approval');
    }
  });
});

// ── THE RUN ─────────────────────────────────────────────────────────────────────────────────────

const INSTANCE = 'inst';
function runDeps(over: Partial<AdminNoticeRunDeps> = {}) {
  const posted: AdminNotice[] = [];
  const places = new Map<string, number>();
  let count = 0;
  let coalescedBy: string | undefined;
  const deps: AdminNoticeRunDeps = {
    instance: INSTANCE, channelArn: `${APP}/channel/adm`, isTheAdminNotifications: async () => true,
    claim: async () => 'taken', markPosted: async () => undefined, release: async () => undefined,
    post: async (n) => { posted.push(n); return true; }, readOwn: async () => undefined, now: () => NOW * 1000,
    guestIssuers: ['guest'], conversationTypes: ['customer-engagement'], consoleOrigin: 'https://admin.example.com',
    placeInHour: async (_k, hour, id) => { const key = `${hour}#${id}`; if (!places.has(key)) places.set(key, ++count); return places.get(key)!; },
    takeCoalesced: async (_k, _h, id) => { if (coalescedBy && coalescedBy !== id) return false; coalescedBy = id; return true; },
    ...over,
  };
  return { deps, posted };
}
const input = (id: string, notice: AdminNotice): AdminNoticeInput => ({
  key: REGISTRATION_NOTICE,
  event: { source: 'ae.alert', 'detail-type': REGISTRATION_NOTICE, id, time: new Date(NOW * 1000).toISOString(), detail: { instance: INSTANCE, notice } },
});
const built = (): AdminNotice => registrationNoticeOf(fields, scope);

describe('the run renders it from its checked fields alone', () => {
  it('posts the identifiers with its own console link, never the event\'s subject or content', async () => {
    const { deps, posted } = runDeps();
    const notice = { ...built(), subject: 'INJECTED SUBJECT', content: 'INJECTED CONTENT https://evil.example' };
    expect(await runAdminNotice(input('e-1', notice), deps)).toEqual({ posted: true });
    expect(posted).toHaveLength(1);
    expect(posted[0].content).toContain(`https://admin.example.com/?admin=users&registration=${REG_ID}`);
    expect(posted[0].content).toContain(REG_ID);
    expect(JSON.stringify(posted[0])).not.toMatch(/INJECTED|evil/);
  });

  it('names the view and carries no link where the deployment declares no console origin', async () => {
    const { deps, posted } = runDeps({ consoleOrigin: '' });
    await runAdminNotice(input('e-1', built()), deps);
    expect(posted[0].content).toContain('Users > Registrations');
    expect(posted[0].content).not.toContain('http');
  });

  it('DENY: a field outside the table, or one the deployment does not declare, runs nothing and is refused by its name', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ name: TYPED.name }, 'field:unexpected'],
        [{ deliverTo: ADDRESS }, 'field:unexpected'],
        [{ issuer: 'customers' }, 'field:issuer'],
        [{ into: 'general' }, 'field:into'],
        [{ registrationId: TYPED.note }, 'field:registrationId'],
      ];
      for (const [over, reason] of cases) {
        const { deps, posted } = runDeps();
        const notice = built();
        const tampered = { ...notice, words: { ...notice.words!, values: { ...notice.words!.values, ...over } } } as AdminNotice;
        expect(await runAdminNotice(input('e-x', tampered), deps)).toEqual({ posted: false, refused: reason });
        expect(posted).toHaveLength(0);
      }
      const lines = log.mock.calls.map((c) => String(c[0])).join('\n');
      for (const typed of [TYPED.name, TYPED.note, ADDRESS]) expect(lines).not.toContain(typed);
    } finally {
      log.mockRestore();
    }
  });

  it(`posts ${REGISTRATION_NOTICES_PER_HOUR} an hour one by one, then one coalesced notice, then nothing`, async () => {
    const { deps, posted } = runDeps();
    for (let i = 1; i <= REGISTRATION_NOTICES_PER_HOUR + 3; i++) await runAdminNotice(input(`e-${i}`, built()), deps);
    expect(posted).toHaveLength(REGISTRATION_NOTICES_PER_HOUR + 1);
    expect(posted.slice(0, -1).every((n) => n.content.includes(REG_ID))).toBe(true);
    const last = posted[posted.length - 1];
    expect(last.content).toContain(`More than ${REGISTRATION_NOTICES_PER_HOUR} registrations`);
    expect(last.content).toContain('https://admin.example.com/?admin=users');
    expect(last.content).not.toContain(REG_ID);
  });

  it('counts a redelivered event once: its place does not move the count', async () => {
    const { deps, posted } = runDeps();
    for (let i = 0; i < REGISTRATION_NOTICES_PER_HOUR + 5; i++) await runAdminNotice(input('e-same', built()), deps);
    expect(posted).toHaveLength(REGISTRATION_NOTICES_PER_HOUR + 5);
    expect(posted.every((n) => n.content.includes(REG_ID))).toBe(true);
  });
});

describe('the hour\'s count item stays bounded however many registrations arrive', () => {
  // A one-item table evaluating the two updates placeInHour sends, as DynamoDB does: the conditional one that records a place,
  // and the count-only one past the limit.
  const fakeTable = () => {
    const item: Record<string, number> = {};
    const client = {
      send: async (c: { input: any }) => {
        const names = c.input.ExpressionAttributeNames as Record<string, string>;
        const place = names['#p'];
        if (place) {
          const limit = Number(c.input.ExpressionAttributeValues[':limit'].N);
          if (place in item || (item.count !== undefined && item.count > limit)) {
            throw Object.assign(new Error('condition'), {
              name: 'ConditionalCheckFailedException',
              Item: Object.fromEntries(Object.entries(item).map(([k, v]) => [k, { N: String(v) }])),
            });
          }
          item.count = (item.count ?? 0) + 1;
          item[place] = item.count;
          return { Attributes: { count: { N: String(item.count) }, [place]: { N: String(item.count) } } };
        }
        item.count = (item.count ?? 0) + 1;
        return { Attributes: { count: { N: String(item.count) } } };
      },
    };
    return { client, item };
  };

  it('records places only up to the first event past the limit, and counts the rest', async () => {
    const { client, item } = fakeTable();
    const places: number[] = [];
    for (let i = 1; i <= 40; i++) places.push(await placeInHour(client as never, 't', 'k', 'h', `e-${i}`, NOW, 5));
    expect(places).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
    expect(Object.keys(item).filter((k) => k.startsWith('place_'))).toHaveLength(6);
  });

  it('a redelivery reads the place it was given, and one past the limit still reads past it', async () => {
    const { client } = fakeTable();
    for (let i = 1; i <= 8; i++) await placeInHour(client as never, 't', 'k', 'h', `e-${i}`, NOW, 5);
    expect(await placeInHour(client as never, 't', 'k', 'h', 'e-2', NOW, 5)).toBe(2);
    expect(await placeInHour(client as never, 't', 'k', 'h', 'e-6', NOW, 5)).toBe(6);
    expect(await placeInHour(client as never, 't', 'k', 'h', 'e-8', NOW, 5)).toBeGreaterThan(5);
  });
});
