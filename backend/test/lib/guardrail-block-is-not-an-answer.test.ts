/**
 * A blocked turn is not an answer, and that has to be assertable.
 *
 * Found live: one side of a duel was blocked by the INPUT guardrail before its model was called. It
 * still posted an ATTRIBUTED reply - the guardrail's block text - so the duel was shaped exactly like
 * a healthy one: two replies, both archived, a scorecard offered, a countable human pick. Every
 * assertion the battle e2e made was satisfied by a dead side, and the experiment recorded a loss
 * against a model that never ran.
 *
 * The cause is fixed (ADR-027 part 4). This pins what keeps a recurrence loud: the block travels as a
 * structural flag rather than being recognized from its text, and the e2e's copy of the pattern still
 * matches the message the backend actually posts.
 */
import * as fs from 'fs';
import * as path from 'path';
import { GUARDRAIL_BLOCK_FALLBACK } from '../../lambda/src/lib/async-processor-core';
import { processorSource } from '../helpers/processor-source';

const BATTLE_SPEC = path.resolve(__dirname, '..', '..', '..', 'tests', 'e2e', 'battle.spec.ts');

describe('the e2e guard still matches what the backend posts', () => {
  it('battle.spec.ts holds a pattern, and the real block message matches it', () => {
    // The e2e runs against a deployment and cannot import Lambda source, so it carries its own copy.
    // Duplication is deliberate; this is what stops the copy drifting into a guard that never fires.
    const src = fs.readFileSync(BATTLE_SPEC, 'utf8');
    const m = src.match(/const GUARDRAIL_BLOCK_PATTERN = (\/.+\/[a-z]*);/);
    if (!m) throw new Error('GUARDRAIL_BLOCK_PATTERN not found in tests/e2e/battle.spec.ts');
    const body = m[1].slice(1, m[1].lastIndexOf('/'));
    const flags = m[1].slice(m[1].lastIndexOf('/') + 1);
    const pattern = new RegExp(body, flags);
    expect(pattern.test(GUARDRAIL_BLOCK_FALLBACK)).toBe(true);
  });
});

describe('the block is a STRUCTURAL fact, not a text shape', () => {
  // A text prefix would guard only the default deployment: `applyInputGuardrail` returns the
  // guardrail's own masked copy when one is configured (`masked || GUARDRAIL_BLOCK_FALLBACK`), and
  // custom blockedInputMessaging - the normal enterprise case - never matches the English prefix.
  // The structural fact therefore rides the invoke result and lands in the analytics metadata, so
  // no consumer has to recognize deployment-specific copy by shape.
  const read = (rel: string) =>
    fs.readFileSync(path.join(__dirname, '..', '..', 'lambda', 'src', rel), 'utf8');

  it('the blocked early-return declares itself on the result', () => {
    // The FLAG on the early return, not the punctuation after it. Pinning `inputGuardBlocked: true };`
    // pinned the field's position in the literal as well as its presence, so adding the findings
    // beside it - which is the same fact told in more detail - read as the flag being removed.
    expect(processorSource()).toMatch(/steps, inputGuardBlocked: true[,}]/);
  });

  it('the processor forwards the fact into finalize, never re-deriving it from text', () => {
    const processor = read('assistant-async-processor.ts');
    expect(processor).toMatch(/guardrailBlocked: bedrockResult\.inputGuardBlocked/);
  });

  it('the metadata stamps it, so archival and the battle reads can see a dead side', () => {
    const metadata = read('lib/analytics-metadata.ts');
    expect(metadata).toMatch(/if \(context\.guardrailBlocked\) metadata\.guardrailBlocked = true;/);
  });

  it('EVERY path that blocks on the input guardrail declares it, not just the Bedrock one', () => {
    // The external-provider path runs the input guardrail itself, because Bedrock Guardrails do not
    // apply to an external model. It ran the check and then built its result without the flag, so a
    // turn blocked there archived as an ordinary answer: same guardrail verdict, different record,
    // decided by which model the turn happened to route to.
    //
    // Scanned rather than named, so a THIRD provider path added later is held to the same rule instead
    // of inheriting the omission silently. The block copy is deployment-specific
    // (`blockedInputMessaging`), so nothing downstream can recover the fact from the text.
    // The bound is generous and the match is LAZY, so it still stops at the first `};` and cannot run
    // past the object. It was 800, which silently stopped finding the external path once that result
    // grew - a scan that finds one path instead of two reports "every path declares it" while looking
    // at half of them, which is the vacuous pass the length assertion below exists to catch.
    const files = ['lib/async-processor-core.ts', 'assistant-async-processor.ts'];
    const blockResults = files.flatMap((f) =>
      (read(f).match(/response: [A-Za-z]*[Gg]uard[A-Za-z]*\.message[\s\S]{0,3000}?\};/g) ?? [])
        .map((body) => ({ f, body })),
    );
    // A zero-match scan would pass vacuously, which is the failure mode this line exists to stop.
    expect(blockResults.length).toBeGreaterThanOrEqual(2);
    for (const { f, body } of blockResults) {
      expect(`${f}: ${body}`).toMatch(/inputGuardBlocked: true/);
    }
  });
});
