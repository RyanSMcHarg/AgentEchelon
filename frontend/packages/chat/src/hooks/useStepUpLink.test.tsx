/**
 * A SIGN-IN LINK OPENS THE DECISION IT HELD (`useStepUpLink.ts`, DESIGN-CONNECTOR-PERSON-MESSAGES section 7).
 *
 * The link is spent for the signed-in person, its conversation opened, and the decision put in that conversation's composer for
 * the person's own send. Nothing is sent by the hook, a refused link opens nothing, and the token leaves the address either way.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, cleanup, waitFor } from '@testing-library/react';
import { useStepUpLink } from './useStepUpLink';
import * as service from '../services/stepUpService';

vi.mock('../services/stepUpService', async (original) => ({ ...(await original<typeof import('../services/stepUpService')>()), spendStepUp: vi.fn() }));
const spendMock = service.spendStepUp as unknown as ReturnType<typeof vi.fn>;
import { readDraft } from '../services/composerCache';

const TOKEN = 'A'.repeat(43);
const USER = 'arn:aws:chime:us-east-1:111122223333:app-instance/test/user/tech-1';
const ROOM = 'arn:aws:chime:us-east-1:111122223333:app-instance/test/channel/visit-1';

function Opener({ select }: { select: (id: string) => Promise<void> }) {
  useStepUpLink(true, USER, select);
  return null;
}

beforeEach(() => { window.history.replaceState({}, '', `/?stepUp=${TOKEN}`); localStorage.clear(); });
afterEach(() => { cleanup(); spendMock.mockReset(); });

describe('a sign-in link opens the decision it held', () => {
  it('spends the link, opens its conversation and puts the decision in its composer, sending nothing', async () => {
    spendMock.mockResolvedValue({ channelArn: ROOM, decision: 'manual-stage', pending: '/arrived' });
    const select = vi.fn(async () => undefined);
    render(<Opener select={select} />);
    await waitFor(() => expect(select).toHaveBeenCalledWith('visit-1'));
    expect(spendMock).toHaveBeenCalledWith(TOKEN);
    expect(readDraft('tech-1', 'visit-1')?.draft.text).toBe('/arrived');
    expect(window.location.search).not.toContain('stepUp');
  });

  it('DENY: a refused link opens nothing and leaves no draft, and the token still leaves the address', async () => {
    spendMock.mockResolvedValue(null);
    const select = vi.fn(async () => undefined);
    render(<Opener select={select} />);
    await waitFor(() => expect(service.spendStepUp).toHaveBeenCalled());
    expect(select).not.toHaveBeenCalled();
    expect(readDraft('tech-1', 'visit-1')).toBeUndefined();
    expect(window.location.search).not.toContain('stepUp');
  });

  it('reads only a well-formed token', () => {
    expect(service.stepUpTokenOf(`?stepUp=${TOKEN}`)).toBe(TOKEN);
    expect(service.stepUpTokenOf('?stepUp=short')).toBeNull();
    expect(service.stepUpTokenOf('?conversation=visit-1')).toBeNull();
  });
});
