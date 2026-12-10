/**
 * A MEETING CALL FITS THE ROUTER'S OWN TIME, AND ONE THAT WAS NOT ANSWERED IS DECIDED FROM THE RECORD (`meeting-run.ts`).
 *
 *  - every synchronous call to a meetings entry is made once: an entry that ran past its bound may have acted (a start is
 *    not idempotent), and a second attempt would outlast the router's 30 seconds;
 *  - a meeting's summary calls one entry, the figures', so its bound is the router's whole wait: the transcript is the
 *    transcript conversation the meeting conversation's record names;
 *  - a workflow's start that was not answered announces the meeting the records say it started, with what is left of
 *    its ring, rather than leaving a meeting running unannounced.
 */
import * as fs from 'fs';
import * as path from 'path';
import { routerSource } from '../helpers/router-source';

const SRC = path.join(__dirname, '..', '..', 'lambda', 'src');
const router = routerSource();
const fnOf = (name: string): string => {
  const start = router.search(new RegExp(`\\n(export )?(async )?function ${name}[(<]`));
  expect(start).toBeGreaterThan(-1);
  const next = router.slice(start + 10).search(/\n(export )?(async )?function /);
  return router.slice(start, next < 0 ? undefined : start + 10 + next);
};

describe('a meetings entry is called once', () => {
  it('its client makes one attempt', () => {
    const run = fs.readFileSync(path.join(SRC, 'lib', 'meeting-run.ts'), 'utf8');
    const client = run.slice(run.indexOf('function boundedClient('), run.indexOf('type Ok<T>'));
    expect(client).toContain('maxAttempts: 1,');
  });
});

describe("a meeting's summary", () => {
  it("calls the figures' entry alone, and reads its transcript conversation from the record", () => {
    const fn = fnOf('handleMeetingSummaryFired');
    expect(fn).toContain('const transcriptArn = transcriptConversationOf(record);');
    // A CALL HAS NO MEETING EVENTS, as its record says (`startedVia: 'call'`): its figures' entry is not called, and its summary reads its lines.
    expect(fn).toContain("const isCall = last?.startedVia === 'call';");
    expect(fn).toContain('const s = isCall ? null : await summarizeConversationMeeting(fn, firing.channelArn, firing.meetingId);');
    expect(fn).not.toMatch(/transcribeEndedMeeting|MEETING_RUN_FUNCTION/);
  });
});

describe("a workflow's start that was not answered", () => {
  it('is decided from the records: the meeting this assistant started here is announced, with what is left of its ring', () => {
    const fn = fnOf('startMeetingStep');
    expect(fn).toContain("if (!reached || (!started.ok && started.code === 'ENTRY_FAILED')) {");
    expect(fn).toContain('recovered = await meetingThisStepStarted(args.channelArn, botIdFromArn(args.botArn) ?? \'\');');
    expect(fn).toContain('const ring = recovered ? ringLeft(recovered.meeting) : ringOnStart(started.created, started.ringSeconds);');
    const found = fnOf('meetingThisStepStarted');
    expect(found).toContain("a.startedVia !== 'workflow' || a.createdBy !== botId");
  });
});
