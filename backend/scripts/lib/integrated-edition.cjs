/**
 * THE INTEGRATED EDITION'S SETUP, ITS PURE PARTS (`scripts/integrated-edition.mjs`, `scripts/ops-assistant.mjs`;
 * demo/portable-assistants/integrated/PLAN.md): the printer's command line and the Ops edition switch's plan, kept out of the scripts
 * so each rule is tested with no AWS call.
 *
 * The edition's cast signs in through Okta alone, as Okta's own people: nothing here attaches an Okta subject to a person of the
 * deployment's pool, since a company's people sign in one way (PLAN.md section 5.2).
 */
const COMMANDS = ['config'];

/** The command line, read. Throws naming what is wrong. */
function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!COMMANDS.includes(command)) throw new Error('Usage: npm run demo:integrated -- config [--with=field-service] [--onto=<deploy.config.json>] [--connectors=<connectors.json>]');
  const opts = { command, with: [], onto: '', connectors: '' };
  for (const arg of rest) {
    const w = command === 'config' ? /^--with=(.+)$/.exec(arg) : null;
    if (w) {
      if (!COMPOSABLE.includes(w[1])) throw new Error(`--with names a demo this edition composes with (${COMPOSABLE.join(', ')})`);
      if (!opts.with.includes(w[1])) opts.with.push(w[1]);
      continue;
    }
    const onto = command === 'config' ? /^--onto=(.+)$/.exec(arg) : null;
    if (onto) { opts.onto = onto[1]; continue; }
    const declared = command === 'config' ? /^--connectors=(.+)$/.exec(arg) : null;
    if (declared) { opts.connectors = declared[1]; continue; }
    throw new Error(`unknown option '${arg}'`);
  }
  return opts;
}

/** The demos whose deploy configuration this edition's printer composes with its own (`config --with=<demo>`). */
const COMPOSABLE = ['field-service'];

// ── SWITCHING THE OPS EDITION (`npm run ops-assistant -- import --edition client|integrated`) ──────────────────────────────

/** The assistant both editions run on: the ops assistant. */
const OPS = { assistant: 'ops-premium' };
const EDITIONS = ['client', 'integrated'];

/**
 * THE STEPS ONE EDITION SWITCH TAKES, IN ORDER, with no call made: what the script prints before it asks to proceed, and what
 * it then runs. `sources` are the integrated edition's own declarations (`INTEGRATED_TEMPLATES`, `PAGERDUTY_TRIGGERS`,
 * `PAGERDUTY_WATCHES`) and this edition's service team conversation type and classification (`INTEGRATED_SERVICE_TEAM`), where its triggers are
 * attached and detached.
 *
 *  - integrated: each edition template put on the ops assistant; the integrated version imported and activated (its workflows,
 *    and the Incident response process with the PagerDuty stages linked, `integratedOpsIncidentProcess`), before any trigger
 *    names one of its workflows; then each PagerDuty trigger attached on the service team's conversation, and each watch on the
 *    team's incident type.
 *  - client: every PagerDuty trigger and watch detached first, so no fact starts a run while the client edition's version activates;
 *    then the client edition's version imported over the integrated one and activated.
 */
function opsEditionPlan(edition, sources) {
  if (!EDITIONS.includes(edition)) throw new Error(`--edition is ${EDITIONS.join(' or ')}`);
  const { templates = [], triggers = [], watches = [], teamType, classification } = sources || {};
  if (!teamType || !classification) throw new Error('the service team\'s conversation type and classification are not named (INTEGRATED_SERVICE_TEAM)');
  const teamRoute = `/admin/event-triggers/${teamType}/${classification}`;
  const watchRoute = (w) => `/admin/event-triggers/${w.type}/${classification}`;
  if (edition === 'integrated') {
    return [
      ...templates.map((t) => ({
        kind: 'template', template: t,
        command: ['npm', 'run', 'template', '--', 'put', classification, `../demo/portable-assistants/integrated/templates/${t}.md`, '--assistant', OPS.assistant, '--activate'],
      })),
      { kind: 'import', edition: 'integrated', assistant: OPS.assistant },
      ...triggers.map((t) => ({ kind: 'attach', route: teamRoute, body: { workflow: t.workflow, platformEvent: { source: t.source, detailType: t.detailType } } })),
      ...watches.map((w) => ({ kind: 'attach', route: watchRoute(w), body: { workflow: w.workflow, platformEvent: { source: w.source, detailType: w.detailType }, target: 'watched', kind: w.kind } })),
    ];
  }
  return [
    ...triggers.map((t) => ({ kind: 'detach', route: teamRoute, detailType: t.detailType, workflow: t.workflow })),
    ...watches.map((w) => ({ kind: 'detach', route: watchRoute(w), detailType: w.detailType, workflow: w.workflow })),
    { kind: 'import', edition: 'client', assistant: OPS.assistant, replace: true },
  ];
}

/** One step, as the plan prints it. */
function describeStep(step) {
  if (step.kind === 'template') return `put template ${step.template} on ${OPS.assistant}`;
  if (step.kind === 'import') return `import and activate the ${step.edition} Ops version on ${step.assistant}${step.replace ? ' (over the active one)' : ''}`;
  if (step.kind === 'attach') return `attach ${step.body.platformEvent.detailType} -> ${step.body.workflow} at ${step.route}`;
  return `detach ${step.detailType} -> ${step.workflow} at ${step.route}`;
}

/** The rules a detach step removes: the listed triggers whose workflow is its own and whose pattern names its detail type. */
function rulesToDetach(step, listed) {
  return (listed?.triggers || []).filter((r) => r && r.id && r.workflow === step.workflow && JSON.stringify(r.pattern ?? '').includes(step.detailType)).map((r) => r.id);
}

module.exports = { COMMANDS, COMPOSABLE, EDITIONS, OPS, parseArgs, opsEditionPlan, describeStep, rulesToDetach };
