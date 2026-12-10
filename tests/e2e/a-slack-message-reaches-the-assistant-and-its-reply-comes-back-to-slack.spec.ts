/**
 * A SLACK MESSAGE REACHES THE ASSISTANT, AND ITS REPLY COMES BACK TO SLACK (demo/portable-assistants/integrated/PLAN.md Phases 4a and
 * 4b; README setup step 3, "Slack"; DESIGN-CONNECTOR-PERSON-MESSAGES sections 4, 6.2 to 6.4 and 6.6; SPEC-CONNECTORS FR2, FR5 and
 * "Why an integration does not widen the access boundary"), against a deployment with the integrated edition's `slack` connector on
 * the owner's workspace, the service team's standing conversation bound to its existing private channel (`slack.channels`,
 * `conversationType: integrated-checkout-team`), and the people below linked to their Slack accounts.
 *
 * The unit suites prove each rule (`a-slack-delivery-is-posted-only-once-its-signature-verifies`, `the-person-vend-bears-only-the-
 * person-its-evidence-names`, `a-surface-message-from-an-unlinked-account-posts-nothing`, `a-surface-member-who-is-not-a-conversation-
 * member-receives-nothing`, `a-surface-binding-holds-only-while-its-account-and-member-do`). What only a deployment and Slack prove,
 * each read from Slack's Web API and from the deployment's own record, never from a page:
 *  - THE BINDING: the channel's own watch (`watch#slack#premium#<connector>#<team>#<channel>`) names the team conversation, and the
 *    conversation's row lists the channel among its `surfaces`;
 *  - IN: a message the member posts in the channel with their own Slack user token (`chat.postMessage`), addressed to the assistant
 *    with Slack's own mention markup for the assistant's app (`<@U...>`, its bot user, what Slack's composer writes for a mention
 *    typed in its UI), lands in the AgentEchelon conversation as the member's own message (its sender the member's AppInstanceUser,
 *    posted on a session vended for that one message), its mention said as the conversation's own address of that assistant by its
 *    id, `@<the assistant's name in the room|its AppInstanceBot id>`;
 *  - THE TURN: the assistant answers it in the conversation, and the answer has its turn's analytics record;
 *  - OUT: the mirror recorded the answer's Slack copy (`surface-ref#<connector>#<message id>`), and that copy is in the channel's
 *    history (`conversations.history`), posted by an app and carrying the answer's words; where the answer addresses the member by
 *    id (`@<Name|their AppInstanceUser id>`), Slack shows their linked account's own mention (`<@U...>`), and no address token is
 *    left as text; the member's own message is not mirrored back to the channel it came from;
 *  - DENY: a second linked member, admitted to the conversation for the run and invited into the channel by the mirror while
 *    admitted, is de-cleared (`/users/tier`, a clearance that does not reach `premium`); on the next message the mirror removes their
 *    Slack account from the channel, and that message's copy is not readable with their token.
 *
 * ALL LIVE: every Slack call is the Web API's documented method with a real user token. **UNPROVEN, awaiting the Slack workspace.**
 * GATED: SLACK_E2E=1, with SLACK_CHANNEL_ID (the team conversation's private channel), SLACK_MEMBER_ARN (the AppInstanceUser ARN of
 * a linked member of the team conversation, the ops lead the integrated cast names) and their user token (SLACK_MEMBER_USER_TOKEN,
 * or the test secret's `integratedEdition.slack.memberUserToken`: scopes `chat:write`, `groups:history`, `groups:read`). The DENY
 * also needs the test secret's `opsEngineerUser` and `testAdmin`, the engineer's Slack account linked and their user token
 * (SLACK_DENIED_MEMBER_USER_TOKEN or `integratedEdition.slack.deniedMemberUserToken`: `groups:history`, `groups:read`).
 * SLACK_ASSISTANT_NAME picks the assistant addressed where the room holds several (default: the first in its roster), and
 * SLACK_ASSISTANT_BOT_USER_ID (or the test secret's `integratedEdition.slack.assistantBotUserId`) is the Slack user id (`U...`) of
 * that assistant's own app's bot user, as `auth.test` answers with that app's bot token. A Slack app
 * built for the demo is internal to its workspace, so `conversations.history` is not held to the one-request-a-minute limit Slack
 * sets for commercially distributed apps.
 *
 * **Coverage:** `e2e/a-slack-message-reaches-the-assistant-and-its-reply-comes-back-to-slack.spec.ts`
 */
