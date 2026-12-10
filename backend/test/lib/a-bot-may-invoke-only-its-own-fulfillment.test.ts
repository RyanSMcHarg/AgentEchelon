/**
 * ONLY A PROVISIONED BOT'S OWN ALIAS MAY INVOKE ITS FULFILLMENT FUNCTION. A Lex code hook chooses the request attributes it
 * sends, and one decides whether the router posts a message itself (ADR-025), so a permission admitting Amazon Lex for the
 * whole account would let any bot in it reach that path. Each bot's permission names its alias's ARN and the account
 * (`allowLexToFulfill`), and every seed reconciles the function's permissions with the bots that fulfill through it
 * (`reconcileLexInvoke`): a missing one is granted, one whose bot is gone from the account is removed, and nothing is
 * removed on a read that merely failed.
 */
import { allowLexToFulfill, lexInvokeStatementId, revokeLexFulfill } from '../../lambda/src/lib/assistant-lex-bot';
import { reconcileLexInvoke, type ProvisionerClients } from '../../lambda/src/lib/assistant-provisioner';

const REGION = 'us-east-1';
const ACCOUNT = '123456789012';
const FN = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:AgentEchelonAssistants-premium-AgentHandler`;
const OTHER_FN = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:AgentEchelonAssistants-basic-AgentHandler`;
const alias = (botId: string) => `arn:aws:lex:${REGION}:${ACCOUNT}:bot-alias/${botId}/TSTALIASID`;
const named = (name: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(name), { name, ...extra });

type Sent = { name: string; input: Record<string, unknown> };

/** A function policy held in memory, answering the Lambda permission calls. */
function lambdaWith(initial: Record<string, string> = {}) {
  const policy = new Map(Object.entries(initial));
  const sent: Sent[] = [];
  const client = {
    send: jest.fn(async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const name = cmd.constructor.name;
      sent.push({ name, input: cmd.input });
      const sid = String(cmd.input.StatementId ?? '');
      if (name === 'AddPermissionCommand') {
        if (policy.has(sid)) throw named('ResourceConflictException');
        policy.set(sid, String(cmd.input.SourceArn));
        return {};
      }
      if (name === 'RemovePermissionCommand') {
        if (!policy.delete(sid)) throw named('ResourceNotFoundException');
        return {};
      }
      if (name === 'GetPolicyCommand') {
        if (!policy.size) throw named('ResourceNotFoundException');
        return { Policy: JSON.stringify({ Statement: [...policy].map(([Sid, src]) => ({ Sid, Principal: { Service: 'lexv2.amazonaws.com' }, Condition: { ArnLike: { 'AWS:SourceArn': src } } })) }) };
      }
      throw new Error(`unexpected ${name}`);
    }),
  };
  return { client, policy, sent };
}

/** Amazon Lex in memory: each bot's test alias names a function, or refuses this session, or throttles. */
function lexWith(bots: Record<string, string | Error>) {
  return {
    send: jest.fn(async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const name = cmd.constructor.name;
      if (name === 'ListBotsCommand') return { botSummaries: Object.keys(bots).map((botId) => ({ botId })) };
      if (name === 'DescribeBotAliasCommand') {
        const v = bots[String(cmd.input.botId)];
        if (v instanceof Error) throw v;
        return { botAliasLocaleSettings: { en_US: { codeHookSpecification: { lambdaCodeHook: { lambdaARN: v } } } } };
      }
      throw new Error(`unexpected ${name}`);
    }),
  };
}

const clientsOf = (lex: unknown, lambda: unknown) => ({ identity: { send: jest.fn() }, lex, lambda }) as unknown as ProvisionerClients;

