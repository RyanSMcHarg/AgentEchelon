/**
 * A RECORD'S LABEL LINKS TO ITS RECORD, IN CHAT ALONE.
 *
 * A message that names the record a run started from ('PagerDuty #11') says it as a link to the vendor's own page for it, where the run
 * holds that link (`record_link`, as the receiver recorded it) or the conversation's status message recorded it on the conversation's
 * row. Only the chat section links: an email subject says the label alone. A link not of the safe shape (`RECORD_LINK`) links nothing.
 */
const mockReadStatusMessage = jest.fn();
jest.mock('../../lambda/src/lib/channel-context-client', () => ({
  ...jest.requireActual('../../lambda/src/lib/channel-context-client'),
  readStatusMessage: (...a: unknown[]) => mockReadStatusMessage(...a),
}));

import { linkedRecordLabel, renderRunWritten } from '../../lambda/src/lib/router/workflow-runs';
import { routerVariables } from '../../lambda/src/lib/router/router-templates';
import { shippedMessageTemplate } from '../../lambda/src/lib/shipped-message-templates';

const LINK = 'https://example.pagerduty.com/incidents/Q1ABC23DEF';
const ROOM = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst/channel/inc-11';
/** The shipped owner task where no meetings are declared: its chat line and its email subject both say `label`. */
const written = shippedMessageTemplate('incident-owner-task-no-call');
const first = (s: string) => s.split(/\r?\n/)[0];

const render = (values: Record<string, string>) => renderRunWritten({ written: written as never, resolver: routerVariables(undefined), audience: 'room', channelArn: ROOM, to: [], values });

beforeEach(() => mockReadStatusMessage.mockReset().mockResolvedValue(undefined));

describe('the label the chat line says links to the record', () => {
  it('where the run holds the record link: the chat line links, the email subject does not', async () => {
    const { content, rendered } = await render({ label: 'PagerDuty #11', record_link: LINK });
    expect(first(content)).toBe(`You own the incident for [PagerDuty #11](${LINK}). It stays open until you resolve it with the button on this card.`);
    expect(rendered.ok && rendered.sections['email.subject']).toBe('You own the incident for PagerDuty #11');
    expect(mockReadStatusMessage).not.toHaveBeenCalled();
  });

  it("where only the conversation's status message recorded it, that link is read", async () => {
    mockReadStatusMessage.mockResolvedValue({ values: { record_link: LINK } });
    expect(first((await render({ label: 'PagerDuty #11' })).content)).toContain(`You own the incident for [PagerDuty #11](${LINK}).`);
    expect(mockReadStatusMessage).toHaveBeenCalledWith(ROOM);
  });

  it('a row that cannot be read links nothing, and the line is said', async () => {
    mockReadStatusMessage.mockRejectedValue(new Error('unreadable'));
    expect(first((await render({ label: 'PagerDuty #11' })).content)).toMatch(/^You own the incident for PagerDuty #11. /);
  });

  it.each([
    ['not https', 'http://example.pagerduty.com/incidents/Q1'],
    ['carrying what closes a link', `${LINK})[x](https://evil.example`],
  ])('DENY: a record link %s links nothing', async (_why, link) => {
    expect(first((await render({ label: 'PagerDuty #11', record_link: link })).content)).toMatch(/^You own the incident for PagerDuty #11. /);
    expect(linkedRecordLabel({ label: 'PagerDuty #11', record_link: link })).toBeUndefined();
  });

  it("DENY: a label cannot close the link it is said in", () => {
    expect(linkedRecordLabel({ label: 'a](https://evil.example) [b', record_link: LINK })).toBe(`[a  https://evil.example   b](${LINK})`);
  });
});

describe("a conversation a workflow opened holds the opening run's record link", () => {
  const read = (p: string) => require('fs').readFileSync(require('path').join(__dirname, '../../lambda/src', p), 'utf8') as string;
  it('the creator names it to the router, only of the safe shape', () => {
    expect(read('typed-conversation-from-event.ts')).toContain("...(typeof detail.continueRun?.values?.[RECORD_LINK_VALUE] === 'string' && RECORD_LINK.test(detail.continueRun.values[RECORD_LINK_VALUE]) ? { recordLink: detail.continueRun.values[RECORD_LINK_VALUE] } : {}),");
  });
  it('the router sets it as the opened run\'s value, only where a workflow opened it and only of the safe shape', () => {
    const src = read('lib/router/person-events.ts');
    expect(src).toContain("const recordLink = openedBy === 'workflow' && typeof req.recordLink === 'string' && RECORD_LINK.test(req.recordLink) ? req.recordLink : '';");
    expect(src).toContain('...(recordLink ? { [RECORD_LINK_VALUE]: recordLink } : {}) },');
  });
});
