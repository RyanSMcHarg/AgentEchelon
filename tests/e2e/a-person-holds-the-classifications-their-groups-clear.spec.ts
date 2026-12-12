/**
 * A PERSON HOLDS THE CLASSIFICATIONS THEIR GROUPS CLEAR, AND EACH SESSION ACTS IN ONE (ADR-073).
 *
 * A person in two groups whose classifications neither nests in the other holds both. The exchange vends their default
 * session at one of them, and a request naming a conversation of the other is vended at that conversation's classification.
 * Each session reaches its own classification's conversations and is refused the other's by IAM: the person's reach is the
 * union, and no single credential carries it. Leaving the second group takes it away at the next sign-in.
 *
 * Everything here runs against the deployed stacks, signed as the person: the exchange through the Person API, the
 * conversation through `create-conversation`, and each send through Amazon Chime SDK with the credential vended for it.
 * The second classification is chosen from the deployment's own registry, so the spec runs on any deployment that declares
 * two such classifications with groups in the test pool.
 */
import { test, expect } from './helpers/fixtures';
import { getTestCredentials, hasTestCredentials, type TestUser } from './helpers/test-credentials';
import { idTokenFor } from './helpers/person';
import { exchange, type VendedCredentials } from './helpers/admin-api';
import { PERSON_API_URL, personUrl } from './helpers/api-urls';
import { postAs, archive, sendWithCredential } from './helpers/person-session';
import { awsv, awsOrNull } from './helpers/aws';
import { SSM_ROOT } from './helpers/stack-prefix';
import { guardBackendErrors } from './helpers/turn-guards';
import { registryRowFromValue, type ClassificationRegistryRow } from '../../backend/lib/config/profiles';

guardBackendErrors('a-person-holds-the-classifications-their-groups-clear');

const HOME = 'premium';

function claimsOf(idToken: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(idToken.split('.')[1], 'base64').toString('utf8'));
}

/** Every classification row the deployment's registry holds. */
function registryRows(): ClassificationRegistryRow[] {
  const out = awsv(['ssm', 'get-parameters-by-path', '--path', `${SSM_ROOT}/registry/classification`, '--recursive']);
  return ((out?.Parameters ?? []) as Array<{ Value: string }>).map((p) => registryRowFromValue(p.Value));
}

interface Second { value: string; group: string; model: string }

/**
 * A declared classification beside `premium` that neither grants the other, cleared by a group of its own in the test pool:
 * a person holding both holds two classifications no one session carries.
 */
function secondClassification(poolId: string): Second | undefined {
  const rows = registryRows();
  const home = rows.find((r) => r.classification.value === HOME);
  if (!home) return undefined;
  for (const row of rows) {
    const c = row.classification as { value: string; grants: string[]; adminPlane?: boolean; models?: { default?: string; selected?: string[] } };
    if (c.value === HOME || c.adminPlane || c.value === 'admin') continue;
    if (c.grants.includes(HOME) || home.classification.grants.includes(c.value)) continue;
    const group = Object.entries(row.groupClearance ?? {}).find(([, v]) => v === c.value)?.[0];
    if (!group || !awsOrNull(`cognito-idp get-group --user-pool-id ${poolId} --group-name ${group}`)) continue;
    const model = c.models?.default ?? c.models?.selected?.[0];
    if (!model) continue;
    return { value: c.value, group, model };
  }
  return undefined;
}

const runnable = !!PERSON_API_URL && hasTestCredentials();

