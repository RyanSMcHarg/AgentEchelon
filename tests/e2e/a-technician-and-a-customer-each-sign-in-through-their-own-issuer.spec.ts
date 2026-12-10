/**
 * A TECHNICIAN AND A CUSTOMER EACH SIGN IN THROUGH THEIR OWN ISSUER (demo/field-service/PLAN.md Phase 0, "Done when"), against a
 * deployment with the demo's two issuer entries (`CUSTOMER_POOL_ISSUER`, `OKTA_ISSUER`, `demo/field-service/deployment-config.ts`)
 * pointed at the owner's customer pool and Okta org.
 *
 * The unit suites prove the registry's rules. What only a deployment proves:
 *  - the customer, created in the customer pool (`provision-test-users -- --cast field-service-demo --issuer customers`), signs in
 *    through that pool's own app client, and the credential exchange vends them `shared`, the one classification the issuer
 *    fixes, as the same person the cast recorded;
 *  - DENY: the customer cannot sign in through the deployment pool's client, and is refused a `field` conversation;
 *  - the dispatcher, in the deployment's own pool, signs in through it as before;
 *  - the technician presses "Sign in with Okta", signs in on Okta's own page, and the exchange vends them `field`, the
 *    classification their `FS-Technicians` group maps to; they land in the chat app;
 *  - DENY: the technician is refused a `premium` conversation, which their groups do not reach.
 *
 *  - the customer also presses the customer pool's own button on the chat app's sign-in page ("Customer sign-in", its
 *    `displayName`), signs in at that pool's managed login, and lands in the chat app vended `shared` as the same person.
 *    The pool needs a managed-login domain for its authorization endpoint (README step 1).
 *
 * **NOT RUN.** GATED: FIELD_SERVICE_E2E=1 and the cast secret; the technician's half also FIELD_SERVICE_TECH_USERNAME and
 * FIELD_SERVICE_TECH_PASSWORD (an Okta user in `FS-Technicians`, whose sign-in policy asks for the password alone).
 *
 * **Coverage:** `e2e/a-technician-and-a-customer-each-sign-in-through-their-own-issuer.spec.ts`
 */
import { test, expect } from './helpers/fixtures';
import { allowConsoleError, guardBackendErrors, guardConsoleErrors } from './helpers/turn-guards';
import { exchange } from './helpers/admin-api';
import { PERSON_API_URL, personUrl } from './helpers/api-urls';
import { idTokenFor } from './helpers/person';
import { postAs } from './helpers/person-session';
import { signInWithOkta, vendedClassification } from './helpers/integrated-edition';
import { FIELD_SERVICE_RUN, customerIdToken, fieldServiceCast, technicianSignIn, type FieldServiceCast } from './helpers/field-service';

const escaped = (s: string) => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
const create = (token: string, classification: string) => postAs(token, personUrl('/create-conversation'), {
  title: `Issuer e2e ${classification} ${Date.now()}`, modelId: 'anthropic.claude-sonnet-4-5', modelTier: classification,
});

