/**
 * A VERSION'S FAN-OUTS ARE A BODY THE PROFILE STORE HOLDS, as its persona, pack and workflows are.
 *
 * The ops assistant's first look, with its incident process, passed the 4096-character SSM definition by its delegation block
 * alone. Offloaded, the definition keeps a pointer and each intent's leaf model and tools (`delegationReach`), which is all the
 * vend decides a leaf's session from: the vend reads the parameter and never the body. The version's `configId` is the same
 * either way, and a pointer that does not resolve is refused, never served as no fan-out.
 */
import { hydrateBodies, offloadBodies } from '../../lambda/src/lib/profile-bodies';
import { bodyFrom, resolveFromDefinition, type ProfileDefinition } from '../../lambda/src/lib/active-profile';
import { validateBody } from '../../lambda/src/lib/profile-lifecycle';
import { grantDefinitionOf } from '../../lambda/src/lib/assistant-grant';
import { leafDefinitionRefusal } from '../../lambda/src/lib/fan-out-leaf-session';
import { getModelCatalog } from '../../lib/config/model-strategy';
import { opsDelegation, OPS_FIRST_LOOK_INTENT } from '../../../demo/portable-assistants/ops-assistant-manifest';

const CATALOG = getModelCatalog('us-east-1', '123456789012');
const DELEGATION = opsDelegation();
const LEAF = DELEGATION[OPS_FIRST_LOOK_INTENT];

function store() {
  const objects = new Map<string, string>();
  const s3 = { send: async (cmd: { input: { Key: string; Body?: string } }) => {
    if (cmd.input.Body !== undefined) { objects.set(cmd.input.Key, cmd.input.Body); return {}; }
    const body = objects.get(cmd.input.Key);
    return { Body: body === undefined ? undefined : { transformToString: async () => body } };
  } };
  return { objects, deps: { s3: s3 as never, bucket: 'bodies' } };
}

const def = (): ProfileDefinition => JSON.parse(JSON.stringify({
  profileName: 'ops-premium', configId: 'cfg1', modelKey: 'sonnet',
  models: { default: 'sonnet', classifier: 'haiku', byIntent: {} },
  tools: [...LEAF.leafTools], delegation: DELEGATION,
})) as ProfileDefinition;

describe('a version\'s fan-outs', () => {
  it('are written to the store and read back whole, the definition keeping the pointer and each leaf\'s reach', async () => {
    const { objects, deps } = store();
    const stored = await offloadBodies(def(), deps);
    expect(stored.delegation).toBeUndefined();
    expect(stored.delegationRef).toEqual({ key: 'profiles/ops-premium/cfg1/delegation', configId: 'cfg1' });
    expect(JSON.parse(objects.get('profiles/ops-premium/cfg1/delegation')!)).toEqual(DELEGATION);
    expect(stored.delegationReach).toEqual({ [OPS_FIRST_LOOK_INTENT]: { leafModelKey: LEAF.leafModelKey, leafTools: LEAF.leafTools } });
    expect(JSON.stringify(stored)).not.toContain(LEAF.briefing.slice(0, 40));
    const hydrated = await hydrateBodies(stored, deps);
    expect(hydrated.delegation).toEqual(DELEGATION);
    expect(hydrated.delegationReach).toBeUndefined();
  });

  it('keep the version\'s id: the reach is envelope, never hashed', async () => {
    const { deps } = store();
    const hydrated = await hydrateBodies(await offloadBodies(def(), deps), deps);
    expect(bodyFrom(hydrated)).toEqual(bodyFrom(def()));
  });

  it('scope a leaf the same from the stored parameter as from the inline block', async () => {
    const { deps } = store();
    const stored = JSON.parse(JSON.stringify(await offloadBodies(def(), deps)));
    const leaf = { modelKey: LEAF.leafModelKey, tools: [LEAF.leafTools[0]] };
    expect(grantDefinitionOf(stored)?.delegation).toEqual(grantDefinitionOf(def())?.delegation);
    expect(leafDefinitionRefusal(grantDefinitionOf(stored) as never, leaf as never)).toBeUndefined();
  });

  it('DENY: the stored parameter allows no leaf tool the block does not name', async () => {
    const { deps } = store();
    const stored = JSON.parse(JSON.stringify(await offloadBodies(def(), deps)));
    const leaf = { modelKey: LEAF.leafModelKey, tools: ['search_corporate_travel'] };
    expect(leafDefinitionRefusal(grantDefinitionOf(stored) as never, leaf as never)).toMatch(/not the assistant's own|no fan-out/);
  });

  it('DENY: a pointer that does not resolve is refused, and an unhydrated one is never served', async () => {
    const { deps } = store();
    const stored = await offloadBodies(def(), deps);
    await expect(hydrateBodies({ ...stored, delegationRef: { key: 'profiles/ops-premium/cfg1/missing', configId: 'cfg1' } } as ProfileDefinition, deps))
      .rejects.toThrow(/Refusing to resolve the version without the fan-outs it declares/);
    expect(() => resolveFromDefinition(stored, 'ops-premium')).toThrow(/delegation pointer/);
  });

  it('stay inline where the deployment has no body store, as every body does', async () => {
    const kept = await offloadBodies(def(), { s3: undefined as never, bucket: '' });
    expect(kept.delegation).toEqual(DELEGATION);
    expect(kept.delegationRef).toBeUndefined();
    expect(kept.delegationReach).toBeUndefined();
  });
});

describe('the size a version is measured at', () => {
  // A body over the parameter's budget only through its fan-outs' briefings: what is stored is a pointer and the reach.
  const big = {
    modelKey: 'sonnet', tools: [...LEAF.leafTools],
    delegation: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`first_look_${i}`, LEAF])),
  };
  const sizeErrors = (errs: string[]) => errs.filter((e) => /SSM Standard-tier/.test(e));

  it('counts what is stored: with a body store, fan-outs that alone pass the budget are accepted', () => {
    const before = process.env.PROFILE_BODY_BUCKET;
    process.env.PROFILE_BODY_BUCKET = 'bodies';
    try {
      expect(sizeErrors(validateBody(big as never, CATALOG))).toEqual([]);
    } finally {
      if (before === undefined) delete process.env.PROFILE_BODY_BUCKET; else process.env.PROFILE_BODY_BUCKET = before;
    }
  });

  it('DENY: with no body store they stay inline, so the budget still refuses them', () => {
    const before = process.env.PROFILE_BODY_BUCKET;
    delete process.env.PROFILE_BODY_BUCKET;
    try {
      expect(sizeErrors(validateBody(big as never, CATALOG)).length).toBe(1);
    } finally {
      if (before !== undefined) process.env.PROFILE_BODY_BUCKET = before;
    }
  });
});
