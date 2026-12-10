/**
 * EMF documents must match the schema AWS parses, not the one we happen to emit.
 *
 * THE BUG THIS EXISTS FOR. `emitEmfMetric` wrote `Metrics: [{ name, unit }]` in lowercase. The EMF
 * schema requires `Name` and `Unit`. CloudWatch rejects a malformed document SILENTLY - the log line
 * is still written, so every log looks healthy - and creates no metric at all.
 *
 * The consequence was total and invisible: `aws cloudwatch list-metrics --namespace AgentEchelon/Drift`
 * returned ZERO after months of drift detection running and emitting on every turn. Any alarm over any
 * of these metrics would have sat in INSUFFICIENT_DATA forever instead of firing.
 *
 * Every unit test around this passed throughout, because they asserted the shape the function
 * produces. That is the trap: a serializer test can only ever confirm the code does what the code
 * does. The schema is an EXTERNAL contract, so it is pinned here explicitly, against the field names
 * AWS documents rather than against ourselves.
 *
 * TWO LAYERS, and the second is the one that was missing. The envelope is validated below, and then
 * EVERY caller is driven through the same validator - because the envelope being right does not make a
 * caller right. A caller declares its own `dimensionSets`, and a dimension named in a set but absent
 * from the root properties drops that metric just as silently as the lowercase key did. The set of
 * callers is discovered by SCANNING THE SOURCE rather than listed by hand, so a new emitter added
 * tomorrow fails this file until it is exercised here.
 *
 * Reference: https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch_Embedded_Metric_Format_Specification.html
 */
import * as fs from 'fs';
import * as path from 'path';
import { emitEmfMetric, emitDriftCounter, emitDriftTiming } from '../../lambda/src/lib/emf-metrics';
import {
  emitContextSourceOutcome,
  emitContextSourceFieldFailure,
} from '../../lambda/src/lib/context-source-outcomes';
import { recordNoTransitionTurn, TASK_STALL_TURNS, type Task } from '../../lambda/src/lib/task-tracking';
import { recordWelcomeConfigDefect, recordWelcomePromptOutcome } from '../../lambda/src/lib/welcome-metrics';
import { recordClassificationBoundaryRefusal } from '../../lambda/src/lib/access-denial';
import { recordGuardrailUnavailable } from '../../lambda/src/lib/guardrail-unavailable';
import { recordUnauditableChannel } from '../../lambda/src/membership-audit';
import { emitArchivalHealth } from '../../lambda/src/analytics-aurora/archival-health';
import * as queueMetrics from '../../lambda/src/lib/turn-queue-metrics';
import { repairTaskAnswer } from '../../lambda/src/lib/task-answer-repair';
import {
  recordPrivateMessageTargetMismatch,
  recordPrivateMessageWithoutTarget,
} from '../../lambda/src/lib/private-command';
import { recordAttachmentOverBudget } from '../../lambda/src/lib/attachment-budget';
import { recordNotificationOutcome, recordTextOutcome } from '../../lambda/src/lib/notify-on-delivery';
import { countTextReply } from '../../lambda/src/lib/telephony/twilio-receivers';
import { DeliveryOption } from '../../lambda/src/lib/delivery-options';
import { countReplyOutcome } from '../../lambda/src/email-reply';
import { guestMetric } from '../../lambda/src/guest-session';
import { countAssertionRefused } from '../../lambda/src/lib/host-assertion-metric';
import { countAccepted, countRefusal } from '../../lambda/src/lib/webhook-ingress';
import { invitationMetric } from '../../lambda/src/lib/invitations';
import { scheduleInvitationDeadline } from '../../lambda/src/lib/router/deadlines';
import { SHIPPED_EVENT_WORKFLOWS } from '../../lambda/src/lib/event-workflow';
import { recordCheck } from '../../lambda/src/lib/conversation-access';
import { recordClientFailures, recordsFromReport } from '../../lambda/src/lib/meeting-client-events';
import { postAdminNotice } from '../../lambda/src/lib/admin-notice';
import { runAdminNotice } from '../../lambda/src/admin-notice-run';

interface EmfDoc {
  _aws: {
    Timestamp: number;
    CloudWatchMetrics: Array<{
      Namespace: string;
      Dimensions: string[][];
      Metrics: Array<Record<string, unknown>>;
    }>;
  };
  [k: string]: unknown;
}