test.describe.serial('a technician and a customer each sign in through their own issuer', () => {
  guardBackendErrors('a-technician-and-a-customer-each-sign-in-through-their-own-issuer');
  guardConsoleErrors();
  let cast: FieldServiceCast = {};

  test.beforeAll(async () => {
    test.skip(!FIELD_SERVICE_RUN, 'FIELD_SERVICE_E2E=1 runs it, once the field-service issuers are deployed');
    test.skip(!PERSON_API_URL, 'VITE_PERSON_API_URL is not set: there is no PersonApi to exchange at');
    cast = await fieldServiceCast();
  });

  test('the customer signs in through the customer pool and is vended shared, as the person the cast recorded', async () => {
    test.skip(!cast.customer?.cognitoClientId, 'the cast records no customer: run provision-test-users -- --cast field-service-demo --issuer customers');
    const token = customerIdToken(cast);
    const vended = await exchange(token, {});
    expect(vended.status, `the exchange refused the customer: ${JSON.stringify(vended.body).slice(0, 300)}`).toBe(200);
    expect(vendedClassification(vended.body), 'the customer pool fixes shared').toBe('shared');
    expect(vended.body.userArn, 'the same person the cast recorded').toBe(cast.customer!.userArn);
  });

  test('the customer presses the customer pool button, signs in at its managed login, and lands in the chat app vended shared', async ({ page }) => {
    test.setTimeout(240_000);
    test.skip(!cast.customer?.cognitoClientId, 'the cast records no customer: run provision-test-users -- --cast field-service-demo --issuer customers');
    const signedIn = await signInWithOkta(page, { username: cast.customer!.email, password: cast.customer!.password }, process.env.CUSTOMER_BUTTON_NAME || 'Customer sign-in');
    // THE POOL'S MANAGED LOGIN IS NOT THE APP'S PAGE: anything its script logs is scoped to its own origin.
    allowConsoleError(escaped(signedIn.oktaOrigin));
    expect(signedIn.status, `the exchange refused the customer: ${JSON.stringify(signedIn.body).slice(0, 300)}`).toBe(200);
    expect(vendedClassification(signedIn.body), 'the customer pool fixes shared').toBe('shared');
    expect(signedIn.body.userArn, 'the same person the cast recorded').toBe(cast.customer!.userArn);
    await page.waitForSelector('.app-header', { timeout: 60_000 });
  });

  test('DENY: the customer cannot sign in through the deployment pool, and is refused a field conversation', async () => {
    test.skip(!cast.customer?.cognitoClientId || !cast.cognitoClientId, 'the cast records no customer or no deployment pool client');
    expect(() => idTokenFor(cast.customer!.email, cast.customer!.password, cast.cognitoClientId!), 'the customer is no user of the deployment pool').toThrow();
    const refused = await create(customerIdToken(cast), 'field');
    expect(refused.status, 'a classification the customer pool does not reach is refused').toBe(403);
  });

  test('the dispatcher signs in through the deployment\'s own pool', async () => {
    test.skip(!cast.dispatcher?.password || !cast.cognitoClientId, 'the cast records no dispatcher: run provision-test-users -- --cast field-service-demo');
    const vended = await exchange(idTokenFor(cast.dispatcher!.email, cast.dispatcher!.password, cast.cognitoClientId!), {});
    expect(vended.status, JSON.stringify(vended.body).slice(0, 300)).toBe(200);
    expect(vended.body.userArn, 'the same person the cast recorded').toBe(cast.dispatcher!.userArn);
  });

  test('the technician signs in with Okta, is vended field, lands in the chat app, and is refused premium', async ({ page }) => {
    test.setTimeout(240_000);
    const tech = technicianSignIn();
    test.skip(!tech, 'FIELD_SERVICE_TECH_USERNAME and FIELD_SERVICE_TECH_PASSWORD name an Okta user in FS-Technicians');
    const signedIn = await signInWithOkta(page, tech!);
    // OKTA'S OWN PAGE IS NOT THE APP'S: anything its script logs is Okta's, scoped to its origin alone.
    allowConsoleError(escaped(signedIn.oktaOrigin));
    expect(signedIn.status, `the exchange refused the technician: ${JSON.stringify(signedIn.body).slice(0, 300)}`).toBe(200);
    expect(vendedClassification(signedIn.body), 'FS-Technicians maps to field').toBe('field');
    expect(String(signedIn.body.userArn ?? ''), 'the exchange named an AppInstanceUser').toContain('/user/');
    await page.waitForSelector('.app-header', { timeout: 60_000 });
    const idToken = (await page.evaluate(() => localStorage.getItem('idToken'))) || '';
    expect(idToken, 'the app holds the ID token Okta issued').toBeTruthy();
    const refused = await create(idToken, 'premium');
    expect(refused.status, 'a classification the technician\'s groups do not reach is refused').toBe(403);
  });
});
