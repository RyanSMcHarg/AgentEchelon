#!/usr/bin/env node
/**
 * A SERVICE VISIT, DRIVEN FROM A RECORDED ROUTE: the events a scheduling system and a technician's device would put on the
 * deployment's service bus, so the visit conversation's notices run with no phone (demo/field-service/README.md). The
 * operator's principal is declared in `eventBusPublishers.service`; the bus refuses a put from anyone else.
 *
 * Usage (from backend/, with the deployment's AWS profile):
 *   npm run demo:visit -- setup [--contact-center=yes]  allows the visit events in the event policy and attaches one watch
 *                                                       trigger per later event (the dispatch role's workflows); with an
 *                                                       amazon-connect connector declared for shared, also the contact's
 *                                                       agent-connected and ended facts
 *   npm run demo:visit -- assign --assignee=<entry> --customer=<entry> [--label=...] [--visit=<id>] [--site=<lat>,<lon>]
 *                                                       puts visit.assigned, which opens the visit conversation
 *   npm run demo:visit -- drive [--route=austin-north] [--speed=60] [--threshold=5]
 *                                                       puts visit.travel_started, then replays the route, putting visit.eta
 *                                                       only when the ETA moves by at least --threshold minutes
 *   npm run demo:visit -- arrive                        puts visit.arrived
 *   npm run demo:visit -- complete                      puts visit.completed
 *   npm run demo:visit -- leave                         puts visit.departed
 *   npm run demo:visit -- reset                         forgets the current visit, so the next assign opens a new one
 *   npm run demo:visit -- config                        prints the demo's profiles set, conversation types, issuer entries and service-bus publishers for deploy.config.json
 *
 * An entry is what the directory resolves: an email address the deployment's own pool holds, `<issuer id>|<address>` for
 * another issuer's person (`okta|tech@example.com`, `customers|customer@example.com`), or an AppInstanceUser ARN. The
 * current visit's id is kept in a file in the OS temp directory between commands.
 *
 * COST: one PutEvents call per event (EventBridge custom events at $1.00 per million, an estimate); setup's signed calls
 * cost nothing.
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { SignatureV4 } from '@smithy/signature-v4';
import { Sha256 } from '@aws-crypto/sha256-js';
import { defaultProvider } from '@aws-sdk/credential-provider-node';

const require = createRequire(import.meta.url);
const v = require('./lib/demo-visit.cjs');
const visitEvent = require('./lib/service-visit-event.cjs');
const { resolveInstanceName, resolveStackPrefix } = require('./lib/stack-lookup.cjs');

const REGION = process.env.AWS_REGION || process.env.CDK_DEFAULT_REGION || 'us-east-1';
const DEMO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'demo', 'field-service');
const CURRENT = path.join(os.tmpdir(), 'ae-demo-visit.json');
/** The classification the visit type is created at, and so the one its triggers are attached at. */
const AT = 'shared';

let opts;
try { opts = v.parseArgs(process.argv.slice(2)); } catch (err) { console.error(err.message); process.exit(2); }

const eb = new EventBridgeClient({ region: REGION });
const instance = () => resolveInstanceName(process.env);
const serviceBus = () => visitEvent.serviceEventBusName(resolveStackPrefix(process.env));

function currentVisit() {
  try { return JSON.parse(fs.readFileSync(CURRENT, 'utf8')).visitId || ''; } catch { return ''; }
}

async function put(entry) {
  const res = await eb.send(new PutEventsCommand({ Entries: [entry] }));
  if (res.FailedEntryCount) throw new Error(`EventBridge refused the event: ${res.Entries?.[0]?.ErrorCode} ${res.Entries?.[0]?.ErrorMessage}`);
  console.log(`  ${new Date().toISOString().slice(11, 19)}Z  ${entry.DetailType}`);
}

