/**
 * A VISIT IS A REFERENCE ON THE PERSON, CLAIMED ONCE FOR ONE ONBOARDING PROCESS (DESIGN-PROCESSES section 14.3).
 *
 * When a visit becomes a new account, the claim or the bind writes `visit` on the person's record: the visitor's conversation, the
 * visitor's AppInstanceUser and the time, and nothing of the visit's words. The receiving router claims it for the `new-person`
 * hand-off's process before it looks anything up or creates anything, so only the visit that became this person reaches their
 * own conversation, under one process id.
 *
 * What it proves:
 *  - the record's write names `visit` and `updatedAt` alone, on the person's own key, with no seed and no copy of the visit;
 *  - the claim is one conditional write: a record within the hour, unclaimed or claimed by the same process, so a redelivery is
 *    the same claim;
 *  - DENY: no record, a stale one, another process's claim, a malformed process id, or a store that cannot be reached is refused,
 *    and nothing is claimed;
 *  - the typed creator carries no visit any more: it records nothing and seeds nothing, and holds no grant on the record.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { claimVisit, recordVisit, VISIT_CLAIM_WINDOW_MS } from '../../lambda/src/lib/user-profile-client';

const APP = 'arn:aws:chime:us-east-1:111:app-instance/inst';
const VISIT = { conversation: `${APP}/channel/conv-guest-1`, visitor: `${APP}/user/guest-1`, classification: 'customer' };
/** What a received hand-off binds its claim to: this router's classification and the conversation the sender put it from. */
const BOUND = { classification: 'customer', from: VISIT.conversation };
const fresh = (at: string, process?: string) => ({ visit: { at, classification: 'customer', conversation: VISIT.conversation, ...(process ? { process } : {}) } });
const NOW = new Date('2026-12-07T12:00:00.000Z');
const PROCESS_ID = 'a1b2c3d4e5f6';

/** A store holding one record per person, applying the claim's condition as DynamoDB would. */
function store(initial: Record<string, { visit?: { at: string; process?: string; classification?: string; conversation?: string } }> = {}) {
  const items = new Map(Object.entries(initial));
  const sent: Array<{ input: Record<string, any> }> = [];
  const send = async (cmd: unknown) => {
    const { input } = cmd as { input: Record<string, any> };
    sent.push({ input });
    const key = input.Key.personId as string;
    if (input.UpdateExpression === 'SET #visit = :visit, #updatedAt = :now') {
      if (input.ConditionExpression === 'attribute_not_exists(#visit.#process)' && items.get(key)?.visit?.process) throw new ConditionalCheckFailedException({ message: 'claimed', $metadata: {} });
      items.set(key, { ...(items.get(key) ?? {}), visit: input.ExpressionAttributeValues[':visit'] });
      return {};
    }
    const v = items.get(key)?.visit;
    const values = input.ExpressionAttributeValues;
    const holds = !!v?.at && v.at >= values[':since'] && v.classification === values[':mine'] && v.conversation === values[':from']
      && (v.process === undefined || v.process === values[':process']);
    if (!holds) throw new ConditionalCheckFailedException({ message: 'no', $metadata: {} });
    v!.process = values[':process'];
    return {};
  };
  return { items, sent, deps: { send, table: 'profiles' } };
}

describe('the visit record', () => {
  it('names the visit and its time alone, on the person\'s own key, with no seed and no copy of the visit', async () => {
    const s = store();
    expect(await recordVisit('p-1', VISIT, NOW, s.deps)).toBe(true);
    expect(s.sent).toHaveLength(1);
    const { input } = s.sent[0];
    expect(input.Key).toEqual({ personId: 'p-1' });
    expect(input.ExpressionAttributeNames).toEqual({ '#visit': 'visit', '#updatedAt': 'updatedAt', '#process': 'process' });
    expect(input.ExpressionAttributeValues[':visit']).toEqual({ ...VISIT, at: NOW.toISOString() });
  });

  it('DENY: a visit a router has claimed is never rewritten, so a retried claim or bind cannot start a second onboarding', async () => {
    const s = store({ 'p-1': fresh('2026-12-07T11:00:00.000Z', PROCESS_ID) });
    expect(await recordVisit('p-1', VISIT, NOW, s.deps)).toBe(true);
    expect(s.items.get('p-1')!.visit).toMatchObject({ process: PROCESS_ID, at: '2026-12-07T11:00:00.000Z' });
  });

  it('writes nothing for a person or a visit it cannot name', async () => {
    const s = store();
    expect(await recordVisit('', VISIT, NOW, s.deps)).toBe(false);
    expect(await recordVisit('p-1', { conversation: VISIT.conversation } as never, NOW, s.deps)).toBe(false);
    expect(await recordVisit('p-1', { conversation: VISIT.conversation, visitor: VISIT.visitor } as never, NOW, s.deps)).toBe(false);
    expect(s.sent).toHaveLength(0);
  });
});

