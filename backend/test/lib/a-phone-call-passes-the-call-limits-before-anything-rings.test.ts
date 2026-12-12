/**
 * A phone call passes the deployment's call limits before anything rings (`pstn-audio-call.ts`, `admitCall` and `releaseCall`):
 * calls a number makes in an hour, calls at once, minutes an hour, and the operator's switch. A reading that fails refuses the
 * call, and the table never holds a number.
 */
const rows = new Map<string, number>();
const written: string[] = [];
let failStore = false;
let breaker: string | null = null;
let breakerFails = false;

jest.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: jest.fn(() => ({
    send: async (cmd: { kind: string; input: { Key: { pk: { S: string } }; ExpressionAttributeValues?: Record<string, { N: string }> } }) => {
      if (failStore) throw Object.assign(new Error('x'), { name: 'ProvisionedThroughputExceededException' });
      const pk = cmd.input.Key.pk.S;
      written.push(pk);
      if (cmd.kind === 'get') return rows.has(pk) ? { Item: { count: { N: String(rows.get(pk)) } } } : {};
      const next = (rows.get(pk) ?? 0) + Number(cmd.input.ExpressionAttributeValues![':by'].N);
      rows.set(pk, next);
      return { Attributes: { count: { N: String(next) } } };
    },
  })),
  GetItemCommand: jest.fn((input) => ({ kind: 'get', input })),
  UpdateItemCommand: jest.fn((input) => ({ kind: 'update', input })),
}), { virtual: true });

jest.mock('@aws-sdk/client-ssm', () => ({
  SSMClient: jest.fn(() => ({
    send: async () => {
      if (breakerFails) throw Object.assign(new Error('x'), { name: 'ThrottlingException' });
      if (breaker === null) throw Object.assign(new Error('x'), { name: 'ParameterNotFound' });
      return { Parameter: { Value: breaker } };
    },
  })),
  GetParameterCommand: jest.fn((input) => input),
}), { virtual: true });

import { admitCall, releaseCall, DEFAULT_PSTN_LIMITS, PSTN_ROW_PREFIX } from '../../lambda/src/pstn-audio-call';

const NUMBER = '+12065550123';
const AT = Date.UTC(2026, 11, 10, 15, 30);
const limits = { callsPerNumberPerHour: 2, concurrentCalls: 2, callMinutesPerHour: 10 };

beforeEach(() => {
  rows.clear(); written.length = 0; failStore = false; breaker = null; breakerFails = false;
  process.env.PSTN_ABUSE_TABLE = 'abuse';
  process.env.PSTN_BREAKER_PARAM = '/ae/pstn-audio/customer/breaker';
});

describe('the call limits', () => {
  it('defaults to five calls a number an hour, five at once, sixty minutes an hour', () => {
    expect(DEFAULT_PSTN_LIMITS).toEqual({ callsPerNumberPerHour: 5, concurrentCalls: 5, callMinutesPerHour: 60 });
  });

  it('refuses a number past its calls this hour, and admits another number', async () => {
    expect(await admitCall(NUMBER, 'customer', limits, AT)).toBeUndefined();
    await releaseCall('customer', 1, AT);
    expect(await admitCall(NUMBER, 'customer', limits, AT)).toBeUndefined();
    await releaseCall('customer', 1, AT);
    expect(await admitCall(NUMBER, 'customer', limits, AT)).toBe('number');
    expect(await admitCall('+12065550199', 'customer', limits, AT)).toBeUndefined();
  });

  it('refuses a call past the calls in progress, and gives the place back when one ends', async () => {
    expect(await admitCall('+12065550001', 'customer', limits, AT)).toBeUndefined();
    expect(await admitCall('+12065550002', 'customer', limits, AT)).toBeUndefined();
    expect(await admitCall('+12065550003', 'customer', limits, AT)).toBe('concurrent');
    await releaseCall('customer', 1, AT);
    expect(await admitCall('+12065550004', 'customer', limits, AT)).toBeUndefined();
  });

  it('refuses every call once the hour\'s minutes reach the limit', async () => {
    await releaseCall('customer', 10, AT);
    expect(await admitCall(NUMBER, 'customer', limits, AT)).toBe('minutes');
  });

  it('refuses every call while the operator\'s switch is open, and admits once it is closed', async () => {
    breaker = 'open';
    expect(await admitCall(NUMBER, 'customer', limits, AT)).toBe('breaker-open');
    breaker = 'closed';
    expect(await admitCall(NUMBER, 'customer', limits, AT)).toBeUndefined();
  });

  it('fails closed: a store or a switch that cannot be read refuses the call', async () => {
    failStore = true;
    expect(await admitCall(NUMBER, 'customer', limits, AT)).toBe('unreadable');
    failStore = false;
    breakerFails = true;
    expect(await admitCall(NUMBER, 'customer', limits, AT)).toBe('unreadable');
  });

  it('writes only pstn- rows, and no row holds the number', async () => {
    await admitCall(NUMBER, 'customer', limits, AT);
    await admitCall(undefined, 'customer', limits, AT);
    await releaseCall('customer', 3, AT);
    expect(written.length).toBeGreaterThan(4);
    for (const pk of written) {
      expect(pk.startsWith(PSTN_ROW_PREFIX)).toBe(true);
      expect(pk).not.toMatch(/2065550123/);
    }
  });

  it('a place given back never counts below none', async () => {
    await releaseCall('customer', 1, AT);
    expect(rows.get('pstn-live#customer')).toBe(0);
  });
});
