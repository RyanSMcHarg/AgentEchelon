/**
 * A MANUAL STAGE READS ITS ROOM ON THE ROUTER'S OWN ROLE: `/arrived` and `/leaving` are sent inside a turn, after the turn
 * has taken the routed assistant's speak session, which holds no tag read. Whether the room is closed is read on the
 * router's own role, so an open room answers open and a closed one answers closed. DENY: the speak session's client is
 * never asked for the room's tags.
 */
const speak = jest.fn(async () => { throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' }); });
const own = jest.fn();

jest.mock('../../lambda/src/lib/router/router-env', () => ({
  ...jest.requireActual('../../lambda/src/lib/router/router-env'),
  chimeClient: { send: speak },
  routerRoleChimeClient: { send: own },
}));

import { manualStageDeps } from '../../lambda/src/lib/router/watch-events';
import { CLASSIFICATION_TAG } from '../../lambda/src/lib/channel-classification';
import { STATIC_CLASSIFICATION } from '../../lambda/src/lib/router/router-env';

const ROOM = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/visit';

beforeEach(() => { speak.mockClear(); own.mockReset(); });

it('an open room of this classification is open, read on the router\'s own role', async () => {
  own.mockResolvedValue({ Tags: [{ Key: CLASSIFICATION_TAG, Value: STATIC_CLASSIFICATION }] });
  expect(await manualStageDeps().closed(ROOM)).toBeUndefined();
  expect(own).toHaveBeenCalledTimes(1);
  expect(speak).not.toHaveBeenCalled();
});

it('an archived room is closed', async () => {
  own.mockResolvedValue({ Tags: [{ Key: CLASSIFICATION_TAG, Value: STATIC_CLASSIFICATION }, { Key: 'archived', Value: 'true' }] });
  expect(await manualStageDeps().closed(ROOM)).toBeTruthy();
  expect(speak).not.toHaveBeenCalled();
});