import { test, expect, declareWait } from './helpers/fixtures';
import { guardBackendErrors } from './helpers/turn-guards';
import { getAdminUser, getOpsEngineerUser, getTestCredentials, hasTestCredentials, missingUserReason, type TestUser } from './helpers/test-credentials';
import { exchange } from './helpers/admin-api';
import { ADMIN_API_URL, adminUrl } from './helpers/api-urls';
import { idTokenFor, personArnOf } from './helpers/person';
import { signedAdminContext, type SignedAdminContext } from './helpers/signed-analytics';
import { assistantsIn, messageRowsVisibleTo, type VisibleMessage } from './helpers/third-party-view';
import { looksLikeTaskPlaceholder } from './helpers/agent-helpers';
import { turnAnalyticsRecord } from './helpers/turn-analytics-record';
import { joinMembershipGroup } from './helpers/team-group';
import {
  SLACK_CONNECTOR, contextRow, conversationBoundTo, integratedSecret, isMemberOf, sleep, slackApi, slackCopyOf, slackMembers, slackMessageAt, slackPlain, slackSelf,
} from './helpers/integrated-edition';
import { CLEARANCE_RECHECK_SECONDS } from '../../backend/lambda/src/lib/conversation-access';
import { INTEGRATED_SERVICE_TEAM as SERVICE_TEAM } from '../../demo/portable-assistants/service-team';

guardBackendErrors('a-slack-message-reaches-the-assistant-and-its-reply-comes-back-to-slack');

const RUN = process.env.SLACK_E2E === '1';
const CHANNEL = process.env.SLACK_CHANNEL_ID || '';
const MEMBER = process.env.SLACK_MEMBER_ARN || '';
/** The re-evaluation after a clearance change is an asynchronous invoke; this is what it may add to the recheck window. */
const REEVAL_ALLOWANCE_S = 30;

/** The words a reader would match an answer by: its first few runs of letters and digits, markup aside. */
const wordsOf = (text: string, n = 6): string[] => (text.replace(/<!--[\s\S]*?-->/g, '').match(/[\p{L}\p{N}]{4,}/gu) ?? []).slice(0, n);

