/**
 * THE OPS VERSION'S FIRST LOOK FANS OUT, AND ITS LEAVES REACH NOTHING OPS DOES NOT (DESIGN-MULTI-AGENT-STRANDS-RUNTIME section 6.5).
 *
 * Each edition's shipped Ops version, the body `npm run ops-assistant -- import` lands, declares a `delegation` block on the
 * intent an incident's first look runs. Activation's own check (`versionDelegationErrors`, inside `validateBody`) accepts it,
 * the leaf tools survive the turn's own narrowing at runtime (`toolsForIntent`, then `leafToolsFor`), and the same block is
 * refused the moment it names a tool, or a model, the version does not hold.
 */
import { EVERY_EDITION_CONVERSATION_TYPES } from '../../../demo/portable-assistants/service-team';
import { opsAssistantManifest, opsDelegation, OPS_FIRST_LOOK_INTENT } from '../../../demo/portable-assistants/ops-assistant-manifest';
import { integratedOpsAssistantManifest } from '../../../demo/portable-assistants/integrated/integrated-workflows';
import { INTEGRATED_CONVERSATION_TYPES } from '../../../demo/portable-assistants/integrated/deployment-config';
import { installDeploymentConversationTypes } from '../../lib/config/conversation-types';
import {
  versionDelegationErrors, leafToolsFor, isLeafTool, versionModelKeys, FAN_OUT_BRIEFING_MAX, type DelegationBlock,
} from '../../lambda/src/lib/fan-out-delegation';
import { validateBody } from '../../lambda/src/lib/profile-lifecycle';
import { parseIntentPack, toolsForIntent } from '../../lambda/src/lib/intent-pack';
import { getModelCatalog } from '../../lib/config/model-strategy';

beforeAll(() => installDeploymentConversationTypes(EVERY_EDITION_CONVERSATION_TYPES));
afterAll(() => installDeploymentConversationTypes({}));

const CATALOG = getModelCatalog('us-east-1', '111122223333');
const editions = [
  ['the client edition', () => opsAssistantManifest()],
  ['the integrated edition', () => integratedOpsAssistantManifest()],
] as const;

describe.each(editions)('%s Ops version', (_label, manifestOf) => {
  const body = manifestOf().body;
  const block = body.delegation?.[OPS_FIRST_LOOK_INTENT] as DelegationBlock;

  it('declares the first look\'s fan-out: two read-only investigations on a model the version already answers on', () => {
    expect(body.delegation).toEqual(opsDelegation());
    expect(Object.keys(body.delegation ?? {})).toEqual([OPS_FIRST_LOOK_INTENT]);
    expect(block.maxLeaves).toBe(2);
    expect(block.leafTools).toEqual(['read_deployment_health', 'load_company_context']);
    expect(block.leafTools.every(isLeafTool)).toBe(true);
    expect(versionModelKeys(body)).toContain(block.leafModelKey);
    expect(block.briefing.length).toBeLessThanOrEqual(FAN_OUT_BRIEFING_MAX);
    // The intent it fans out on is one the version's own pack declares: no new intent is invented for it.
    expect((body.intentPack?.intents ?? []).map((i) => i.key)).toContain(OPS_FIRST_LOOK_INTENT);
  });

  it('passes activation: versionDelegationErrors and validateBody find nothing in the delegation block', () => {
    expect(versionDelegationErrors(body)).toEqual([]);
    expect(validateBody(body, CATALOG as never).filter((e) => e.startsWith('delegation'))).toEqual([]);
  });

  it('the leaves keep both tools after the turn narrows to the intent, so neither investigation runs empty', () => {
    const turnTools = toolsForIntent(OPS_FIRST_LOOK_INTENT, body.tools, parseIntentPack(JSON.stringify(body.intentPack)));
    expect(leafToolsFor(block, turnTools)).toEqual(['read_deployment_health', 'load_company_context']);
  });

  it('DENY: the same block naming a tool the version does not hold is refused at activation', () => {
    const withoutRunbook = { ...body, tools: (body.tools ?? []).filter((t) => t !== 'load_company_context') };
    expect(versionDelegationErrors(withoutRunbook).join('\n')).toMatch(/'load_company_context', which is not one of this assistant's tools/);
    expect(validateBody(withoutRunbook, CATALOG as never).join('\n')).toMatch(/'load_company_context', which is not one of this assistant's tools/);
  });

  it('DENY: a tool Ops holds that changes or posts something is refused as a leaf tool', () => {
    const posting = { ...body, delegation: { [OPS_FIRST_LOOK_INTENT]: { ...block, leafTools: [...block.leafTools, 'publish_dashboard'] } } };
    expect(body.tools).toContain('publish_dashboard');
    expect(versionDelegationErrors(posting).join('\n')).toMatch(/'publish_dashboard', which a leaf may not run/);
  });

  it('DENY: a leaf model the version does not answer on is refused', () => {
    const outside = { ...body, delegation: { [OPS_FIRST_LOOK_INTENT]: { ...block, leafModelKey: 'gpt_oss_120b' } } };
    expect(versionModelKeys(body)).not.toContain('gpt_oss_120b');
    expect(versionDelegationErrors(outside).join('\n')).toMatch(/leafModelKey 'gpt_oss_120b' is not a model this version answers on/);
  });
});
