/**
 * A DEADLINE SCHEDULE TARGETS THE ROUTER'S WORKFLOWS FUNCTION (DESIGN-ROUTER-DECOMPOSITION section 5 and step 4).
 *
 * `aeDeadline` is the workflows function's kind, and the turn function refuses it, so every schedule fires the workflows
 * function whichever function asked for it: the name the turn function is given, else the workflows function's own. The
 * scheduler role invokes that function alone, and only the workflows role may create a schedule.
 */
import * as fs from 'fs';
import * as path from 'path';
import { deadlineWiringFor } from '../../lambda/src/lib/router/deadlines';

const CHANNEL = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/c';
const KEYS = ['AWS_REGION', 'AWS_LAMBDA_FUNCTION_NAME', 'ROUTER_WORKFLOWS_FUNCTION', 'EVENT_DEADLINE_GROUP', 'EVENT_DEADLINE_ROLE_ARN'] as const;
let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  process.env.AWS_REGION = 'us-east-1';
  process.env.EVENT_DEADLINE_GROUP = 'agent-echelon-standard-event-deadlines';
  process.env.EVENT_DEADLINE_ROLE_ARN = 'arn:aws:iam::111122223333:role/sched';
});
afterEach(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

describe('a deadline schedule targets the workflows function', () => {
  it('from the workflows function, its own ARN', () => {
    process.env.AWS_LAMBDA_FUNCTION_NAME = 'AgentEchelonAssistants-standard-RouterWorkflows4FD5-EfGh';
    delete process.env.ROUTER_WORKFLOWS_FUNCTION;
    expect(deadlineWiringFor(CHANNEL)?.routerArn).toBe('arn:aws:lambda:us-east-1:111122223333:function:AgentEchelonAssistants-standard-RouterWorkflows4FD5-EfGh');
  });

  it('from the turn function, the workflows function it is given, never itself', () => {
    process.env.AWS_LAMBDA_FUNCTION_NAME = 'AgentEchelonAssistants-standard-AgentHandlerB0E9-AbCd';
    process.env.ROUTER_WORKFLOWS_FUNCTION = 'AgentEchelonAssistants-standard-RouterWorkflows4FD5-EfGh';
    expect(deadlineWiringFor(CHANNEL)?.routerArn).toMatch(/:function:AgentEchelonAssistants-standard-RouterWorkflows4FD5-EfGh$/);
  });

  it('no wiring where the stack declares no schedule group', () => {
    delete process.env.EVENT_DEADLINE_GROUP;
    process.env.AWS_LAMBDA_FUNCTION_NAME = 'x';
    expect(deadlineWiringFor(CHANNEL)).toBeNull();
  });

  it('the stack gives the schedule group, the scheduler role and its invoke to the workflows function alone', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../lib/stacks/assistant-profile-stack.ts'), 'utf8');
    expect(src).toMatch(/sid: 'FireThisClassificationsRouter',[\s\S]{0,200}resources: \[routerWorkflows\.functionArn\]/);
    expect(src).toContain("routerWorkflows.addEnvironment('EVENT_DEADLINE_GROUP', deadlineGroupName);");
    expect(src).toContain("routerWorkflows.addEnvironment('EVENT_DEADLINE_ROLE_ARN', deadlineRole.roleArn);");
    expect(src).not.toMatch(/agentHandler\.addEnvironment\('EVENT_DEADLINE_/);
    expect(src).toMatch(/workflowsStatements\.push\(\s*new iam\.PolicyStatement\(\{\s*sid: 'ManageThisClassificationsDeadlines'/);
  });
});