function capture(fn: () => void): EmfDoc[] {
  const docs: EmfDoc[] = [];
  const spy = jest.spyOn(console, 'log').mockImplementation((line: string) => {
    try { docs.push(JSON.parse(line) as EmfDoc); } catch { /* not EMF */ }
  });
  try { fn(); } finally { spy.mockRestore(); }
  return docs;
}

async function captureAsync(fn: () => Promise<unknown>): Promise<EmfDoc[]> {
  const docs: EmfDoc[] = [];
  const spy = jest.spyOn(console, 'log').mockImplementation((line: string) => {
    try { docs.push(JSON.parse(line) as EmfDoc); } catch { /* not EMF */ }
  });
  try { await fn(); } finally { spy.mockRestore(); }
  return docs;
}

/**
 * The whole external contract, in one place, applied to any document.
 *
 * Shared between the envelope tests and the per-caller sweep deliberately: a caller checked against a
 * weaker copy of these rules would pass while emitting something CloudWatch discards.
 */
function assertValidEmfDocument(d: EmfDoc, label: string): void {
  expect(`${label}: ${typeof d?._aws}`).toBe(`${label}: object`);
  const blocks = d._aws.CloudWatchMetrics;
  expect(`${label}: blocks=${blocks?.length ?? 0}`).not.toBe(`${label}: blocks=0`);

  expect(`${label}: ts=${typeof d._aws.Timestamp}`).toBe(`${label}: ts=number`);
  expect(d._aws.Timestamp).toBeGreaterThan(1_600_000_000_000); // ms, not seconds

  for (const block of blocks) {
    expect(`${label}: namespace=${block.Namespace}`).toMatch(/: namespace=\S+/);

    for (const m of block.Metrics) {
      // The original bug: lowercase keys. Asserted as the EXACT key set so emitting both spellings
      // cannot satisfy it.
      expect(`${label}: metric keys=${Object.keys(m).sort().join(',')}`)
        .toBe(`${label}: metric keys=Name,Unit`);
      // A metric named in the envelope but absent from the root is extracted as nothing.
      expect(`${label}: value of ${String(m.Name)}=${typeof d[m.Name as string]}`)
        .toBe(`${label}: value of ${String(m.Name)}=number`);
    }

    for (const set of block.Dimensions) {
      for (const key of set) {
        // A dimension named in a set but missing from the root drops that whole metric, silently.
        expect(`${label}: dimension ${key}=${d[key] === undefined ? 'MISSING' : 'present'}`)
          .toBe(`${label}: dimension ${key}=present`);
      }
    }
  }
}