test.describe('a person holds the classifications their groups clear', () => {
  test.skip(!runnable, 'Set VITE_PERSON_API_URL and provision the test users.');
  test.describe.configure({ mode: 'serial' });

  let person: TestUser;
  let poolId = '';
  let clientId = '';
  let username = '';
  let second: Second;
  let addedToGroup = false;
  const opened: Array<{ token: () => string; channelArn: string }> = [];

  const signIn = () => idTokenFor(person.email, person.password, clientId);
  const cognito = (args: string[]) => awsv(['cognito-idp', ...args, '--user-pool-id', poolId]);

  test.beforeAll(async () => {
    const creds = await getTestCredentials();
    person = creds.secondPremiumUser ?? creds.premiumUser;
    poolId = creds.cognitoUserPoolId;
    clientId = creds.cognitoClientId;
    username = String(claimsOf(signIn())['cognito:username']);
    const found = secondClassification(poolId);
    expect(found, `the deployment declares no classification beside ${HOME} that neither grants the other with a group in the test pool`).toBeTruthy();
    second = found!;
    const groups = ((cognito(['admin-list-groups-for-user', '--username', username])?.Groups ?? []) as Array<{ GroupName: string }>).map((g) => g.GroupName);
    if (!groups.includes(second.group)) {
      cognito(['admin-add-user-to-group', '--group-name', second.group, '--username', username]);
      addedToGroup = true;
    }
  });

  test.afterAll(async () => {
    // DELETED, NOT ARCHIVED: the last test takes the second classification away while the person is still a member, which the
    // membership audit rightly reports on every sweep for as long as the conversation exists. A probe leaves nothing to report.
    const serviceAdmin = String(awsOrNull(`ssm get-parameter --name ${SSM_ROOT}/app-instance-admin-arn --query Parameter.Value`) ?? '');
    for (const c of opened) {
      let deleted = false;
      if (serviceAdmin) {
        try { awsv(['chime-sdk-messaging', 'delete-channel', '--channel-arn', c.channelArn, '--chime-bearer', serviceAdmin]); deleted = true; } catch { /* reported below */ }
      }
      if (!deleted) {
        console.warn(`[cleanup] could not delete ${c.channelArn}; archiving it, and the membership audit will report its member`);
        await archive(c.token(), c.channelArn).catch(() => undefined);
      }
    }
    if (addedToGroup) cognito(['admin-remove-user-from-group', '--group-name', second.group, '--username', username]);
  });

  const open = async (token: string, classification: string, model: string): Promise<string> => {
    const created = await postAs(token, personUrl('/create-conversation'), {
      title: `holds ${classification} ${Date.now()}`, modelId: model, modelTier: classification,
    });
    expect(created.status, `create at ${classification}: ${JSON.stringify(created.body).slice(0, 300)}`).toBe(200);
    const channelArn = String(created.body?.conversation?.conversationArn || '');
    expect(channelArn).toContain('/channel/');
    opened.push({ token: signIn, channelArn });
    return channelArn;
  };

  const vend = async (token: string, body: unknown): Promise<{ classification: string; userArn: string; creds: VendedCredentials }> => {
    const answer = await exchange(token, body);
    expect(answer.status, `the exchange vends: ${JSON.stringify(answer.body).slice(0, 300)}`).toBe(200);
    const vended = answer.body;
    return { classification: vended.tier, userArn: vended.userArn, creds: vended.credentials };
  };

  test('each session acts in one held classification, and IAM refuses it the other', async () => {
    const token = signIn();
    const homeArn = await open(token, HOME, 'sonnet');
    const secondArn = await open(token, second.value, second.model);

    const atHome = await vend(token, { channelArn: homeArn });
    const atSecond = await vend(token, { channelArn: secondArn });
    expect(atHome.classification, 'a conversation of the home classification is acted in at it').toBe(HOME);
    expect(atSecond.classification, 'a conversation of the second held classification is acted in at it').toBe(second.value);
    expect(atSecond.userArn, 'both sessions bear the same person').toBe(atHome.userArn);

    expect(sendWithCredential(atHome.creds, homeArn, atHome.userArn, 'home session, home conversation').ok).toBe(true);
    expect(sendWithCredential(atSecond.creds, secondArn, atSecond.userArn, 'second session, second conversation').ok).toBe(true);

    const crossed = sendWithCredential(atHome.creds, secondArn, atHome.userArn, 'home session, second conversation');
    expect(crossed.ok, 'the home session is refused a conversation of the other classification').toBe(false);
    expect(crossed.error).toMatch(/AccessDenied|not authorized|Forbidden/i);
    const crossedBack = sendWithCredential(atSecond.creds, homeArn, atSecond.userArn, 'second session, home conversation');
    expect(crossedBack.ok, 'the second session is refused a conversation of the home classification').toBe(false);
  });

  test('the default session is one held classification, never a union of both', async () => {
    const atDefault = await vend(signIn(), {});
    expect([HOME, second.value]).toContain(atDefault.classification);
  });

  test('leaving the group takes the second classification away at the next sign-in', async () => {
    test.skip(!addedToGroup, 'the person was already in the group before the run; it is left as found');
    const secondArn = opened[1]?.channelArn;
    cognito(['admin-remove-user-from-group', '--group-name', second.group, '--username', username]);
    addedToGroup = false;

    const token = signIn();
    const after = await vend(token, { channelArn: secondArn });
    expect(after.classification, 'a conversation the person no longer holds is not vended at its classification').not.toBe(second.value);
    expect(sendWithCredential(after.creds, secondArn, after.userArn, 'after leaving').ok).toBe(false);
  });
});
