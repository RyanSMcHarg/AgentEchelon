/**
 * A FAN-OUT LEAF RUNS THE TURN'S OWN RULES, NOT COPIES OF THEM (DESIGN-MULTI-AGENT-STRANDS-RUNTIME sections 5.2 and 10).
 *
 * Import identity, proven two ways: a spy on each module the turn imports its rules from sees the leaf's call (so the leaf
 * reaches the very export the processor calls), and no fan-out module declares a function of the same name (so no second
 * implementation can exist beside it). The iteration bound is one constant both runtimes import.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as turnGuardrails from '../../lambda/src/lib/turn-guardrails';
import * as messageMarkers from '../../lambda/src/lib/message-markers';
import * as turnTools from '../../lambda/src/lib/turn-tools';
import * as bounds from '../../lambda/src/lib/turn-loop-bounds';
import { leafRules, leafModelCallBound } from '../../lambda/src/lib/fan-out-leaf-rules';

const LIB = path.join(__dirname, '../../lambda/src/lib');
const source = (f: string) => fs.readFileSync(path.join(LIB, f), 'utf8');
const FAN_OUT_MODULES = fs.readdirSync(LIB).filter((f) => /^fan-out-.*\.ts$/.test(f) && !f.endsWith('.d.ts'));

afterEach(() => jest.restoreAllMocks());

describe('the leaf calls the turn\'s own functions', () => {
  it('the input guardrail is turn-guardrails\' applyInputGuardrail', async () => {
    const spy = jest.spyOn(turnGuardrails, 'applyInputGuardrail').mockResolvedValue({ blocked: false, message: '', findings: [] });
    await leafRules({ key: 'k', tools: [], modelId: 'm' }).beforeInvocation('brief');
    expect(spy).toHaveBeenCalledWith('brief', undefined, undefined);
  });

  it('the output guardrail and marker and reasoning stripping are turn-guardrails\' and message-markers\' own', async () => {
    const out = jest.spyOn(turnGuardrails, 'applyOutputGuardrail').mockImplementation(async (t: string) => t);
    const markers = jest.spyOn(messageMarkers, 'stripMessageMarkers');
    const reasoning = jest.spyOn(messageMarkers, 'stripReasoningTags');
    await leafRules({ key: 'k', tools: [], modelId: 'm' }).afterToolCall('report_result', 'r', { input: { status: 'completed', summary: 'done' } });
    expect(out).toHaveBeenCalled();
    expect(markers).toHaveBeenCalled();
    expect(reasoning).toHaveBeenCalled();
  });

  it('the tool allowlist is turn-tools\' filterToolSpecsByProfile', () => {
    const spy = jest.spyOn(turnTools, 'filterToolSpecsByProfile');
    leafRules({ key: 'k', tools: ['load_platform_info'], modelId: 'm' });
    expect(spy).toHaveBeenCalled();
  });

  it('the iteration bound is the one constant the processor\'s loop runs under', () => {
    expect(leafModelCallBound()).toBe(bounds.MAX_TOOL_ITERATIONS + 1);
    const core = source('async-processor-core.ts');
    expect(core).toMatch(/import \{ MAX_TOOL_ITERATIONS \} from '\.\/turn-loop-bounds\.js'/);
    expect(core).not.toMatch(/const MAX_TOOL_ITERATIONS\s*=/);
    expect(source('fan-out-leaf-rules.ts')).toMatch(/import \{ MAX_TOOL_ITERATIONS \} from '\.\/turn-loop-bounds\.js'/);
  });
});

describe('no fan-out module carries a second implementation', () => {
  const RULES = ['applyInputGuardrail', 'applyOutputGuardrail', 'guardOutput', 'runGuardrail', 'stripMessageMarkers', 'stripReasoningTags', 'filterToolSpecsByProfile', 'MAX_TOOL_ITERATIONS'];
  it.each(FAN_OUT_MODULES)('%s declares none of the turn\'s rules', (file) => {
    const src = source(file);
    for (const name of RULES) {
      expect(src).not.toMatch(new RegExp(`(function|const|let)\\s+${name}\\b`));
    }
  });

  it('the leaf rules import each rule from the module the turn imports it from', () => {
    const src = source('fan-out-leaf-rules.ts');
    expect(src).toMatch(/import \{[^}]*applyInputGuardrail[^}]*applyOutputGuardrail[^}]*\} from '\.\/turn-guardrails\.js'/);
    expect(src).toMatch(/import \{[^}]*stripMessageMarkers[^}]*stripReasoningTags[^}]*\} from '\.\/message-markers\.js'/);
    expect(src).toMatch(/import \{ filterToolSpecsByProfile \} from '\.\/turn-tools\.js'/);
    const core = source('async-processor-core.ts');
    expect(core).toMatch(/from '\.\/turn-guardrails\.js'/);
    expect(core).toMatch(/filterToolSpecsByProfile[^\n]*from '\.\/turn-tools\.js'/);
  });
});
