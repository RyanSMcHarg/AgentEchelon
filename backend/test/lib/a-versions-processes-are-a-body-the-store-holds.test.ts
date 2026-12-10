/**
 * A VERSION'S PROCESSES ARE A BODY THE PROFILE STORE HOLDS, as its persona, pack, workflows and fan-outs are (DESIGN-PROCESSES
 * section 4.2; SPEC-PORTABLE-PROFILES, "Where it lives").
 *
 * The ops assistant's integrated edition, with its incident process inline, measured 4122 characters, over the 4096-character
 * SSM definition, so importing the process was refused. Offloaded, the definition keeps the pointer alone. The router reads the
 * processes hydrated; the console listing and the trigger panel read the stored parameter and follow the pointer to that body,
 * and only to that body. The version's `configId` is the same either way, and a pointer that does not resolve, or that names
 * another key, is refused, never read as no process.
 */
import { hydrateBodies, offloadBodies, storedProcessesOf } from '../../lambda/src/lib/profile-bodies';
import { bodyFrom, resolveFromDefinition, type ProfileDefinition } from '../../lambda/src/lib/active-profile';
import { activeProcessesListedOf, storageBoundaryError, validateBody } from '../../lambda/src/lib/profile-lifecycle';
import { type VersionProcess } from '../../lambda/src/lib/event-workflow';
import { processEditionOf } from '../../lambda/src/lib/process-start';
import { ssmJsonValue } from '../../lambda/src/lib/ssm-json-value';
import { getModelCatalog } from '../../lib/config/model-strategy';
import { OPS_ASSISTANT } from '../../../demo/portable-assistants/ops-assistant-manifest';
import { opsAssistantManifest, opsIncidentProcessManifest } from '../../../demo/portable-assistants/ops-assistant-manifest';
import { integratedOpsAssistantManifest, integratedOpsIncidentProcessManifest } from '../../../demo/portable-assistants/integrated/integrated-workflows';

const CATALOG = getModelCatalog('us-east-1', '123456789012');
const PROCESS: VersionProcess = {
  label: 'Incident response', description: 'From the alarm to the review.', workflows: ['ops-room'],
  metrics: [{ id: 'review-2d', label: 'Review within 2 days', workflow: 'ops-room', step: 'review', within: 'P2D' }],
};

function store() {
  const objects = new Map<string, string>();
  const read: string[] = [];
  const s3 = { send: async (cmd: { input: { Key: string; Body?: string } }) => {
    if (cmd.input.Body !== undefined) { objects.set(cmd.input.Key, cmd.input.Body); return {}; }
    read.push(cmd.input.Key);
    const body = objects.get(cmd.input.Key);
    return { Body: body === undefined ? undefined : { transformToString: async () => body } };
  } };
  return { objects, read, deps: { s3: s3 as never, bucket: 'bodies' } };
}

const def = (): ProfileDefinition => JSON.parse(JSON.stringify({
  profileName: 'ops-premium', configId: 'cfg1', modelKey: 'sonnet',
  models: { default: 'sonnet', classifier: 'haiku', byIntent: {} },
  processes: { 'incident-response': PROCESS },
})) as ProfileDefinition;

