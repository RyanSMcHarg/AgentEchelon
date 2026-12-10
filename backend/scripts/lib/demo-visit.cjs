/**
 * THE SERVICE-VISIT DEMO DRIVER'S PURE PARTS (`scripts/demo-visit.mjs`): its arguments, which ETA readings of a recorded
 * route become `visit.eta` events, and the watch-trigger requests `setup` makes. Kept out of the script so each is tested
 * with no AWS call (`test/demo/the-visit-driver-emits-what-the-visit-watches.test.ts`).
 */
const COMMANDS = ['setup', 'assign', 'drive', 'arrive', 'complete', 'leave', 'reset', 'config'];

/** The smallest change in the ETA, in minutes, that is told to the visit. */
const ETA_THRESHOLD_MINUTES = 5;

/** The command line, read: the command and its options. Throws naming what is wrong. */
function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!COMMANDS.includes(command)) throw new Error(`Usage: npm run demo:visit -- ${COMMANDS.join(' | ')} [options]`);
  const opts = { command, visitId: '', assignee: '', customer: '', label: 'Edge Gateway service', route: 'austin-north', speed: 60, threshold: ETA_THRESHOLD_MINUTES };
  for (const arg of rest) {
    const m = /^--([a-z-]+)=(.*)$/.exec(arg);
    if (!m) throw new Error(`unknown option '${arg}'`);
    const [, key, value] = m;
    if (key === 'visit') opts.visitId = value;
    else if (key === 'assignee') opts.assignee = value;
    else if (key === 'customer') opts.customer = value;
    else if (key === 'label') opts.label = value;
    else if (key === 'site') {
      // THE SITE A TECHNICIAN'S PHONE MOVES THE VISIT TOWARD (`locationTracking`): `<lat>,<lon>` in degrees.
      const [lat, lon] = value.split(',').map(Number);
      if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) throw new Error('--site is <lat>,<lon> in degrees');
      opts.site = { lat, lon };
    }
    else if (key === 'route') {
      if (!/^[a-z0-9-]+$/.test(value)) throw new Error('--route names a file in demo/field-service/routes/, without .json');
      opts.route = value;
    } else if (key === 'speed') {
      const n = Number(value);
      if (!(n >= 1 && n <= 600)) throw new Error('--speed is how many times faster than recorded the route replays, 1 to 600');
      opts.speed = n;
    } else if (key === 'threshold') {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1) throw new Error('--threshold is a whole number of minutes, 1 or more');
      opts.threshold = n;
    } else if (key === 'contact-center') {
      if (value !== 'yes' && value !== 'no') throw new Error('--contact-center is yes or no: whether an amazon-connect connector is declared for shared');
      opts.contactCenter = value === 'yes';
    } else throw new Error(`unknown option '--${key}'`);
  }
  return opts;
}

/**
 * THE READINGS THAT BECOME `visit.eta` EVENTS: the first reading is the baseline the travel-started notice stands for, and a
 * later one is told only when it differs from the last one told by at least `threshold` minutes. So a drive's small
 * wobbles post nothing, and a jam that adds ten minutes posts once.
 */
function etaEmissions(points, threshold = ETA_THRESHOLD_MINUTES) {
  if (!Array.isArray(points) || !points.length) return [];
  const out = [];
  let told = points[0].etaMinutes;
  for (const p of points.slice(1)) {
    if (Math.abs(p.etaMinutes - told) >= threshold) {
      out.push(p);
      told = p.etaMinutes;
    }
  }
  return out;
}

/** A visit id for a new visit: `V-` and the minute it was assigned, so two runs a minute apart are two visits. */
function newVisitId(now = Date.now()) {
  return `V-${new Date(now).toISOString().slice(0, 16).replace(/[-:T]/g, '')}`;
}

/** The event policy with each visit event allowed, and whether anything was added. */
/**
 * The policy GET /admin/event-policy answers, read out of its `{ policy }` envelope. POST takes the policy alone, so the envelope
 * is never posted back; a body without a policy object is refused here rather than sent as one.
 */
function eventPolicyOf(body) {
  const policy = body?.policy;
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) throw new Error('GET /admin/event-policy answered without a policy object');
  return policy;
}

function policyWithVisitEvents(policy, source, detailTypes) {
  const allowed = Array.isArray(policy?.allowedEventTypes) ? [...policy.allowedEventTypes] : [];
  const missing = detailTypes.filter((d) => !allowed.some((t) => t.source === source && t.detailType === d));
  return { policy: { ...policy, allowedEventTypes: [...allowed, ...missing.map((detailType) => ({ source, detailType }))] }, added: missing };
}

/**
 * The attach request for one watch trigger: the visit type, at the shared classification, keyed by the visit id, for the
 * platform event named by its source and detail type. The trigger service writes its rule on the bus that carries the source.
 */
function watchTriggerRequest({ workflow, source, detailType, values }) {
  return { workflow, platformEvent: { source, detailType }, target: 'watched', kind: 'service-visit', keyPath: '$.detail.visitId', ...(values ? { values } : {}) };
}

/**
 * The attach request for one contact-center trigger: a connector fact of the amazon-connect connector, reaching the visit that
 * watches the contact's id. The trigger service fixes the key path for this platform-recorded kind, so none is sent.
 */
function contactTriggerRequest({ workflow, detailType }) {
  return { workflow, platformEvent: { source: 'ae.connector', detailType }, target: 'watched', kind: 'contact-center-contact' };
}

/**
 * The attach request for the visit's troubleshooting hand-off: the field team's workspace receives it in the workspace that
 * watches the visit's key, read from the hand-off's declared `visit` id field and nothing else. No person rides it.
 */
function troubleshootingTriggerRequest({ workflow }) {
  return {
    workflow, target: 'watched', kind: 'service-visit',
    handoff: { classification: 'shared', process: 'service-visit', name: 'troubleshooting' },
    handoffKey: { field: 'visit' },
  };
}

/**
 * The attach request for the summary's release hand-off: the visit receives it at shared in the visit that watches the visit's
 * key, read from the hand-off's declared `visit` id field alone. It carries the release's id, never the summary.
 */
function summaryTriggerRequest({ workflow }) {
  return {
    workflow, target: 'watched', kind: 'service-visit',
    handoff: { classification: 'field', process: 'service-visit', name: 'summary' },
    handoffKey: { field: 'visit' },
  };
}

module.exports = { COMMANDS, ETA_THRESHOLD_MINUTES, parseArgs, etaEmissions, newVisitId, eventPolicyOf, policyWithVisitEvents, watchTriggerRequest, contactTriggerRequest, troubleshootingTriggerRequest, summaryTriggerRequest };
