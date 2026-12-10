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
import type { IntentWorkflow } from '../../../backend/lambda/src/lib/intent-workflow.js';
import type { StoredIntentDef } from '../../../backend/lambda/src/lib/intent-pack-taxonomy.js';
import type { MentionSource, SendJoin } from '../../../backend/lambda/src/lib/event-workflow.js';
/** The intent a person asks Ops for the incident's call by. */
export declare const START_CALL_INTENT = "start_incident_call";
/** WHO THE CALL'S LINK PINGS: the lead and the responders, so the surface they read notifies them that the call is open. */
export declare const CALL_PINGED: MentionSource[];
/**
 * HOW THE CALL'S START REACHES PEOPLE BEYOND ITS LINE (`SendStep.join`): everyone in the conversation is emailed the join link, and the app rings each
 * person with a linked Slack account by a direct message; on Slack the message is a card with a Join button.
 */
export declare const CALL_JOIN: SendJoin;
/** What Ops advertises, and how the classifier tells a request for the call from a question about one. */
export declare const START_CALL_INTENT_DEF: StoredIntentDef;
/** The workflow the request runs beside Ops's one-line answer: the meeting created, then the room told where to join. */
export declare function startCallWorkflow(): IntentWorkflow;
/** The Ops manifest with the call intent and its workflow added, its hash taken again over the body it now carries. */
export declare function withStartCall(manifest: ProfileManifest): ProfileManifest;
