/**
 * THE DEMO CAST (DEMO-SCRIPT Act 1 and Act 3.2) and the address each person signs in with, kept out of
 * `provision-test-users.mjs` so the address rule is exercised without an account
 * (`test/provision-test-users-secret.test.ts`). Directors and VPs at most; nobody here is an executive.
 *
 * EVERY DEMO LOGIN IS A MAILBOX SOMETHING CAN READ. A `stratum.example.com` address is
 * reserved and can never receive mail, so a share, a notification or a password reset sent to it goes
 * nowhere. The address of each person is, in order:
 *
 *   1. their DEMO_*_EMAIL variable, when it is set;
 *   2. `<local>@<inbox domain>` when a test inbox resolves (`lib/test-inbox-config.cjs`), so the mail the
 *      demo's people receive lands in the bucket and `tests/e2e/demo-cast-mail.spec.ts` asserts its
 *      contents. The local parts all begin `demo-`, so none collides with the seed's `basic@`,
 *      `standard@` and `premium@` or the e2e users' `testuser-*`;
 *   3. with no inbox, a plus-address on the presenter's mailbox (`presenterMailbox` in `deploy.config.json`,
 *      `presenter@example.com` when unset), which lands in one mailbox they can open on camera.
 */
const OPS_DEMO_CAST = [
  // The service team's on-call engineer, who leads each incident (`checkout-on-call`, the service team's on-call group in
  // demo/portable-assistants/service-team.ts), and the login the presenter uses. The presenter ticks the team's own group on camera.
  { key: 'onCallLead', local: 'demo-oncall', plus: 'oncall', emailVar: 'DEMO_LEAD_EMAIL', nameVar: 'DEMO_LEAD_NAME', tier: 'premium', groups: ['premium', 'checkout-on-call'], name: 'Jordan Reyes' },
  // The service team's two engineers, ticked into its group on camera beside the on-call.
  { key: 'platformEngA', local: 'demo-priya', plus: 'priya', emailVar: 'DEMO_ENG_A_EMAIL', tier: 'premium', groups: ['premium'], name: 'Priya Raman' },
  { key: 'platformEngB', local: 'demo-marcus', plus: 'marcus', emailVar: 'DEMO_ENG_B_EMAIL', tier: 'premium', groups: ['premium'], name: 'Marcus Lee' },
  // The service team's engineering manager, outside the incident's conversations, who manages the team's assistant in the console:
  // `team-checkout` is the Checkout team's console team (created by this provisioner), which owns Ops once its `owner-team` is set.
  { key: 'engManager', local: 'demo-dana', plus: 'dana', emailVar: 'DEMO_MANAGER_EMAIL', tier: 'premium', groups: ['premium', 'team-members', 'team-checkout'], name: 'Dana Whitfield' },
  // THE DEMO OPERATOR (DEMO-SCRIPT Act 1.0 to 1.6): one identity in `premium` and `admins`, so the same
  // sign-in opens the chat client and the admin console without the presenter's personal account.
  { key: 'demoAdmin', local: 'demo-admin', plus: 'admin', emailVar: 'DEMO_ADMIN_EMAIL', tier: 'premium', groups: ['premium', 'admins'], name: 'Taylor Brooks' },
  // THE BASIC LOGIN (DEMO-SCRIPT Act 1.7): public access only, someone evaluating Stratum from outside.
  { key: 'basicDemo', local: 'demo-basic', plus: 'basic', emailVar: 'DEMO_BASIC_EMAIL', tier: 'basic', groups: ['basic'], name: 'Sam Rivera' },
  // THE FIRST HALF'S PERSON (DEMO-SCRIPT Act 1, deck slides 1 and 2): James Okafor, VP Sales, who asks
  // Advisor for the Q2 board report. He is sales, not the account team: the seed's CSM Maria Santos leads the account team
  // and approves an incident's customer notices (`demo/stratum-company/account-teams.ts`).
  { key: 'salesVp', local: 'demo-sales', plus: 'sales', emailVar: 'DEMO_SALES_EMAIL', tier: 'premium', groups: ['premium'], name: 'James Okafor' },
];

/**
 * THE FIELD-SERVICE DEMO'S PEOPLE (`demo/field-service/README.md`): in the deployment's own pool, the dispatcher, who watches
 * the visits, and a support employee, whose `support` group reaches shared and field conversations; in the customer pool
 * (`issuer: 'customers'`, provisioned with `--issuer customers`), the customer the visit is for, whose clearance the issuer
 * fixes at `shared`. Technicians sign in through Okta, which this script cannot create users in: they are created there and
 * admitted at their first sign-in. The `support` group exists where the deployment declares it
 * (`demo/field-service/deployment-config.ts`).
 */