/** The admin API, SigV4-signed as the operator, as the console's own calls are. */
async function adminApi() {
  const stack = `${resolveStackPrefix(process.env)}AdminApi`;
  const out = await new CloudFormationClient({ region: REGION }).send(new DescribeStacksCommand({ StackName: stack }));
  const base = (out.Stacks?.[0]?.Outputs?.find((o) => o.OutputKey === 'AdminApiUrl')?.OutputValue || '').replace(/\/$/, '');
  if (!base) throw new Error(`${stack} has no AdminApiUrl output`);
  const signer = new SignatureV4({ credentials: defaultProvider(), region: REGION, service: 'execute-api', sha256: Sha256 });
  return async (route, body) => {
    const url = new URL(`${base}${route}`);
    const method = body === undefined ? 'GET' : 'POST';
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const signed = await signer.sign({ method, protocol: url.protocol, hostname: url.hostname, path: url.pathname, query: {}, headers: { host: url.hostname, ...(payload ? { 'content-type': 'application/json' } : {}) }, body: payload });
    const res = await fetch(url, { method, headers: signed.headers, body: payload });
    const text = await res.text();
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
    if (res.status !== 200) throw new Error(`${method} ${route} answered ${res.status}: ${text.slice(0, 300)}`);
    return parsed;
  };
}

async function setup() {
  const { VISIT_TRIGGERS, CONTACT_TRIGGERS } = await import('../../demo/field-service/visit-workflows.js');
  const call = await adminApi();
  const readPolicy = async () => v.eventPolicyOf(await call('/admin/event-policy'));
  const next = v.policyWithVisitEvents(await readPolicy(), visitEvent.SERVICE_EVENT_SOURCE, VISIT_TRIGGERS.map((t) => t.detailType));
  if (next.added.length) await call('/admin/event-policy', next.policy);
  console.log(`Event policy: ${next.added.length ? `allowed ${next.added.join(', ')}` : 'every visit event already allowed'}.`);
  for (const { detailType, workflow, values } of VISIT_TRIGGERS) {
    // THE PLATFORM EVENT BY ITS SOURCE AND DETAIL TYPE: the trigger service writes its watch rule on the service bus, with the
    // detail values its notice prints (the ETA's minutes), each checked against its declared type before a run sees it.
    const attached = await call(`/admin/event-triggers/service-visit/${AT}`, v.watchTriggerRequest({ workflow, source: visitEvent.SERVICE_EVENT_SOURCE, detailType, values }));
    console.log(`Trigger: ${detailType} runs ${workflow} in the visit that watches its id (rule ${attached.id ?? '?'}).`);
  }
  // THE TROUBLESHOOTING HAND-OFF (Phase 2): the visit's process source and hand-off, allowed, then attached at field to the
  // workspace that watches the visit's key.
  const handoffPolicy = v.policyWithVisitEvents(await readPolicy(), 'ae.process.shared', ['service-visit.troubleshooting']);
  if (handoffPolicy.added.length) await call('/admin/event-policy', handoffPolicy.policy);
  const ws = await call('/admin/event-triggers/visit-workspace/field', v.troubleshootingTriggerRequest({ workflow: 'troubleshooting-ready' }));
  console.log(`Hand-off: service-visit.troubleshooting runs troubleshooting-ready in the visit's workspace (rule ${ws.id ?? '?'}).`);
  // THE SUMMARY (Phase 3, DESIGN-PROCESSES section 13): visit.completed reaches the workspace at field, where the technician approves
  // the summary; its release hand-off, from field, is allowed and attached at shared to the visit that watches the visit's key.
  const done = await call('/admin/event-triggers/visit-workspace/field', v.watchTriggerRequest({ workflow: 'visit-summary', source: visitEvent.SERVICE_EVENT_SOURCE, detailType: 'visit.completed' }));
  console.log(`Trigger: visit.completed runs visit-summary in the visit's workspace (rule ${done.id ?? '?'}).`);
  const summaryPolicy = v.policyWithVisitEvents(await readPolicy(), 'ae.process.field', ['service-visit.summary']);
  if (summaryPolicy.added.length) await call('/admin/event-policy', summaryPolicy.policy);
  const posted = await call(`/admin/event-triggers/service-visit/${AT}`, v.summaryTriggerRequest({ workflow: 'visit-summary' }));
  console.log(`Hand-off: service-visit.summary runs visit-summary in the visit (rule ${posted.id ?? '?'}).`);
  // THE CONTACT CENTER (Phase 7): its connector facts reach the visit that watches the contact the escalation started.
  if (opts.contactCenter) {
    const contactPolicy = v.policyWithVisitEvents(await readPolicy(), 'ae.connector', CONTACT_TRIGGERS.map((t) => t.detailType));
    if (contactPolicy.added.length) await call('/admin/event-policy', contactPolicy.policy);
    for (const { detailType, workflow } of CONTACT_TRIGGERS) {
      const attached = await call(`/admin/event-triggers/service-visit/${AT}`, v.contactTriggerRequest({ workflow, detailType }));
      console.log(`Trigger: ${detailType} runs ${workflow} in the visit that watches the contact (rule ${attached.id ?? '?'}).`);
    }
  }
}

