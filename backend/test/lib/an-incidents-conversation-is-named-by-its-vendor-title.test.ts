/**
 * AN INCIDENT'S CONVERSATION IS NAMED BY ITS VENDOR TITLE, AND ITS MESSAGES BY ITS NUMBER (ADR-069 decision 13).
 *
 * A PagerDuty incident's title is text someone wrote in PagerDuty, so it names only the conversation opened for the incident,
 * which people read and no prompt does. What an assistant says and a model reads names the incident by PagerDuty's own number
 * ('PagerDuty #9'), never by the event's type. What this proves:
 *  - the receiver keeps the number and title on its own record, written before the fact is published, and never on the bus;
 *  - a confirmed fact reads them from the record alone, and a record holding anything else reads neither;
 *  - the record's label is the `conversation-name` template's `label.record.<vendor>` section, and a vendor it names none for has none;
 *  - DENY: the title is never one of the run's values: it rides beside the run as `roomName`, the creator names the room with it and
 *    nothing else, and the room's subject stays the label.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { connectorRecordConfirms } from '../../lambda/src/lib/connector-fact-record';
import { templateLine } from '../../lambda/src/lib/message-lines';
import { CONVERSATION_NAME_TEMPLATE } from '../../lambda/src/lib/conversation-name';

const SRC = join(__dirname, '..', '..', 'lambda', 'src');
const read = (...p: string[]) => readFileSync(join(SRC, ...p), 'utf8');
const claim = { connectorId: 'pagerduty', eventId: 'evt-1', classification: 'premium', detailType: 'pagerduty.incident.trigger', recordId: 'PINC1' };
const record = (over: Record<string, unknown> = {}) => ({
  state: 'published', factClassification: 'premium', factVendor: 'pagerduty', factType: 'incident.trigger', factRecordId: 'PINC1', publishedAt: 1_800_000_000, admittedRoles: [], ...over,
});
const confirm = (rec: Record<string, unknown>) => connectorRecordConfirms(claim, { table: async () => 'replay', get: async () => rec });

describe('the receiver keeps what people call the record, on the record alone', () => {
  it('writes the number and title with the record, before the fact is published, and publishes neither', () => {
    const src = read('connector-ingest.ts');
    expect(src).toContain("factRecordNumber = :num");
    expect(src).toContain("factRecordTitle = :title");
    expect(src.indexOf('factRecordTitle = :title')).toBeLessThan(src.indexOf('await deps.publish({'));
    const publish = src.slice(src.indexOf('await deps.publish({'), src.indexOf('});', src.indexOf('await deps.publish({')));
    expect(publish).not.toMatch(/shown|title|number/i);
  });

  it('a confirmed fact reads them from the record, and drops what is not a positive integer or readable text', async () => {
    expect(await confirm(record({ factRecordNumber: 9, factRecordTitle: 'Checkout latency high' }))).toMatchObject({ recordNumber: 9, recordTitle: 'Checkout latency high' });
    const bad = await confirm(record({ factRecordNumber: '9', factRecordTitle: '  ' }));
    expect(bad).toBeDefined();
    expect(bad).not.toHaveProperty('recordNumber');
    expect(bad).not.toHaveProperty('recordTitle');
    expect((await confirm(record({ factRecordTitle: '<b>Down</b>' })))?.recordTitle).toBe('b Down /b');
  });
});

describe('the record is said by its number', () => {
  it("PagerDuty's record is 'PagerDuty #<number>', from the template a builder rewords", () => {
    expect(templateLine(CONVERSATION_NAME_TEMPLATE, undefined, { section: 'label.record.pagerduty', values: { number: '9' } })).toBe('PagerDuty #9');
  });

  it('a vendor the template names no record label for has none, so the label falls back as before', () => {
    expect(templateLine(CONVERSATION_NAME_TEMPLATE, undefined, { section: 'label.record.salesforce', values: { number: '9' } })).toBe('');
  });
});

describe('DENY: the title is never a value of the run', () => {
  it('the router reads the title only into `roomName`, and the label only from the number', () => {
    const src = read('lib', 'router', 'watch-events.ts');
    const uses = [...src.matchAll(/recordTitle/g)].map((m) => src.slice(src.lastIndexOf('\n', m.index), src.indexOf('\n', m.index)));
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) expect(line).toMatch(/const roomName = fact \? .*\|\| fact\.record\.recordTitle : undefined;|The record's title is never read here/);
    const label = src.slice(src.indexOf('export async function recordLabelOf'), src.indexOf('\n}\n', src.indexOf('export async function recordLabelOf')));
    expect(label).toContain('record.recordNumber');
    expect(label).not.toContain('recordTitle');
  });

  it('the open step hands it to the creator beside the label, and the creator names the room with it, never the subject', () => {
    const runs = read('lib', 'router', 'workflow-runs.ts');
    expect(runs).toContain('...(ctx.roomName ? { roomName: ctx.roomName } : {}),');
    expect(runs).not.toMatch(/values[^\n]*roomName|roomName[^\n]*values/);
    const creator = read('typed-conversation-from-event.ts');
    const naming = creator.slice(creator.indexOf('async function openedRoomNaming('), creator.indexOf('\n}\n', creator.indexOf('async function openedRoomNaming(')));
    expect(naming).toContain('conversationNameText(detail.roomName)');
    const subject = naming.slice(naming.lastIndexOf('subject:'));
    expect(subject).not.toContain('roomName');
    expect(subject).not.toContain('titled');
  });
});