describe('the claim, before any lookup or creation', () => {
  it('claims a fresh record for the hand-off\'s process, and a redelivery is the same claim', async () => {
    const s = store({ 'p-1': fresh(new Date(NOW.getTime() - 60_000).toISOString()) });
    expect(await claimVisit('p-1', PROCESS_ID, BOUND, NOW, s.deps)).toBe('claimed');
    expect(await claimVisit('p-1', PROCESS_ID, BOUND, NOW, s.deps)).toBe('claimed');
    expect(s.items.get('p-1')!.visit!.process).toBe(PROCESS_ID);
    const { input } = s.sent[0];
    expect(input.UpdateExpression).toBe('SET #visit.#process = :process');
    expect(input.ConditionExpression).toBe('attribute_exists(#visit.#at) AND #visit.#at >= :since AND #visit.#cls = :mine AND #visit.#conv = :from AND (attribute_not_exists(#visit.#process) OR #visit.#process = :process)');
    expect(input.ExpressionAttributeValues[':mine']).toBe('customer');
    expect(input.ExpressionAttributeValues[':from']).toBe(VISIT.conversation);
    expect(input.ExpressionAttributeValues[':since']).toBe(new Date(NOW.getTime() - VISIT_CLAIM_WINDOW_MS).toISOString());
  });

  describe('DENY', () => {
    it('a person with no visit record', async () => {
      const s = store({ 'p-1': {} });
      expect(await claimVisit('p-1', PROCESS_ID, BOUND, NOW, s.deps)).toBe('refused');
      expect(await claimVisit('p-2', PROCESS_ID, BOUND, NOW, s.deps)).toBe('refused');
    });

    it('another classification\'s router: the visit was made at the account\'s classification alone', async () => {
      const s = store({ 'p-1': fresh(NOW.toISOString()) });
      expect(await claimVisit('p-1', PROCESS_ID, { ...BOUND, classification: 'premium' }, NOW, s.deps)).toBe('refused');
      expect(s.items.get('p-1')!.visit!.process).toBeUndefined();
    });

    it('a hand-off put from another conversation than the visit that became this person', async () => {
      const s = store({ 'p-1': fresh(NOW.toISOString()) });
      expect(await claimVisit('p-1', PROCESS_ID, { ...BOUND, from: `${APP}/channel/someone-elses-visit` }, NOW, s.deps)).toBe('refused');
      expect(s.items.get('p-1')!.visit!.process).toBeUndefined();
    });

    it('a claim bound to nothing asks nothing', async () => {
      const s = store({ 'p-1': fresh(NOW.toISOString()) });
      expect(await claimVisit('p-1', PROCESS_ID, { classification: 'customer', from: '' }, NOW, s.deps)).toBe('refused');
      expect(await claimVisit('p-1', PROCESS_ID, { classification: '', from: VISIT.conversation }, NOW, s.deps)).toBe('refused');
      expect(s.sent).toHaveLength(0);
    });

    it('a record older than the hour', async () => {
      const s = store({ 'p-1': fresh(new Date(NOW.getTime() - VISIT_CLAIM_WINDOW_MS - 1000).toISOString()) });
      expect(await claimVisit('p-1', PROCESS_ID, BOUND, NOW, s.deps)).toBe('refused');
      expect(s.items.get('p-1')!.visit!.process).toBeUndefined();
    });

    it('a record another process claimed', async () => {
      const s = store({ 'p-1': fresh(NOW.toISOString(), 'ffffffffffff') });
      expect(await claimVisit('p-1', PROCESS_ID, BOUND, NOW, s.deps)).toBe('refused');
      expect(s.items.get('p-1')!.visit!.process).toBe('ffffffffffff');
    });

    it('a process id that is not one, or a person it cannot name, asks nothing', async () => {
      const s = store({ 'p-1': fresh(NOW.toISOString()) });
      expect(await claimVisit('p-1', 'not-a-process', BOUND, NOW, s.deps)).toBe('refused');
      expect(await claimVisit('', PROCESS_ID, BOUND, NOW, s.deps)).toBe('refused');
      expect(s.sent).toHaveLength(0);
    });

    it('a store that cannot be reached claims nothing', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const send = async () => { throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' }); };
      expect(await claimVisit('p-1', PROCESS_ID, BOUND, NOW, { send, table: 'profiles' })).toBe('refused');
      warn.mockRestore();
    });
  });
});

describe('the typed creator carries no visit', () => {
  it('records nothing on the person and seeds nothing from a visit', () => {
    const src = readFileSync(join(__dirname, '..', '..', 'lambda', 'src', 'typed-conversation-from-event.ts'), 'utf8');
    expect(src).not.toMatch(/recordVisit|visitOf|visitSeed|seedChannelContext/);
  });

  it('IAM: the typed creator holds no grant on the person\'s record', () => {
    const src = readFileSync(join(__dirname, '..', '..', 'lib', 'stacks', 'assistant-profile-stack.ts'), 'utf8');
    expect(src).not.toContain('RecordAndReadAPersonsVisit');
  });
});