async function assign() {
  const assignee = opts.assignee || process.env.DEMO_VISIT_ASSIGNEE;
  const customer = opts.customer || process.env.DEMO_VISIT_CUSTOMER;
  if (!assignee || !customer) throw new Error('assign needs --assignee and --customer (or DEMO_VISIT_ASSIGNEE and DEMO_VISIT_CUSTOMER)');
  const visitId = opts.visitId || v.newVisitId();
  await put(visitEvent.visitAssignedEntry({ instance: instance(), visitId, assignee, customer, label: opts.label, ...(opts.site ? { site: opts.site } : {}), eventBusName: serviceBus() }));
  fs.writeFileSync(CURRENT, JSON.stringify({ visitId, assignedAt: new Date().toISOString() }));
  console.log(`Visit ${visitId} assigned. Its conversation opens with the first notice.`);
}

const stage = async (name, fields = {}) => {
  const visitId = opts.visitId || currentVisit();
  if (!visitId) throw new Error('no current visit: run assign first, or pass --visit=<id>');
  await put(visitEvent.visitStageEntry({ instance: instance(), visitId, stage: name, fields, eventBusName: serviceBus() }));
};

async function drive() {
  const route = JSON.parse(fs.readFileSync(path.join(DEMO, 'routes', `${opts.route}.json`), 'utf8'));
  const points = route.points ?? [];
  await stage('visit.travel_started', { etaMinutes: points[0]?.etaMinutes });
  const told = v.etaEmissions(points, opts.threshold);
  console.log(`Replaying ${opts.route} at ${opts.speed}x: ${points.length} readings, ${told.length} of them moved the ETA by ${opts.threshold} minutes or more.`);
  let at = 0;
  for (const p of told) {
    await new Promise((r) => setTimeout(r, ((p.atSeconds - at) * 1000) / opts.speed));
    at = p.atSeconds;
    await stage('visit.eta', { etaMinutes: p.etaMinutes });
  }
  console.log('The route is driven; run arrive.');
}

async function config() {
  const c = await import('../../demo/field-service/deployment-config.js');
  console.log(JSON.stringify(c.fieldServiceDeployFragment(), null, 2));
}

try {
  switch (opts.command) {
    case 'setup': await setup(); break;
    case 'assign': await assign(); break;
    case 'drive': await drive(); break;
    case 'arrive': await stage('visit.arrived'); break;
    case 'complete': await stage('visit.completed'); break;
    case 'leave': await stage('visit.departed'); break;
    case 'reset': try { fs.unlinkSync(CURRENT); } catch { /* none */ } console.log('No current visit. Archive the last visit conversation in the console if it should close.'); break;
    case 'config': await config(); break;
  }
} catch (err) {
  console.error(`✗ ${err.message}`);
  process.exit(1);
}