describe('the EMF envelope matches the schema CloudWatch parses', () => {
  const doc = () => capture(() => emitEmfMetric({
    namespace: 'AgentEchelon/Test',
    metrics: [{ name: 'ThingHappened', unit: 'Count' }],
    dimensionSets: [['Classification'], ['Classification', 'Outcome']],
    properties: { Classification: 'standard', Outcome: 'resolved', ThingHappened: 1 },
  }))[0];

  it('names each metric with CAPITALISED Name and Unit', () => {
    // The whole bug, in one assertion. Lowercase keys make CloudWatch discard the document without
    // an error anywhere.
    const [metric] = doc()._aws.CloudWatchMetrics[0].Metrics;
    expect(metric).toEqual({ Name: 'ThingHappened', Unit: 'Count' });
  });

  it('does NOT emit the lowercase keys at all', () => {
    // Falsification: emitting both spellings would satisfy the assertion above while leaving the
    // document ambiguous. It must be the documented shape only.
    const [metric] = doc()._aws.CloudWatchMetrics[0].Metrics;
    expect(Object.keys(metric).sort()).toEqual(['Name', 'Unit']);
  });

  it('carries a numeric value for every declared metric name at the ROOT', () => {
    // A metric named in the envelope but absent from the root properties is extracted as nothing.
    const d = doc();
    for (const m of d._aws.CloudWatchMetrics[0].Metrics) {
      expect(typeof d[m.Name as string]).toBe('number');
    }
  });

  it('carries a value for every dimension KEY it declares', () => {
    // A dimension named in a set but missing from the root drops that whole metric silently.
    const d = doc();
    for (const set of d._aws.CloudWatchMetrics[0].Dimensions) {
      for (const key of set) expect(d[key]).toBeDefined();
    }
  });

  it('stamps a millisecond Timestamp', () => {
    const ts = doc()._aws.Timestamp;
    expect(typeof ts).toBe('number');
    expect(ts).toBeGreaterThan(1_600_000_000_000); // ms, not seconds
  });

  it('the shared validator accepts a valid document and REJECTS each way of breaking one', () => {
    // Falsification for the sweep below: a validator that cannot fail would bless every caller.
    const good = doc();
    expect(() => assertValidEmfDocument(good, 'good')).not.toThrow();

    const lowercased = JSON.parse(JSON.stringify(good)) as EmfDoc;
    lowercased._aws.CloudWatchMetrics[0].Metrics = [{ name: 'ThingHappened', unit: 'Count' }];
    expect(() => assertValidEmfDocument(lowercased, 'lowercase')).toThrow();

    const noRootValue = JSON.parse(JSON.stringify(good)) as EmfDoc;
    delete noRootValue.ThingHappened;
    expect(() => assertValidEmfDocument(noRootValue, 'no-root-value')).toThrow();

    const undeclaredDimension = JSON.parse(JSON.stringify(good)) as EmfDoc;
    undeclaredDimension._aws.CloudWatchMetrics[0].Dimensions = [['Classification', 'NotThere']];
    expect(() => assertValidEmfDocument(undeclaredDimension, 'missing-dimension')).toThrow();

    const secondsTimestamp = JSON.parse(JSON.stringify(good)) as EmfDoc;
    secondsTimestamp._aws.Timestamp = Math.floor(Date.now() / 1000);
    expect(() => assertValidEmfDocument(secondsTimestamp, 'seconds-ts')).toThrow();
  });
});

/**
 * Every emitter in the codebase, driven for real.
 *
 * Each entry produces one or more documents through the caller's own `dimensionSets` and properties -
 * the part `emitEmfMetric` cannot get right on the caller's behalf. Optional dimensions are exercised
 * too (drift's `UserClearance` / `Intent` are added to the sets only when the option is passed, which
 * is precisely where a set and its properties can drift apart).
 */
