/**
 * THE LINK FETCHER HOLDS NOTHING, AND STANDS ONLY WHERE IT IS DECLARED (DESIGN-URL-FETCH-TOOL sections 2 and 8).
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { UrlFetchStack } from '../lib/stacks/url-fetch-stack';
import { CAPABILITY_RESOURCES } from '../lib/stacks/agent-classification-common';
import { capabilityDefinition } from '../lib/config/capabilities';
import { linkReaderFor } from '../lambda/src/lib/link-reader-offer';
import { READ_LINK_TOOL, urlFetcherName } from '../lambda/src/lib/link-reading';

describe('the fetcher\'s stack', () => {
  const app = new cdk.App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const template = Template.fromStack(new UrlFetchStack(app, 'UrlFetch', { env: { account: '111122223333', region: 'us-east-1' } }));

  it('runs by its fixed name, outside any VPC, with its concurrency reserved', () => {
    const fns = template.findResources('AWS::Lambda::Function');
    const [fn] = Object.values(fns).map((r) => r.Properties);
    expect(Object.keys(fns)).toHaveLength(1);
    expect(fn.FunctionName).toBe(CAPABILITY_RESOURCES.urlFetcher);
    expect(fn.VpcConfig).toBeUndefined();
    expect(fn.ReservedConcurrentExecutions).toBe(5);
    expect(fn.Timeout).toBe(15);
  });

  it('DENY: its role holds no managed policy and names only its own log group', () => {
    const roles = Object.values(template.findResources('AWS::IAM::Role')).map((r) => r.Properties);
    expect(roles).toHaveLength(1);
    expect(roles[0].ManagedPolicyArns).toBeUndefined();
    const policies = Object.values(template.findResources('AWS::IAM::Policy')).map((r) => r.Properties.PolicyDocument.Statement).flat();
    expect(policies).toHaveLength(1);
    expect(policies[0].Action).toEqual(['logs:CreateLogStream', 'logs:PutLogEvents']);
    expect(JSON.stringify(policies[0].Resource)).toContain('UrlFetcherLogs');
    expect(template.findResources('AWS::IAM::ManagedPolicy')).toEqual({});
  });
});

describe('the url-fetch capability\'s attach point', () => {
  const stack = readFileSync(join(__dirname, '..', 'lib', 'stacks', 'assistant-profile-stack.ts'), 'utf8');

  it('names the processor\'s environment and its one invoke grant, built only where url-fetch is declared', () => {
    const named = capabilityDefinition('url-fetch')!.attaches.map((a) => a.change).join('\n');
    for (const words of ['READS_LINKS', 'ProcessorReadsLinks']) {
      expect(stack).toContain(words);
      expect(named).toContain(words);
    }
    const gate = stack.indexOf("props.capabilities?.includes('url-fetch')");
    expect(gate).toBeGreaterThan(0);
    expect(stack.indexOf("'ProcessorReadsLinks'")).toBeGreaterThan(gate);
    expect(stack.indexOf('processorEnv.READS_LINKS')).toBeGreaterThan(gate);
  });
});

describe('read_link is offered on a turn only where every condition holds', () => {
  const turn = { personText: 'Do I fit https://jobs.example.com/a/1 ?', personId: 'p-1', tools: [READ_LINK_TOOL], blocked: async () => false };
  afterEach(() => { delete process.env.READS_LINKS; delete process.env.DEPLOYMENT_FUNCTION_PREFIX; });
  const declare = () => { process.env.READS_LINKS = '1'; process.env.DEPLOYMENT_FUNCTION_PREFIX = 'AgentEchelon'; };

  it('names the fetcher the stack builds', () => {
    expect(urlFetcherName('AgentEchelon')).toBe('AgentEchelonUrlFetch-UrlFetcher');
    expect(CAPABILITY_RESOURCES.urlFetcher).toMatch(/UrlFetch-UrlFetcher$/);
  });

  it('is offered with the person\'s links where the fetcher is declared and the profile allows it', () => {
    declare();
    expect(linkReaderFor(turn).linkReader?.links).toEqual(['https://jobs.example.com/a/1']);
    expect(linkReaderFor({ ...turn, tools: undefined }).linkReader).toBeDefined();
  });

  it('DENY: no fetcher, a profile that does not allow it, no link, or no person offers nothing', () => {
    expect(linkReaderFor(turn)).toEqual({});
    declare();
    expect(linkReaderFor({ ...turn, tools: ['load_company_context'] })).toEqual({});
    expect(linkReaderFor({ ...turn, personText: 'no link here' })).toEqual({});
    expect(linkReaderFor({ ...turn, personId: '' })).toEqual({});
  });
});