describe('a version\'s processes', () => {
  it('are written to the store and read back whole, the definition keeping the pointer alone', async () => {
    const { objects, deps } = store();
    const stored = await offloadBodies(def(), deps);
    expect(stored.processes).toBeUndefined();
    expect(stored.processesRef).toEqual({ key: 'profiles/ops-premium/cfg1/processes', configId: 'cfg1' });
    expect(JSON.parse(objects.get('profiles/ops-premium/cfg1/processes')!)).toEqual({ 'incident-response': PROCESS });
    expect(JSON.stringify(stored)).not.toContain('Incident response');
    const hydrated = await hydrateBodies(stored, deps);
    expect(hydrated.processes).toEqual({ 'incident-response': PROCESS });
    expect(hydrated.processesRef).toBeUndefined();
  });

  it('keep the version\'s id and each process\'s edition', async () => {
    const { deps } = store();
    const hydrated = await hydrateBodies(await offloadBodies(def(), deps), deps);
    expect(bodyFrom(hydrated)).toEqual(bodyFrom(def()));
    expect(processEditionOf(hydrated.processes!['incident-response'])).toBe(processEditionOf(PROCESS));
  });

  it('are listed for the console the same from the stored parameter as from an older inline definition, reading only the processes body', async () => {
    const { deps, read } = store();
    const stored = JSON.stringify(await offloadBodies(def(), deps));
    const fromBody = await activeProcessesListedOf(stored, deps);
    expect(fromBody).toEqual(await activeProcessesListedOf(JSON.stringify(def()), deps));
    expect(fromBody['incident-response']).toEqual({ label: 'Incident response', description: 'From the alarm to the review.', edition: processEditionOf(PROCESS), workflows: ['ops-room'], metrics: PROCESS.metrics });
    expect(read).toEqual(['profiles/ops-premium/cfg1/processes']);
  });

  it('a definition with no processes reads no body', async () => {
    const { deps, read } = store();
    const { processes: _none, ...rest } = def();
    expect(await storedProcessesOf(rest as ProfileDefinition, deps)).toEqual({});
    expect(read).toEqual([]);
  });

  it('DENY: a pointer that does not resolve is refused, never read as no process, and an unhydrated one is never served', async () => {
    const { deps } = store();
    const stored = await offloadBodies(def(), deps);
    await expect(hydrateBodies({ ...stored, processesRef: { key: 'profiles/ops-premium/cfg1/missing', configId: 'cfg1' } } as ProfileDefinition, deps))
      .rejects.toThrow(/Refusing to resolve the version without the processes it declares/);
    // Read from a store that never held the body: refused, not an empty listing.
    await expect(storedProcessesOf(stored, store().deps)).rejects.toThrow(/could not be read/);
    expect(() => resolveFromDefinition(stored, 'ops-premium')).toThrow(/processes pointer/);
  });

  it('DENY: a pointer to any key but the version\'s own processes body is refused before any read', async () => {
    const { deps, read } = store();
    const stored = await offloadBodies(def(), deps);
    for (const key of ['profiles/ops-premium/cfg1/persona', 'profiles/advisor-premium/cfg1/processes', 'profiles/ops-premium/cfg2/processes']) {
      await expect(storedProcessesOf({ ...stored, processesRef: { key, configId: 'cfg1' } }, deps)).rejects.toThrow(/not its own processes key/);
    }
    expect(read).toEqual([]);
  });

  it('stay inline where the deployment has no body store, as every body does', async () => {
    const kept = await offloadBodies(def(), { s3: undefined as never, bucket: '' });
    expect(kept.processes).toEqual({ 'incident-response': PROCESS });
    expect(kept.processesRef).toBeUndefined();
  });
});

describe('the size a version is measured at', () => {
  const sizeErrors = (errs: string[]) => errs.filter((e) => /SSM Standard-tier/.test(e));
  const withStore = <T>(fn: () => T): T => {
    const before = process.env.PROFILE_BODY_BUCKET;
    process.env.PROFILE_BODY_BUCKET = 'bodies';
    try { return fn(); } finally { if (before === undefined) delete process.env.PROFILE_BODY_BUCKET; else process.env.PROFILE_BODY_BUCKET = before; }
  };
  // A body over the parameter's budget only through its processes' descriptions: what is stored is a pointer.
  const big = {
    modelKey: 'sonnet',
    processes: Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`p${i}`, { ...PROCESS, description: 'x'.repeat(1200) }])),
  };

  it('counts what is stored: with a body store, processes that alone pass the budget are accepted', () => {
    expect(withStore(() => sizeErrors(validateBody(big as never, CATALOG)))).toEqual([]);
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

describe('each Ops edition, with its incident process, is a definition the parameter stores', () => {
  // THE DEFINITION THE IMPORT WRITES: the edition's manifest body with its process landed in it, under a configId and the
  // provenance the import records, offloaded as `putDefinition` offloads it, measured as it is sent.
  const storedSize = async (manifest: ReturnType<typeof opsAssistantManifest>, proc: ReturnType<typeof opsIncidentProcessManifest>) => {
    const { deps } = store();
    const def = {
      ...manifest.body, profileName: OPS_ASSISTANT, configId: 'a'.repeat(12), provenance: manifest.provenance,
      processes: { [proc.processName]: proc.process },
    } as unknown as ProfileDefinition;
    const stored = await offloadBodies(def, deps);
    return { stored, size: ssmJsonValue(stored).length, inline: ssmJsonValue({ ...stored, processesRef: undefined, processes: def.processes }).length };
  };

  for (const [edition, manifest, proc] of [
    ['client', opsAssistantManifest, opsIncidentProcessManifest],
    ['integrated', integratedOpsAssistantManifest, integratedOpsIncidentProcessManifest],
  ] as const) {
    it(`the ${edition} edition stores within the 4096-character parameter, with room for another process`, async () => {
      const { stored, size, inline } = await storedSize(manifest(), proc());
      expect(storageBoundaryError(stored)).toBeNull();
      expect(stored.processes).toBeUndefined();
      // The process's own size is off the budget: what it saves is what it measured inline.
      expect(inline - size).toBeGreaterThan(300);
      expect(size).toBeLessThan(4096 - 300);
    });
  }
});
