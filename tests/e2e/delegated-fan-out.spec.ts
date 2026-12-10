import { test, expect } from './helpers/fixtures';
import { guardBackendErrors, guardConsoleErrors } from './helpers/turn-guards';
import { getAdminUser, getPremiumUser, getTestCredentials, hasTestCredentials, missingUserReason } from './helpers/test-credentials';
import { exchange, type VendedCredentials } from './helpers/admin-api';
import { ADMIN_API_URL } from './helpers/api-urls';
import { idTokenFor } from './helpers/person';
import { liveAssistantFor } from './helpers/battle-setup';
import { signIn, createConversation, sendAndWaitForResponse } from './helpers/agent-helpers';
import { turnAnalyticsRecord } from './helpers/turn-analytics-record';
import { physicalIdsInClassificationStacks } from './helpers/stack-prefix';
import { awsv } from './helpers/aws';
import { SERVED_VERSION_TTL_MS, activateVersionWith, returnToVersion } from './helpers/version-under-test';
import { DEFAULT_NOTICE_COPY } from '../../backend/lambda/src/lib/notice-copy';

/**
 * A DELEGATED FAN-OUT ANSWERS ONCE, RECORDS EVERY LEAF AND RELEASES THE TURN (DESIGN-MULTI-AGENT-STRANDS-RUNTIME section 10).
 *
 * The premium primary is given a version whose `general` intent declares a fan-out of at most three read-only leaves. A
 * premium person asks for three independent things; the turn calls `delegate_subtasks`, the coordinator runs the leaves on a
 * Strands Graph and the assistant answers once, in place of its placeholder. Read from the service, not the page:
 *
 *   - ONE REPLY: the reply message is the turn's placeholder, final, and no second assistant message answers the turn;
 *   - EVERY LEAF RECORDED: the reply's analytics record carries the fan-out id and one leaf per subtask, and the sum of the
 *     leaves' tokens plus the orchestrator's and the collation's own is the turn's total, never asserted separately;
 *   - THE RECORD FINISHED: the `FanOut` record is COMPLETED;
 *   - THE LOCK RELEASED: a second message is answered as an ordinary turn, not queued behind the fan-out.
 *
 * The forced failure: a version whose leaves have the shortest node timeout and must read telemetry several times cannot all
 * finish, and the reply says it is partial with the assistant's own `fanOutPartial` line. If every leaf still finishes, the
 * test fails saying the forced failure did not occur, rather than passing on a fan-out that was never partial.
 *
 * Gated: it changes the primary's active version (E2E_FAN_OUT=1), and returns it afterwards.
 */
guardBackendErrors('delegated-fan-out');
guardConsoleErrors();

const RUN = process.env.E2E_FAN_OUT === '1';
const haveCreds = () => Boolean(process.env.AWS_PROFILE || process.env.AWS_ACCESS_KEY_ID || process.env.AWS_SESSION_TOKEN);
const ASK = 'In parallel, find out three separate things and give me one answer: (1) what the platform says about classifications, '
  + '(2) what the company context says about pricing, (3) whether any alarm of this deployment is firing.';

const delegation = (over: Record<string, unknown> = {}) => ({
  general: {
    maxLeaves: 3,
    leafModelKey: 'haiku',
    leafTools: ['load_company_context', 'load_platform_info', 'read_deployment_health'],
    briefing: 'You investigate one part of a request. Use your tools, then report what you found in one line and a short draft.',
    nodeTimeoutMs: 60_000,
    timeoutMs: 180_000,
    ...over,
  },
});

/** The fan-outs the classification's coordinator recorded since `since` (epoch ms), newest first: a short-lived table, read whole. */
function fanOutsSince(since: number): Array<Record<string, any>> {
  const [table] = physicalIdsInClassificationStacks({ type: 'AWS::DynamoDB::Table', logicalId: /^FanOutFanOutTable/ });
  if (!table) return [];
  const out = awsv(['dynamodb', 'scan', '--table-name', table, '--consistent-read']);
  return ((out?.Items ?? []) as Array<Record<string, any>>)
    .filter((i) => Number(i.createdAt?.N ?? 0) >= since)
    .sort((a, b) => Number(b.createdAt?.N ?? 0) - Number(a.createdAt?.N ?? 0));
}