test.describe.serial('a Slack message reaches the assistant, and its reply comes back to Slack', () => {
  let memberToken = '';
  let deniedToken = '';
  let assistantBotUser = '';
  let teamId = '';
  let memberSlackUser = '';
  let room = '';

  test.beforeAll(async () => {
    test.skip(!RUN, 'SLACK_E2E=1 runs it, once the integrated edition\'s slack connector is deployed on the owner\'s workspace');
    test.skip(!CHANNEL || !MEMBER, 'SLACK_CHANNEL_ID and SLACK_MEMBER_ARN name the team conversation\'s channel and a linked member of it');
    const secret = await integratedSecret();
    memberToken = process.env.SLACK_MEMBER_USER_TOKEN || secret.slack?.memberUserToken || '';
    deniedToken = process.env.SLACK_DENIED_MEMBER_USER_TOKEN || secret.slack?.deniedMemberUserToken || '';
    test.skip(!memberToken, 'SLACK_MEMBER_USER_TOKEN (or integratedEdition.slack.memberUserToken in the test secret) is the member\'s Slack user token');
    assistantBotUser = process.env.SLACK_ASSISTANT_BOT_USER_ID || secret.slack?.assistantBotUserId || '';
    test.skip(!/^[UW][A-Z0-9]{2,31}$/.test(assistantBotUser), 'SLACK_ASSISTANT_BOT_USER_ID (or integratedEdition.slack.assistantBotUserId in the test secret) is the addressed assistant\'s app\'s bot user id');
    ({ teamId, userId: memberSlackUser } = await slackSelf(memberToken));
  });

  /**
   * POST AS THE MEMBER, ADDRESSED TO THE ASSISTANT, and wait for both halves in the conversation: the member's own message carrying
   * `nonce`, and the assistant's finished answer after it. The mention is Slack's own markup for the assistant's app's bot user
   * (`<@U...>`), the form a mention typed in Slack's UI arrives in, which the vend says as `@<the assistant's name in the room|its id>`.
   */
  async function askFromSlack(nonce: string): Promise<{ ts: string; name: string; id: string; asked?: VisibleMessage; answer?: VisibleMessage }> {
    const roster = assistantsIn(room, MEMBER);
    const assistant = roster.find((a) => a.name === process.env.SLACK_ASSISTANT_NAME) ?? roster[0];
    expect(assistant?.name, 'the team conversation has an assistant to address').toBeTruthy();
    const posted = await slackApi(memberToken, 'chat.postMessage', { channel: CHANNEL, text: `<@${assistantBotUser}> In one sentence, what does the ${SERVICE_TEAM.service} team own? (${nonce})` });
    expect(posted.ok, `chat.postMessage: ${posted.error}`).toBe(true);
    declareWait('Slack\'s delivery, the vend\'s post and the assistant\'s answer', Date.now() + 240_000);
    let asked: VisibleMessage | undefined;
    let answer: VisibleMessage | undefined;
    for (let i = 0; i < 48 && !answer; i += 1) {
      await sleep(5_000);
      const rows = messageRowsVisibleTo(room, MEMBER);
      asked = rows.find((m) => m.senderArn === MEMBER && m.content.includes(nonce));
      if (!asked) continue;
      answer = rows.find((m) => m.senderArn === assistant!.arn && Date.parse(m.createdAt) >= Date.parse(asked!.createdAt)
        && m.content.trim().length > 0 && !looksLikeTaskPlaceholder(m.content));
    }
    return { ts: String(posted.ts), name: assistant!.name, id: assistant!.arn.split('/').pop()!, asked, answer };
  }

  test('the channel is bound to the team conversation, through its own watch and the conversation\'s row', async () => {
    room = conversationBoundTo(teamId, CHANNEL);
    expect(room, 'the channel\'s watch names a conversation at the connector\'s classification').toBeTruthy();
    expect(room.endsWith(`-${SERVICE_TEAM.teamType}-${SERVICE_TEAM.classification}`), 'the bound conversation is the service team\'s standing one').toBe(true);
    expect(contextRow(room)?.surfaces ?? [], 'the conversation lists the channel among its surfaces').toContain(`${SLACK_CONNECTOR}#${teamId}#${CHANNEL}`);
    expect(isMemberOf(room, MEMBER), 'SLACK_MEMBER_ARN is a member of the team conversation').toBe(true);
  });

  test('a message posted in Slack reaches the assistant as the member\'s own, and the answer is mirrored back into the channel', async () => {
    test.setTimeout(360_000);
    expect(room).toBeTruthy();
    const nonce = `ae-e2e-${Date.now().toString(36)}`;
    const { ts, name, id, asked, answer } = await askFromSlack(nonce);

    // IN: the member's own message, posted as the member, in the bound conversation, its Slack mention said as the conversation's
    // own address of the assistant by its id.
    expect(asked, 'the Slack message landed in the conversation as the member\'s own').toBeTruthy();
    expect(asked!.content.startsWith(`@<${name}|${id}> `), `the Slack mention is said as @<${name}|${id}> (got "${asked!.content.slice(0, 80)}")`).toBe(true);
    expect(asked!.content, 'no Slack mention markup reaches the conversation').not.toContain(`<@${assistantBotUser}`);
    // THE MEMBER'S MESSAGE IS NOT MIRRORED BACK to the channel it came from: the mirror reads the vend's grant record, not Metadata.
    expect(slackCopyOf(asked!.messageId), 'the member\'s own message is not mirrored back').toBeUndefined();

    // THE TURN: the assistant answered it, and the answer is a measured turn of this conversation.
    expect(answer, 'the assistant answered the message from Slack').toBeTruthy();
    const record = await turnAnalyticsRecord(answer!.messageId, 120_000);
    expect(record?.channelArn, 'the answer has its turn\'s analytics record, in this conversation').toBe(room);

    // OUT: the mirror's record of the answer's Slack copy, and that copy in the channel's history, posted by an app.
    let copy = slackCopyOf(answer!.messageId);
    for (let i = 0; i < 12 && !copy; i += 1) { await sleep(5_000); copy = slackCopyOf(answer!.messageId); }
    expect(copy, 'the mirror recorded the answer\'s Slack copy').toBeTruthy();
    expect(copy!.channel || CHANNEL).toBe(CHANNEL);
    expect(Number(copy!.ts), 'the answer was said in Slack after the question').toBeGreaterThan(Number(ts));
    const { message, error } = await slackMessageAt(memberToken, CHANNEL, copy!.ts);
    expect(error, 'the member reads the channel').toBeUndefined();
    expect(message, 'the answer\'s copy is in the channel\'s history').toBeTruthy();
    expect(message!.bot_id ?? message!.app_id, 'posted by an app, not by a person').toBeTruthy();
    const said = slackPlain(String(message!.text ?? '') + JSON.stringify(message!.blocks ?? []));
    for (const word of wordsOf(answer!.content)) expect(said, `the copy carries the answer's words ("${word}")`).toContain(word);
    // AN ADDRESS BY ID IS SLACK'S OWN MENTION: where the answer addresses the member, Slack shows their linked account's mention; no
    // address token is left as text in the copy.
    const raw = String(message!.text ?? '');
    if (answer!.content.includes(`|${MEMBER.split('/').pop()}>`)) expect(raw, 'the answer\'s address of the member is their Slack mention').toContain(`<@${memberSlackUser}>`);
    expect(raw, 'no address token is left as text in the Slack copy').not.toMatch(/@&lt;[^\n]*?\|[^\n]*?&gt;/);
  });

  test('DENY: a member no longer admitted is removed from the channel and receives no mirrored copy', async () => {
    test.setTimeout(900_000);
    test.skip(!deniedToken, 'SLACK_DENIED_MEMBER_USER_TOKEN (or integratedEdition.slack.deniedMemberUserToken in the test secret) is the second member\'s Slack user token');
    test.skip(!ADMIN_API_URL, 'VITE_ADMIN_API_URL is needed to change a clearance');
    test.skip(!hasTestCredentials(), 'test credentials are not available');
    const creds = await getTestCredentials();
    const adminUser = await getAdminUser();
    const engineer: TestUser | null = await getOpsEngineerUser();
    test.skip(!adminUser?.password, missingUserReason('testAdmin'));
    test.skip(!engineer?.password, missingUserReason('opsEngineerUser'));
    const engineerArn = await personArnOf(engineer!);
    const deniedSlackUser = (await slackSelf(deniedToken)).userId;
    const admin: SignedAdminContext = signedAdminContext(idTokenFor(adminUser.email, adminUser.password, creds.cognitoClientId));
    // ADMITTED FOR THE RUN: in the team's membership group, which a person takes up at their next exchange.
    const leaveGroup = joinMembershipGroup(SERVICE_TEAM.teamType, engineer!.email, creds.cognitoUserPoolId);
    try {
      expect((await exchange(idTokenFor(engineer!.email, engineer!.password, creds.cognitoClientId), {})).status, 'the engineer is vended a session').toBe(200);
      for (let i = 0; i < 24 && !isMemberOf(room, engineerArn); i += 1) await sleep(5_000);
      expect(isMemberOf(room, engineerArn), 'the engineer is a member of the team conversation while admitted').toBe(true);

      // THE CONTROL: while admitted, the next message's mirror invites the engineer's linked account into the channel.
      await askFromSlack(`ae-e2e-in-${Date.now().toString(36)}`);
      let inChannel = (await slackMembers(memberToken, CHANNEL)).members.includes(deniedSlackUser);
      for (let i = 0; i < 12 && !inChannel; i += 1) { await sleep(5_000); inChannel = (await slackMembers(memberToken, CHANNEL)).members.includes(deniedSlackUser); }
      expect(inChannel, 'an admitted, linked member is in the channel, so the refusal below proves something').toBe(true);

      // DE-CLEARED: a clearance that does not reach the conversation's classification, read live once the recheck window passes.
      expect((await admin.post(adminUrl('user-management', '/users/tier'), { data: { username: engineer!.email, tier: 'basic' } })).status).toBe(200);
      declareWait('the clearance recheck window after a downgrade', Date.now() + (CLEARANCE_RECHECK_SECONDS + REEVAL_ALLOWANCE_S) * 1000);
      await sleep((CLEARANCE_RECHECK_SECONDS + REEVAL_ALLOWANCE_S) * 1000);

      const { answer } = await askFromSlack(`ae-e2e-out-${Date.now().toString(36)}`);
      expect(answer, 'the room is still answered').toBeTruthy();
      let copy = slackCopyOf(answer!.messageId);
      for (let i = 0; i < 12 && !copy; i += 1) { await sleep(5_000); copy = slackCopyOf(answer!.messageId); }
      expect(copy, 'the answer was mirrored to the channel').toBeTruthy();
      expect((await slackMembers(memberToken, CHANNEL)).members, 'the de-cleared member\'s account was removed from the channel').not.toContain(deniedSlackUser);
      const seen = await slackMessageAt(deniedToken, CHANNEL, copy!.ts);
      expect(seen.message, `the de-cleared member received no copy (Slack: ${seen.error ?? 'readable'})`).toBeUndefined();
    } finally {
      await admin.post(adminUrl('user-management', '/users/tier'), { data: { username: engineer!.email, tier: 'premium' } }).catch(() => undefined);
      try { leaveGroup(); } catch { /* left for reset */ }
      await admin.dispose();
    }
  });
});
