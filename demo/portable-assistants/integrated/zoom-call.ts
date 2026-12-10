/**
 * THE INCIDENT'S ZOOM CALL, STARTED AT ANY TIME (integrated edition): the lead is offered a call once the investigation starts, and that
 * offer ends after ten minutes; a missed or declined offer is not final. Anyone in an incident conversation asks Ops to start the call
 * ("start a call", "open a Zoom"), and Ops answers in one line while its version's workflow for the request creates the Zoom meeting
 * for that conversation and tells the room where to join, the two steps the offer's start takes (`withZoomCall`). Only the integrated
 * version carries the intent: the client edition has no Zoom, so its Ops is never asked for a call it cannot make.
 *
 * The meeting is created as the integration, for the asking conversation alone (`zoom.create_meeting`, whose one value is that
 * conversation's id), its number then watched by that conversation, so its events reach it and no other. A create that fails tells
 * nobody where to join. Nothing a person or the model wrote reaches Zoom.
 */
import type { ProfileManifest } from '../../../backend/lambda/src/lib/profile-manifest.js';
import { contentHashOf } from '../../../backend/lambda/src/lib/profile-manifest.js';
import type { IntentWorkflow } from '../../../backend/lambda/src/lib/intent-workflow.js';
import type { StoredIntentDef } from '../../../backend/lambda/src/lib/intent-pack-taxonomy.js';
import { statusAfter } from './pagerduty-stages.js';
import type { MentionSource, SendJoin } from '../../../backend/lambda/src/lib/event-workflow.js';

/** The intent a person asks Ops for the incident's call by. */
export const START_CALL_INTENT = 'start_incident_call';

/** WHO THE CALL'S LINK PINGS: the lead and the responders, so the surface they read notifies them that the call is open. */
export const CALL_PINGED: MentionSource[] = ['participantRole:lead', 'participantRole:responder'];

/**
 * HOW THE CALL'S START REACHES PEOPLE BEYOND ITS LINE (`SendStep.join`): everyone in the conversation is emailed the join link, and the app rings each
 * person with a linked Slack account by a direct message; on Slack the message is a card with a Join button.
 */
export const CALL_JOIN: SendJoin = { email: true, ring: true };

/** The zoom connector the edition declares (`connectors.example.json`). */
const ZOOM = 'zoom';

/** What Ops advertises, and how the classifier tells a request for the call from a question about one. */
export const START_CALL_INTENT_DEF: StoredIntentDef = {
  key: START_CALL_INTENT,
  summary: "ask me to start the incident's Zoom call and I will open one for this conversation and post where to join",
  description:
    'User asks to start, open or set up a call, a bridge or a Zoom meeting for the incident this conversation is open for (e.g. '
    + '"start a call", "open a Zoom for this", "can we get everyone on a bridge?"). A question about a call already running, or '
    + 'about a past one, is not this.',
  keywords: ['start a call', 'zoom', 'bridge'],
  delivery: 'PLACEHOLDER_UPDATE',
  instructions: "Say in one line that you are opening the incident's Zoom call and that its link follows here. Never write a link or a meeting number yourself.",
} as StoredIntentDef;

/** The workflow the request runs beside Ops's one-line answer: the meeting created, then the room told where to join. */
export function startCallWorkflow(): IntentWorkflow {
  return {
    on: { intent: START_CALL_INTENT },
    initial: 'create',
    states: {
      create: {
        label: 'Zoom call', description: 'A Zoom meeting is created for the incident, at the request of someone in it.',
        notify: { connector: ZOOM, event: 'zoom.create_meeting', values: { conversation: 'conversation' } },
        onSuccess: 'tell', onFailure: 'done',
      },
      tell: {
        label: 'Zoom call link', description: 'The room is told where to join the Zoom call, by email too, with a ring on Slack.',
        send: { template: 'incident-zoom-call', to: 'room', ping: CALL_PINGED, join: CALL_JOIN, restatus: statusAfter('keep') }, onSuccess: 'done', onFailure: 'done',
      },
      done: { disposition: 'success' },
    },
  } as IntentWorkflow;
}

/** The Ops manifest with the call intent and its workflow added, its hash taken again over the body it now carries. */
export function withStartCall(manifest: ProfileManifest): ProfileManifest {
  const body = manifest.body as unknown as Record<string, unknown> & { intentPack?: { intents?: StoredIntentDef[] }; intentWorkflows?: Record<string, unknown> };
  const intents = body.intentPack?.intents ?? [];
  if (intents.some((i) => i.key === START_CALL_INTENT)) throw new Error(`the Ops pack already declares ${START_CALL_INTENT}; the integrated delta must be revisited`);
  const next = {
    ...body,
    intentPack: { ...(body.intentPack ?? {}), intents: [...intents, START_CALL_INTENT_DEF] },
    intentWorkflows: { ...(body.intentWorkflows ?? {}), [START_CALL_INTENT]: startCallWorkflow() },
  };
  const out = next as unknown as ProfileManifest['body'];
  return { ...manifest, body: out, contentHash: contentHashOf(out) };
}
