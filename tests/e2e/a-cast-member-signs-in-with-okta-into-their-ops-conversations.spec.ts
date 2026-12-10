/**
 * A CAST MEMBER SIGNS IN WITH OKTA INTO THEIR OPS CONVERSATIONS (demo/portable-assistants/integrated/PLAN.md Phase 0, "Done when";
 * README "Phase 0: one Okta sign-in for the cast"; IDENTITY-PROVIDER-GUIDE "Groups from your provider", Steps 1 to 4 and "What an
 * unmapped group reaches"; SPEC-CREDENTIAL-EXCHANGE section 4b, "A person's groups"), against a deployment with the integrated
 * edition's `okta` issuer entry (`INTEGRATED_OKTA_ISSUER`, `deployment-config.ts`) pointed at the owner's Okta org, the cast, Okta's own
 * people signing in through Okta alone, and the edition's own service team conversations in place (PLAN.md section 5.2).
 *
 * `a-providers-groups-give-the-access-the-guide-describes.spec.ts` proves the guide's steps against a fixture provider signed in to
 * with a password at the provider's API. What only a real Okta org and its hosted page prove:
 *  - a cast member presses "Sign in with Okta" in the chat app, signs in on Okta's own hosted page (driven by Playwright as a person
 *    drives it), comes back through the app's `/callback`, and the credential exchange the app then makes with Okta's ID token vends
 *    a session at the classification the person's Okta group maps to (`premium` for every `Stratum-` group): the exchange's own
 *    answer, as the service gave it to the page;
 *  - that person is the one their attached subject names: a member, read from the Amazon Chime SDK as themselves, of the service
 *    team's standing conversation (`team-integrated-checkout-team-premium`), whose membership comes from their Okta groups, and the chat app
 *    shows that conversation by the name the service holds for it;
 *  - DENY: an Okta user whose only group is one the entry does not map is vended nothing: the exchange answers 403 with the
 *    guide's own refusal ("no credential is configured for this combination of groups") and carries no credentials.
 *
 * ALL LIVE, NOTHING FIXTURED: both sign-ins go through Okta. **UNPROVEN, awaiting the Okta org.** GATED: OKTA_E2E=1, with the cast
 * member's Okta sign-in (OKTA_CAST_USERNAME and OKTA_CAST_PASSWORD, or the test secret's `integratedEdition.okta.castMember`) and the
 * unmapped user's (OKTA_UNMAPPED_USERNAME and OKTA_UNMAPPED_PASSWORD, or `integratedEdition.okta.unmappedUser`). Each user's Okta
 * sign-in policy asks for the password alone. OKTA_CAST_CLASSIFICATION names the classification the cast member's group maps to
 * where a deployment changed the map (default `premium`); OKTA_BUTTON_NAME the button, where the entry's `displayName` differs.
 *
 * **Coverage:** `e2e/a-cast-member-signs-in-with-okta-into-their-ops-conversations.spec.ts`
 */
import { test, expect } from './helpers/fixtures';
import { allowConsoleError, guardBackendErrors, guardConsoleErrors } from './helpers/turn-guards';
import { exchange } from './helpers/admin-api';
import { PERSON_API_URL } from './helpers/api-urls';
import { idTokenOf } from './helpers/agent-helpers';
import { conversationName, integratedSecret, isMemberOf, oktaSignInFrom, signInWithOkta, teamConversationOf, vendedClassification } from './helpers/integrated-edition';
import type { ProviderSignIn } from './helpers/test-credentials';

guardBackendErrors('a-cast-member-signs-in-with-okta-into-their-ops-conversations');
guardConsoleErrors();

const RUN = process.env.OKTA_E2E === '1';
const CLASSIFICATION = process.env.OKTA_CAST_CLASSIFICATION || 'premium';
/** The refusal the exchange answers a person whose groups the entry does not map (`credential-exchange.ts`; the guide quotes it). */
const UNMAPPED_REFUSAL = 'no credential is configured for this combination of groups';
const escaped = (s: string) => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