const FIELD_SERVICE_DEMO_CAST = [
  { key: 'dispatcher', local: 'demo-dispatch', plus: 'dispatch', emailVar: 'DEMO_DISPATCH_EMAIL', tier: 'premium', groups: ['premium'], name: 'Elena Vasquez' },
  { key: 'supportLead', local: 'demo-support', plus: 'support', emailVar: 'DEMO_SUPPORT_EMAIL', tier: 'support', groups: ['premium', 'support'], name: 'Noah Whitaker' },
  { key: 'customer', local: 'demo-customer', plus: 'customer', emailVar: 'DEMO_CUSTOMER_EMAIL', tier: 'shared', groups: [], name: 'Avery Collins', issuer: 'customers' },
];

/** The presenter's mailbox when `deploy.config.json` names none: a reserved domain, so nothing is ever sent to a real person. */
const DEFAULT_PRESENTER_MAILBOX = 'presenter@example.com';

/**
 * The presenter's mailbox, plus-addressed per person when no test inbox resolves: `presenterMailbox` from
 * `deploy.config.json`, else {@link DEFAULT_PRESENTER_MAILBOX}. A value that is not one plain address is refused
 * by name, so provisioning never invents logins on a mistyped mailbox.
 */
function presenterMailboxOf(config = {}) {
  const value = String((config && config.presenterMailbox) || '').trim().toLowerCase() || DEFAULT_PRESENTER_MAILBOX;
  if (!/^[^@\s+]+@[^@\s]+\.[^@\s]+$/.test(value)) {
    throw new Error(`presenterMailbox in deploy.config.json is "${value}"; it names one address, such as ${DEFAULT_PRESENTER_MAILBOX}, with no plus part`);
  }
  const [local, domain] = value.split('@');
  return { local, domain };
}

/**
 * The cast as provisioning writes it: `{ key, email, tier, groups, name }` per person, each address by the
 * rule above. `inboxDomain` is the resolved test inbox's domain, or '' when there is none; `config` is the
 * deployer's `deploy.config.json`, read for `presenterMailbox`.
 */
function opsDemoCast({ env = {}, inboxDomain = '', config = {} } = {}) {
  return castOf(OPS_DEMO_CAST, { env, inboxDomain, config });
}

/** The field-service demo's pool people as provisioning writes them, by the same address rule. */
function fieldServiceDemoCast({ env = {}, inboxDomain = '', config = {} } = {}) {
  return castOf(FIELD_SERVICE_DEMO_CAST, { env, inboxDomain, config });
}

/** The casts provisioning knows, by the name `--cast` takes. */
const CASTS = { 'ops-demo': opsDemoCast, 'field-service-demo': fieldServiceDemoCast };

function castOf(people, { env = {}, inboxDomain = '', config = {} } = {}) {
  const domain = String(inboxDomain || '').trim().toLowerCase();
  const presenter = presenterMailboxOf(config);
  return people.map((p) => {
    const override = String(env[p.emailVar] || '').trim();
    const email = override
      || (domain ? `${p.local}@${domain}` : `${presenter.local}+${p.plus}@${presenter.domain}`);
    const name = (p.nameVar && String(env[p.nameVar] || '').trim()) || p.name;
    return { key: p.key, email, tier: p.tier, groups: [...p.groups], name, ...(p.issuer ? { issuer: p.issuer } : {}) };
  });
}

/**
 * WHERE A CAST'S PEOPLE OF ONE ISSUER ARE CREATED (`--issuer <id>`): a `cognito-pool` issuer in `deploy.config.json` other than the
 * deployment's own, its pool and its first app client. Any other issuer is refused with where its people come from instead, since
 * this script creates users only in a Cognito pool.
 */
function castIssuerPool(issuers, id) {
  const issuer = (Array.isArray(issuers) ? issuers : []).find((i) => i && i.id === id);
  if (!issuer) throw new Error(`--issuer: deploy.config.json declares no issuer "${id}"`);
  if (issuer.kind !== 'cognito-pool') {
    throw new Error(`--issuer: "${id}" is ${issuer.kind === 'oidc' ? 'an OIDC provider' : `a ${issuer.kind} issuer`}, whose people are created at the provider and admitted at their first sign-in (or provisioned with POST /users/provision); this script creates users only in a Cognito pool`);
  }
  if (issuer.pool === 'self') throw new Error(`--issuer: "${id}" is the deployment's own pool, which a run without --issuer provisions`);
  const clientId = Array.isArray(issuer.audience) ? issuer.audience[0] : issuer.audience;
  if (typeof issuer.pool !== 'string' || !/^[a-z]{2}-[a-z]+-\d_[A-Za-z0-9]+$/.test(issuer.pool) || typeof clientId !== 'string' || !clientId) {
    throw new Error(`--issuer: "${id}" names no pool id and app client (its pool and audience)`);
  }
  return { userPoolId: issuer.pool, clientId };
}

/** The cast's people an issuer selects: those that name it, or with none named, those of the deployment's own pool. */
const peopleOfIssuer = (cast, id) => cast.filter((p) => (id ? p.issuer === id : !p.issuer));

module.exports = { castIssuerPool, peopleOfIssuer, opsDemoCast, fieldServiceDemoCast, CASTS, presenterMailboxOf, OPS_DEMO_CAST, FIELD_SERVICE_DEMO_CAST, DEFAULT_PRESENTER_MAILBOX };