describe('a bot is admitted to its fulfillment function by its own alias alone', () => {
  it('names the alias ARN, the account and Amazon Lex, under one statement per bot', async () => {
    const { client, sent } = lambdaWith();
    await allowLexToFulfill(client, { fulfillmentArn: FN, region: REGION, accountId: ACCOUNT, botId: 'BOT1', botAliasId: 'TSTALIASID' });
    expect(sent).toEqual([{
      name: 'AddPermissionCommand',
      input: {
        FunctionName: FN, StatementId: lexInvokeStatementId('BOT1'), Action: 'lambda:InvokeFunction',
        Principal: 'lexv2.amazonaws.com', SourceArn: alias('BOT1'), SourceAccount: ACCOUNT,
      },
    }]);
  });

  it('a statement already admitting this alias is kept; one admitting another source is replaced', async () => {
    const same = lambdaWith({ [lexInvokeStatementId('BOT1')]: alias('BOT1') });
    await allowLexToFulfill(same.client, { fulfillmentArn: FN, region: REGION, accountId: ACCOUNT, botId: 'BOT1', botAliasId: 'TSTALIASID' });
    expect(same.sent.map((s) => s.name)).toEqual(['AddPermissionCommand', 'GetPolicyCommand']);

    const stale = lambdaWith({ [lexInvokeStatementId('BOT1')]: 'arn:aws:lex:us-east-1:123456789012:bot-alias/BOT1/OTHERALIAS' });
    await allowLexToFulfill(stale.client, { fulfillmentArn: FN, region: REGION, accountId: ACCOUNT, botId: 'BOT1', botAliasId: 'TSTALIASID' });
    expect(stale.policy.get(lexInvokeStatementId('BOT1'))).toBe(alias('BOT1'));
  });

  it('removing a permission already gone succeeds', async () => {
    const { client } = lambdaWith();
    await expect(revokeLexFulfill(client, FN, 'GONE')).resolves.toBeUndefined();
  });
});

describe('every seed reconciles the function with the bots that fulfill through it', () => {
  it('grants each bot whose alias names the function, and none that names another or is another classification\'s', async () => {
    const lambda = lambdaWith();
    const lex = lexWith({ MINE: FN, ELSEWHERE: OTHER_FN, THEIRS: named('AccessDeniedException') });
    const out = await reconcileLexInvoke(clientsOf(lex, lambda.client), { fulfillmentArn: FN, region: REGION, account: ACCOUNT });
    expect(out).toEqual({ granted: ['MINE'], revoked: [] });
    expect([...lambda.policy.keys()]).toEqual([lexInvokeStatementId('MINE')]);
  });

  it('a bot already admitted is left as it is', async () => {
    const lambda = lambdaWith({ [lexInvokeStatementId('MINE')]: alias('MINE') });
    const out = await reconcileLexInvoke(clientsOf(lexWith({ MINE: FN }), lambda.client), { fulfillmentArn: FN, region: REGION, account: ACCOUNT });
    expect(out).toEqual({ granted: [], revoked: [] });
    expect(lambda.sent.map((s) => s.name)).toEqual(['GetPolicyCommand']);
  });

  it('removes a permission whose bot the account no longer lists', async () => {
    const lambda = lambdaWith({ [lexInvokeStatementId('DELETED')]: alias('DELETED') });
    const out = await reconcileLexInvoke(clientsOf(lexWith({}), lambda.client), { fulfillmentArn: FN, region: REGION, account: ACCOUNT });
    expect(out.revoked).toEqual(['DELETED']);
    expect(lambda.policy.size).toBe(0);
  });

  it('keeps the permission of a bot that is listed but cannot be read now', async () => {
    const lambda = lambdaWith({ [lexInvokeStatementId('MINE')]: alias('MINE') });
    const out = await reconcileLexInvoke(clientsOf(lexWith({ MINE: named('AccessDeniedException') }), lambda.client), { fulfillmentArn: FN, region: REGION, account: ACCOUNT });
    expect(out).toEqual({ granted: [], revoked: [] });
    expect(lambda.policy.has(lexInvokeStatementId('MINE'))).toBe(true);
  });

  it('a read that fails for any other reason fails the seed and changes nothing', async () => {
    const lambda = lambdaWith({ [lexInvokeStatementId('MINE')]: alias('MINE') });
    await expect(reconcileLexInvoke(clientsOf(lexWith({ MINE: named('ThrottlingException') }), lambda.client), { fulfillmentArn: FN, region: REGION, account: ACCOUNT }))
      .rejects.toThrow('ThrottlingException');
    expect(lambda.policy.has(lexInvokeStatementId('MINE'))).toBe(true);
  });
});