test.describe.serial('a cast member signs in with Okta into their ops conversations', () => {
  let cast: ProviderSignIn | undefined;
  let unmapped: ProviderSignIn | undefined;

  test.beforeAll(async () => {
    test.skip(!RUN, 'OKTA_E2E=1 runs it, once the integrated edition\'s okta issuer entry names the owner\'s Okta org');
    test.skip(!PERSON_API_URL, 'VITE_PERSON_API_URL is not set: there is no PersonApi to exchange at');
    const secret = await integratedSecret();
    cast = oktaSignInFrom('OKTA_CAST', secret.okta?.castMember);
    unmapped = oktaSignInFrom('OKTA_UNMAPPED', secret.okta?.unmappedUser);
  });

  test('a cast member signs in on Okta\'s page, is vended their mapped classification, and sees the team\'s conversation', async ({ page }) => {
    test.setTimeout(240_000);
    test.skip(!cast, 'OKTA_CAST_USERNAME and OKTA_CAST_PASSWORD (or integratedEdition.okta.castMember in the test secret) name a cast member in a Stratum- group');
    const signedIn = await signInWithOkta(page, cast!);
    // OKTA'S OWN PAGE IS NOT THE APP'S: anything its script logs is Okta's, scoped to its origin alone.
    allowConsoleError(escaped(signedIn.oktaOrigin));
    expect(signedIn.status, `the exchange refused the cast member: ${JSON.stringify(signedIn.body).slice(0, 300)}`).toBe(200);
    expect(vendedClassification(signedIn.body), 'vended at the classification the person\'s Okta group maps to').toBe(CLASSIFICATION);
    expect(signedIn.body.credentials, 'the exchange vended credentials').toBeTruthy();
    const personArn = String(signedIn.body.userArn ?? '');
    expect(personArn, 'the exchange named an AppInstanceUser').toContain('/user/');

    // THE TOKEN THE APP HOLDS IS OKTA'S, AND THE EXCHANGE NAMES THE SAME PERSON FOR IT EVERY TIME.
    await page.waitForSelector('.app-header', { timeout: 60_000 });
    const idToken = await idTokenOf(page);
    expect(idToken, 'the app holds the ID token Okta issued').toBeTruthy();
    const again = await exchange(idToken, {});
    expect(again.status).toBe(200);
    expect(again.body.userArn, 'the same subject is the same person').toBe(personArn);

    // THEIR OPS CONVERSATION, FROM THEIR OKTA GROUPS: a member of the service team's standing conversation, read as themselves.
    const team = teamConversationOf(personArn);
    expect(isMemberOf(team, personArn), 'the cast member is a member of the service team\'s conversation').toBe(true);
    const name = conversationName(team, personArn);
    expect(name, 'the team conversation has a name').toBeTruthy();
    await expect(page.getByText(name, { exact: true }).first(), 'the chat app shows the team conversation').toBeVisible({ timeout: 60_000 });
  });

  test('DENY: an Okta user whose only group is unmapped is vended nothing', async ({ page }) => {
    test.setTimeout(240_000);
    test.skip(!unmapped, 'OKTA_UNMAPPED_USERNAME and OKTA_UNMAPPED_PASSWORD (or integratedEdition.okta.unmappedUser in the test secret) name an Okta user in no mapped group');
    // THE REFUSAL IS THE TEST: the app reports the refused exchange in its console, and Okta's page logs as Okta's.
    allowConsoleError(/exchange-credentials/);
    const refused = await signInWithOkta(page, unmapped!);
    allowConsoleError(escaped(refused.oktaOrigin));
    expect(refused.status, 'a person in no mapped group is refused').toBe(403);
    expect(refused.body.error).toBe(UNMAPPED_REFUSAL);
    expect(refused.body.credentials, 'and vended no credentials').toBeUndefined();
    expect(refused.body.userArn, 'and named as nobody').toBeUndefined();
  });
});