const CALLERS: Array<{ module: string; label: string; emit: () => Promise<EmfDoc[]> }> = [
  {
    // An inbound email reply's outcome. Dimensionless: one series per outcome, which an alarm watches as is.
    module: 'lambda/src/email-reply.ts',
    label: 'countReplyOutcome (posted and refused)',
    emit: async () => capture(() => { countReplyOutcome('Posted'); countReplyOutcome('Refused_unknown-token'); }),
  },
  {
    // A guest start refused, by reason, and a signing throttle with no reason: `Instance` must be present
    // on both, or the alarm's series drops the point.
    module: 'lambda/src/guest-session.ts',
    label: 'guestMetric (with and without a reason)',
    emit: async () => capture(() => { guestMetric('GuestRefused', { Reason: 'unavailable' }); guestMetric('GuestSigningThrottled'); }),
  },
  {
    // A vendor webhook refused, by vendor and reason and by vendor and connector, and one accepted, by vendor and connector:
    // the ingress alarms watch those series, so every named dimension must be on the line.
    module: 'lambda/src/lib/webhook-ingress.ts',
    label: 'countRefusal and countAccepted',
    emit: async () => capture(() => { countRefusal('slack', 'slack', 'events', 'bad-signature'); countAccepted('slack', 'slack', 'events'); }),
  },
  {
    // A host assertion refused, by the check that refused it, with and without the issuer.
    module: 'lambda/src/lib/host-assertion-metric.ts',
    label: 'countAssertionRefused',
    emit: async () => capture(() => countAssertionRefused('acme-host', 'audience')),
  },
  {
    // An invitation redemption refused, by reason.
    module: 'lambda/src/lib/invitations.ts',
    label: 'invitationMetric (by reason)',
    emit: async () => capture(() => invitationMetric('InvitationRefused', { Reason: 'expired' })),
  },
  {
    // An invitation's deadline that could not be scheduled after every attempt (ADR-061 decision 1). The
    // classification's alarm watches the `Classification` series, so the value must be on the line, driven
    // here through the router's own default emitter rather than an injected one.
    module: 'lambda/src/lib/router/deadlines.ts',
    label: 'scheduleInvitationDeadline (every create attempt fails)',
    emit: async () => captureAsync(async () => {
      const err = jest.spyOn(console, 'error').mockImplementation(() => {});
      const app = 'arn:aws:chime:us-east-1:111122223333:app-instance/ai';
      try {
        await scheduleInvitationDeadline({
          channelArn: `${app}/channel/ch-1`, invitationId: '0b7f2a52-0000-4000-8000-000000000001', conversationType: 'general',
          expiresAt: 1_800_000_000 + 7 * 86_400,
        } as never, { chase: SHIPPED_EVENT_WORKFLOWS['chase-unredeemed'] }, {
          wiring: { group: 'ae-standard-event-deadlines', roleArn: 'arn:aws:iam::111122223333:role/d', routerArn: 'arn:aws:lambda:us-east-1:111122223333:function:r' },
          create: async () => { throw Object.assign(new Error('no'), { name: 'AccessDeniedException' }); },
          now: () => 1_800_000_000_000,
          sleep: async () => undefined,
        });
      } finally { err.mockRestore(); }
    }),
  },
  {
    // A membership the audit could not evaluate, because the channel's classification tag was
    // unreadable (ADR-045 decision 2). `MemberKind` is the dimension an operator filters on, so it
    // must be present on both values or that metric is dropped in silence - which for a DETECTIVE
    // control means its blind spots look exactly like clean results.
    module: 'lambda/src/membership-audit.ts',
    label: 'recordUnauditableChannel (member and assistant)',
    emit: async () => capture(() => {
      const err = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        recordUnauditableChannel('arn:chan', 'arn:member', 'member');
        recordUnauditableChannel('arn:chan', 'arn:bot', 'assistant');
      } finally { err.mockRestore(); }
    }),
  },
  {
    // A guardrail that could not be applied, so the turn was withheld. The alarm watches the
    // Classification set, so Classification must be present on every call, including the one where the
    // processor has no CLASSIFICATION set.
    module: 'lambda/src/lib/guardrail-unavailable.ts',
    label: 'recordGuardrailUnavailable (input and output, named and unnamed classification)',
    emit: async () => capture(() => {
      const err = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        recordGuardrailUnavailable({ source: 'INPUT', classification: 'premium', guardrailId: 'gr', error: Object.assign(new Error('x'), { name: 'AccessDeniedException' }) });
        recordGuardrailUnavailable({ source: 'OUTPUT', classification: '', guardrailId: 'gr', error: new Error('x') });
      } finally { err.mockRestore(); }
    }),
  },
  {
    // The classification boundary refusing an assistant (ADR-045 decision 1). The single dimension is
    // `Assistant`, so an operator alarms on one metric and filters rather than watching one series per
    // classification. `Assistant` must therefore be present in the properties on EVERY call, including
    // the one where the handler has no CLASSIFICATION set - hence the empty-string case below, which
    // is the one that would silently drop the point an alarm is waiting for.
    module: 'lambda/src/lib/access-denial.ts',
    label: 'recordClassificationBoundaryRefusal (named and unnamed assistant)',
    emit: async () => capture(() => {
      const err = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        recordClassificationBoundaryRefusal({
          channelArn: 'arn:chan', assistant: 'premium', refusedAt: 'channel-size:mention-or-bypass',
        });
        recordClassificationBoundaryRefusal({
          channelArn: 'arn:chan', assistant: '', refusedAt: 'channel-classification:first-read',
        });
      } finally { err.mockRestore(); }
    }),
  },
  {
    // A private address that arrived without a Target. The DIMENSIONLESS set is the
    // one an alarm watches, and the Disposition set says who was addressed; both must carry values.
    // It was a `Path` set until 2026-09-16, when this branch stopped deleting the message: there is no
    // longer a way it "ended" to dimension on, and the dimension that decides what happens next is
    // whether an assistant was named.
    module: 'lambda/src/lib/private-command.ts',
    label: 'recordPrivateMessageWithoutTarget (each disposition)',
    emit: async () => capture(() => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        for (const disposition of ['addressee-is-an-assistant', 'addressee-is-a-person'] as const) {
          recordPrivateMessageWithoutTarget({
            channelArn: 'arn:chan', messageId: 'm-1', addresseeIsBot: disposition === 'addressee-is-an-assistant', disposition,
          });
        }
      } finally { warn.mockRestore(); }
    }),
  },
  {
    // The other half of the same check: a private address whose Target named the WRONG member. Its own
    // metric name, driven separately, because a caller sharing a module with another emitter is not
    // exercised by it - the dimension sets are declared per call site.
    module: 'lambda/src/lib/private-command.ts',
    label: 'recordPrivateMessageTargetMismatch (each disposition)',
    emit: async () => capture(() => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        for (const disposition of ['addressee-is-an-assistant', 'addressee-is-a-person'] as const) {
          recordPrivateMessageTargetMismatch({
            channelArn: 'arn:chan', messageId: 'm-1', addresseeIsBot: disposition === 'addressee-is-an-assistant', disposition,
          });
        }
      } finally { warn.mockRestore(); }
    }),
  },
  {
    // An attachment the model was never given (the byte budget, or the pixel edge). The DIMENSIONLESS
    // set is what an alarm watches; Path says which of the three ways it was refused and Reason says
    // which limit refused it, and every one of them must carry every dimension value or that metric is
    // dropped without a word.
    module: 'lambda/src/lib/attachment-budget.ts',
    label: 'recordAttachmentOverBudget (each path)',
    emit: async () => capture(() => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        recordAttachmentOverBudget({ path: 'current-turn', byteLength: 9_000_000, contentType: 'image/png', classification: 'premium' });
        recordAttachmentOverBudget({ path: 'history', byteLength: 9_000_000, contentType: 'image/jpeg', classification: 'standard' });
        recordAttachmentOverBudget({ path: 'evaluation', byteLength: 9_000_000, contentType: 'image/png', classification: 'basic' });
        // The pixel-edge refusal, which shares this counter: `Reason` is a dimension, so a path that
        // stopped populating it would drop the metric rather than mislabel it.
        recordAttachmentOverBudget({ path: 'current-turn', byteLength: 120_000, reason: 'dimensions', dimensions: { width: 12_000, height: 400 }, contentType: 'image/png', classification: 'premium' });
        // No classification and no content type: the realistic way a named dimension ends up without a
        // value, which drops the metric silently. The reason is also omitted, so its default is proved
        // to be a value and not an absence.
        recordAttachmentOverBudget({ path: 'history', byteLength: 4_000_000 });
      } finally { warn.mockRestore(); }
    }),
  },
  {
    module: 'lambda/src/lib/turn-queue-metrics.ts',
    label: 'the queue metrics: every emitter, one per line',
    // ALL of them, not a representative one. Each declares the same dimension set, so a future
    // emitter that forgets to populate  would drop silently while its neighbors
    // kept working - which is the failure this file exists to catch, one layer up.
    emit: async () => capture(() => {
      queueMetrics.recordQueued('standard', 2);
      queueMetrics.recordOverflowDrop('standard');
      queueMetrics.recordDrainDepth('standard', 3);
      queueMetrics.recordQueueWait('standard', 1200);
      queueMetrics.recordTriageTasks('standard', 2);
      queueMetrics.recordTakeover('standard');
      // Added with the drain-lifetime work: the healthy counterpart to a takeover, and the refusal
      // that says the judged half is not running.
      queueMetrics.recordAwaitedAnswer('standard');
      queueMetrics.recordReadingRefused('standard', 'no-machine-lines');
    }),
  },
  {
    module: 'lambda/src/lib/turn-queue-metrics.ts',
    label: 'the queue metrics: an unknown classification still carries the dimension',
    // A dimension named in the set but absent from the properties drops the metric SILENTLY. An
    // empty classification is the realistic way that happens, so it is exercised rather than assumed.
    emit: async () => capture(() => queueMetrics.recordQueued('', 1)),
  },
  {
    module: 'lambda/src/lib/emf-metrics.ts',
    label: 'emitDriftCounter (no options)',
    emit: async () => capture(() => emitDriftCounter('drift_fired', 'corr-1')),
  },
  {
    module: 'lambda/src/lib/emf-metrics.ts',
    label: 'emitDriftCounter (clearance + intent)',
    emit: async () => capture(() => emitDriftCounter('drift_skipped_intent', 'corr-1', {
      userClearance: 'premium', intent: 'report_generation',
    })),
  },
  {
    module: 'lambda/src/lib/emf-metrics.ts',
    label: 'emitDriftTiming (no options)',
    emit: async () => capture(() => emitDriftTiming('total', 42, 'corr-1')),
  },
  {
    module: 'lambda/src/lib/emf-metrics.ts',
    label: 'emitDriftTiming (clearance + intent)',
    emit: async () => capture(() => emitDriftTiming('comparison', 7, 'corr-1', {
      userClearance: 'basic', intent: 'general',
    })),
  },
  {
    module: 'lambda/src/analytics-aurora/archival-health.ts',
    label: 'emitArchivalHealth (a clean batch)',
    emit: async () => capture(() => emitArchivalHealth({ archived: 120, errors: 0 })),
  },
  {
    module: 'lambda/src/analytics-aurora/archival-health.ts',
    // The case the alarm exists for. Published with its denominator, because "12 errors" is a
    // catastrophe on a batch of 20 and noise on a batch of 10,000.
    label: 'emitArchivalHealth (records dropped)',
    emit: async () => capture(() => emitArchivalHealth({ archived: 108, errors: 12 })),
  },
  {
    module: 'lambda/src/lib/context-source-outcomes.ts',
    label: 'emitContextSourceOutcome (resolved)',
    emit: async () => capture(() => emitContextSourceOutcome({
      classification: 'standard', sourceKey: 'company-docs', outcome: 'resolved',
    })),
  },
  {
    module: 'lambda/src/lib/context-source-outcomes.ts',
    label: 'emitContextSourceOutcome (denied)',
    emit: async () => capture(() => emitContextSourceOutcome({
      classification: 'premium', sourceKey: 'user-profile', outcome: 'denied',
    })),
  },
  {
    module: 'lambda/src/lib/context-source-outcomes.ts',
    label: 'emitContextSourceOutcome (not-in-catalog)',
    emit: async () => capture(() => emitContextSourceOutcome({
      classification: 'basic', sourceKey: 'ghost-key', outcome: 'not-in-catalog',
    })),
  },
  {
    module: 'lambda/src/lib/context-source-outcomes.ts',
    label: 'emitContextSourceFieldFailure',
    emit: async () => capture(() => emitContextSourceFieldFailure({
      classification: 'standard', sourceKey: 'company-docs', field: 'pricing', reason: 'timeout',
    })),
  },
  {
    module: 'lambda/src/lib/welcome-metrics.ts',
    label: 'recordWelcomeConfigDefect (incomplete)',
    emit: async () => capture(() => recordWelcomeConfigDefect({
      classification: 'standard', reason: 'incomplete', detail: ['companyName missing'],
    })),
  },
  {
    module: 'lambda/src/lib/welcome-metrics.ts',
    label: 'recordWelcomeConfigDefect (unusable)',
    emit: async () => capture(() => recordWelcomeConfigDefect({
      classification: 'premium', reason: 'unusable', detail: ['AccessDeniedException'],
    })),
  },
  {
    // An unset classification still has to produce a Classification dimension VALUE: the set names it,
    // and a named dimension with no property drops the metric silently.
    module: 'lambda/src/lib/welcome-metrics.ts',
    label: 'recordWelcomeConfigDefect (no classification)',
    emit: async () => capture(() => recordWelcomeConfigDefect({
      classification: '', reason: 'unusable', detail: [],
    })),
  },
  {
    module: 'lambda/src/lib/welcome-metrics.ts',
    label: 'recordWelcomePromptOutcome (fallback)',
    emit: async () => capture(() => recordWelcomePromptOutcome('fallback:deadline')),
  },
  {
    module: 'lambda/src/lib/task-tracking.ts',
    label: 'recordNoTransitionTurn (task_state_stalled)',
    // The stall counter fires only at the threshold, so the task is seeded one turn short of it.
    // TASKS_TABLE is unset in tests, so the increment stays in memory and no DynamoDB call is made.
    emit: async () => captureAsync(() => recordNoTransitionTurn({
      taskId: 't1',
      channelArn: 'arn:chan',
      userArn: 'arn:user',
      userMessage: 'help',
      status: 'in_progress',
      deliveryOption: DeliveryOption.TASK_MULTI_STEP,
      taskType: 'report_generation',
      taskState: 'generating',
      turnsInState: TASK_STALL_TURNS - 1,
      details: {},
      createdAt: 'x',
      updatedAt: 'x',
      ttl: 0,
    } as Task)),
  },
  {
    // Delegated from a hand-rolled envelope 2026-08-18 (the dead-alarm fix): the repair metrics now
    // publish BOTH the [Classification]/[Reason] set and the DIMENSIONLESS rollup the
    // post-processing stack's alarm watches - dimension sets are distinct metrics, and an alarm over
    // a set nothing publishes can never fire. Driven through the module's real entry: with no
    // TASKS_TABLE the hint resolves to no task, which is the cheapest emitting path.
    module: 'lambda/src/lib/task-answer-repair.ts',
    label: 'repairTaskAnswer (Unresolved no-task, dimensionless rollup present)',
    emit: async () => captureAsync(() => repairTaskAnswer({
      EventType: 'CREATE_CHANNEL_MESSAGE',
      Payload: {
        MessageId: 'm-emf-1',
        ChannelArn: 'arn:aws:chime:us-east-1:1:app-instance/a/channel/c-emf',
        Content: encodeURIComponent('the audience is engineering leadership'),
        Metadata: JSON.stringify({ task: { id: 't-emf' } }),
        Sender: { Arn: 'arn:aws:chime:us-east-1:1:app-instance/a/user/u-emf', Name: 'A' },
      },
    } as never)),
  },
  {
    // The notification fan-out's outcome counts (ADR-041 decision 7). The fan-out collects its send
    // failures rather than raising them and its caller never surfaced them, so these are the only
    // place a failed notification is visible - which makes a silently dropped document the same
    // defect as no metric at all. The set is DIMENSIONLESS because that is the series the
    // post-processing stack's alarm watches, and a set nothing publishes can never fire an alarm.
    module: 'lambda/src/lib/notify-on-delivery.ts',
    label: 'recordNotificationOutcome (every count, and a zero that must not publish)',
    emit: async () => capture(() => {
      recordNotificationOutcome({ emailed: 2, skipped: 1, failed: 1 });
      // A fan-out that reached everybody publishes one document, not three empty ones.
      recordNotificationOutcome({ emailed: 1, skipped: 0, failed: 0 });
      // A text fan-out's outcomes, in the same namespace under names of their own.
      recordTextOutcome({ texted: 2, skipped: 1, failed: 1 });
      recordTextOutcome({ texted: 1, skipped: 0, failed: 0 });
    }),
  },
  {
    // An inbound text's outcome, the SMS twin of an email reply's. Dimensionless, one series per outcome.
    module: 'lambda/src/lib/telephony/twilio-receivers.ts',
    label: 'countTextReply (posted, unrouted, opt-out and refused)',
    emit: async () => capture(() => { countTextReply('Posted'); countTextReply('Unrouted'); countTextReply('OptOut'); countTextReply('Refused'); }),
  },
  {
    // A person-route check, by use, outcome and tag source. `Instance` is named only where the function
    // carries one, so both shapes must parse.
    module: 'lambda/src/lib/conversation-access.ts',
    label: 'recordCheck (with and without an instance)',
    emit: async () => capture(() => {
      const prior = process.env.ALERT_INSTANCE;
      try {
        process.env.ALERT_INSTANCE = 'dev';
        recordCheck(Date.now(), 'ALLOWED', 'read', 'check');
        delete process.env.ALERT_INSTANCE;
        recordCheck(Date.now(), 'NOT_CLEARED', 'remembered', 'list');
      } finally {
        if (prior === undefined) delete process.env.ALERT_INSTANCE; else process.env.ALERT_INSTANCE = prior;
      }
    }),
  },
  {
    // A notice that could not be raised, by instance: the series AdminServices alarms on.
    module: 'lambda/src/lib/admin-notice.ts',
    label: 'postAdminNotice unraised',
    // The raiser's `_alert` line beside it is a plain record, not an EMF document, so only the documents are checked.
    emit: async () => (await captureAsync(async () => {
      // No instance here, so nothing is sent and the notice is counted as not raised.
      const prior = { instance: process.env.ALERT_INSTANCE };
      try {
        delete process.env.ALERT_INSTANCE;
        await postAdminNotice({ content: 'c', subject: 's', messageType: 't' });
      } finally {
        if (prior.instance === undefined) delete process.env.ALERT_INSTANCE; else process.env.ALERT_INSTANCE = prior.instance;
      }
    })).filter((d) => d && typeof d === 'object' && '_aws' in d),
  },
  {
    // A notice the admin notice run refused (an unknown key, so nothing else runs), by instance: the series AdminServices alarms on.
    module: 'lambda/src/admin-notice-run.ts',
    label: 'runAdminNotice refused',
    emit: async () => captureAsync(async () => {
      await runAdminNotice({ key: 'no-such-notice', event: { source: 'ae.alert', 'detail-type': 'x', id: 'e1', time: '', detail: { instance: 'dev', notice: { content: 'c', subject: 's', messageType: 'x' } } } }, {} as never);
    }),
  },
  {
    // A meeting report's client failures, dimensionless: the series the Meetings alarm fires on.
    module: 'lambda/src/lib/meeting-client-events.ts',
    label: 'recordClientFailures',
    emit: async () => capture(() => {
      const report = recordsFromReport([{ name: 'audioInputFailed', at: Date.now() }, { name: 'meetingFailed', at: Date.now() }], {
        meetingId: 'm-1', channelArn: 'arn:c', classification: 'standard', personId: 'p-1', attendeeId: 'a-1', now: Date.now(),
      });
      recordClientFailures('records' in report ? report.records : [], 'ns/Meetings');
    }),
  },
];