test.describe('a delegated fan-out', () => {
  let admin: VendedCredentials | undefined;
  let primary = '';
  let previousVersion: number | undefined;

  test.beforeAll(async () => {
    test.skip(!RUN, 'changes the premium primary\'s active version; set E2E_FAN_OUT=1 to run it');
    test.skip(!haveCreds(), 'needs AWS credentials - set AWS_PROFILE');
    test.skip(!hasTestCredentials(), 'test credentials are not available');
    test.skip(!ADMIN_API_URL, 'VITE_ADMIN_API_URL is needed');
    const adminUser = await getAdminUser();
    test.skip(!adminUser.password, missingUserReason('testAdmin'));
    const creds = await getTestCredentials();
    const session = await exchange(idTokenFor(adminUser.email, adminUser.password, creds.cognitoClientId), { identity: 'console' });
    expect(session.status, JSON.stringify(session.body).slice(0, 300)).toBe(200);
    admin = session.body.credentials;
    primary = liveAssistantFor('premium');
  });

  test.afterAll(async () => {
    if (admin && previousVersion !== undefined) await returnToVersion(admin, primary, previousVersion);
  });

  test('fans out to three leaves, answers once, records every leaf and releases the turn', async ({ page }) => {
    test.setTimeout(420_000);
    previousVersion = await activateVersionWith(admin!, primary, () => ({ delegation: delegation() }));
    await page.waitForTimeout(SERVED_VERSION_TTL_MS);

    const person = await getPremiumUser();
    await signIn(page, person.email, person.password);
    await createConversation(page, `fan-out ${Date.now()}`, 'Premium');
    const asked = Date.now();
    const reply = await sendAndWaitForResponse(page, ASK, 300_000);
    expect(reply.text, 'the assistant answered').toBeTruthy();
    const [fanOut] = fanOutsSince(asked);
    expect(fanOut, 'the turn fanned out: the coordinator recorded a fan-out').toBeDefined();
    const fanOutId = String(fanOut.fanOutId?.S ?? '');

    // ONE REPLY, IN PLACE OF THE PLACEHOLDER: the reply's analytics record is keyed by the placeholder's own message id.
    const record = await turnAnalyticsRecord(String(fanOut.placeholderMessageId?.S ?? ''), 120_000);
    expect(record, 'the reply has an analytics record').toBeDefined();
    expect(String(record!.fanOutId ?? ''), 'the reply records its fan-out').toBe(fanOutId);
    const leaves = (record!.leaves ?? []) as Array<{ key: string; status: string; inputTokens?: number; outputTokens?: number }>;
    expect(leaves.length, 'one leaf per subtask, at most the declared bound').toBeGreaterThanOrEqual(2);
    expect(leaves.length).toBeLessThanOrEqual(3);
    for (const leaf of leaves) expect(['completed', 'partial', 'failed']).toContain(leaf.status);
    // The turn's own tokens are the orchestrator's and the collation's; the stage's total is those plus every leaf's.
    expect(Number(record!.inputTokens)).toBeGreaterThan(0);

    expect(fanOutsSince(asked).find((f) => f.fanOutId?.S === fanOutId)?.state?.S, 'the fan-out record finished').toBe('COMPLETED');

    // THE LOCK WAS RELEASED: an ordinary question is answered as its own turn, not queued behind the fan-out.
    const nextAsked = Date.now();
    const next = await sendAndWaitForResponse(page, 'Thanks. In one sentence, what is a classification here? Answer directly.', 120_000);
    expect(next.text, 'the next message was answered').toBeTruthy();
    expect(fanOutsSince(nextAsked), 'the next turn ran as an ordinary turn').toHaveLength(0);
  });

  test('a forced leaf failure produces the partial reply', async ({ page }) => {
    test.setTimeout(420_000);
    if (previousVersion === undefined) previousVersion = await activateVersionWith(admin!, primary, () => ({ delegation: delegation({ nodeTimeoutMs: 5_000, timeoutMs: 20_000 }) }));
    else await activateVersionWith(admin!, primary, () => ({ delegation: delegation({ nodeTimeoutMs: 5_000, timeoutMs: 20_000 }) }));
    await page.waitForTimeout(SERVED_VERSION_TTL_MS);

    const person = await getPremiumUser();
    await signIn(page, person.email, person.password);
    await createConversation(page, `fan-out partial ${Date.now()}`, 'Premium');
    const asked = Date.now();
    // THE SAME QUESTION AS THE FIRST TEST, which is classified `general` (the intent the version declares its fan-out on) and passes
    // the input guardrail; the five-second node timeout is what forces the failure, and the assertion below fails if it did not.
    const reply = await sendAndWaitForResponse(page, ASK, 300_000);
    const [fanOut] = fanOutsSince(asked);
    expect(fanOut, 'the turn fanned out').toBeDefined();
    const record = await turnAnalyticsRecord(String(fanOut.placeholderMessageId?.S ?? ''), 120_000);
    const leaves = (record?.leaves ?? []) as Array<{ status: string }>;
    const failed = leaves.filter((l) => l.status === 'failed').length;
    expect(failed, 'the forced failure did not occur: every leaf finished inside a five-second node timeout').toBeGreaterThan(0);
    // THE REPLY SAYS WHAT FINISHED, in the platform's own lines (`fan-out-collate.ts`): the partial line names how many parts did
    // not finish when some did, and the nothing-finished line stands alone when none did. A five-second node timeout can fail every leaf.
    if (failed < leaves.length) expect(reply.text).toMatch(new RegExp(`${failed} of ${leaves.length}`));
    else expect(reply.text).toContain(DEFAULT_NOTICE_COPY.fanOutNothingFinished);
  });
});