describe('every emitEmfMetric caller emits a document CloudWatch will parse', () => {
  it.each(CALLERS.map((c) => [c.label, c] as const))('%s', async (_label, caller) => {
    const docs = await caller.emit();
    // A caller that emitted NOTHING would pass a for-loop over an empty array - the vacuous-guard
    // shape this repo keeps getting bitten by.
    expect(`${caller.label}: ${docs.length} document(s)`).not.toBe(`${caller.label}: 0 document(s)`);
    for (const d of docs) assertValidEmfDocument(d, caller.label);
  });
});

describe('the caller list is discovered from the source, not maintained by hand', () => {
  const LAMBDA_SRC = path.join(__dirname, '..', '..', 'lambda', 'src');

  /** Files containing a real `emitEmfMetric({ ... })` CALL (the declaration takes `args:`, so it is excluded). */
  function callSiteModules(): string[] {
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { walk(full); continue; }
        if (!entry.name.endsWith('.ts') || entry.name.endsWith('.d.ts')) continue;
        if (/emitEmfMetric\(\s*\{/.test(fs.readFileSync(full, 'utf8'))) {
          hits.push(path.relative(path.join(__dirname, '..', '..'), full).split(path.sep).join('/'));
        }
      }
    };
    walk(LAMBDA_SRC);
    return Array.from(new Set(hits)).sort();
  }

  it('finds call sites at all', () => {
    // A regex that matched nothing would make the assertion below compare two empty lists and pass.
    expect(callSiteModules().length).toBeGreaterThan(1);
  });

  it('every module that emits is exercised above', () => {
    const covered = new Set(CALLERS.map((c) => c.module));
    const uncovered = callSiteModules().filter((m) => !covered.has(m));
    if (uncovered.length) {
      throw new Error(
        `These modules call emitEmfMetric but are not exercised in this file:\n\n`
        + uncovered.map((m) => `    ${m}`).join('\n')
        + '\n\nAdd an entry to CALLERS driving each new emitter. A caller declares its own dimensionSets,\n'
        + 'and a dimension named in a set but absent from the properties drops that metric silently -\n'
        + 'the same failure mode as the lowercase Name/Unit bug, one layer up.',
      );
    }
    expect(uncovered).toEqual([]);
  });

  it('names no module that has stopped emitting', () => {
    // The reverse drift: a CALLERS entry for a module whose emit call was removed would keep passing
    // while covering nothing.
    const found = new Set(callSiteModules());
    const stale = Array.from(new Set(CALLERS.map((c) => c.module))).filter((m) => !found.has(m));
    expect(stale).toEqual([]);
  });
});
