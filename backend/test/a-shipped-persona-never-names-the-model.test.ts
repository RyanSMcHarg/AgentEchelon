/**
 * A SHIPPED PERSONA NEVER NAMES THE MODEL IT RUNS ON.
 *
 * The generic persona told an assistant it was "an enterprise conversational AI platform running on Claude Haiku 4.5", and a
 * site visitor asking what the platform is built on was told it is built on Claude Haiku 4.5. The model is a per-deployment
 * choice (tenet P3), never what the platform is. So neither the generic fallback (`defaultPersonaFor`) nor the sample's
 * personas carry the model's name, and each says what to answer instead. A deployment's own persona may still write `{model}`.
 */
import * as fs from 'fs';
import * as path from 'path';
import { CONCIERGE_PERSONA, ANALYST_PERSONA, ADVISOR_PERSONA } from '../lib/config/sample-personas';

const GUIDANCE = /Never say the platform is built on a model/;

describe('a shipped persona never names the model', () => {
  it.each([['concierge', CONCIERGE_PERSONA], ['analyst', ANALYST_PERSONA], ['advisor', ADVISOR_PERSONA]])('the %s sample names no model and says what the platform runs on', (_n, persona) => {
    expect(persona).not.toContain('{model}');
    expect(persona).toMatch(/runs on AWS services/);
    expect(persona).toMatch(GUIDANCE);
  });

  it('the generic fallback interpolates no model name, and carries the same guidance', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'lambda', 'src', 'assistant-async-processor.ts'), 'utf8');
    const start = src.indexOf('function defaultPersonaFor(');
    const body = src.slice(start, src.indexOf('\n}\n', start));
    // THE DECLARED PERSONA'S `{model}` IS STILL REPLACED (a deployment may want it); the generic template names none.
    const generic = body.slice(body.indexOf('||'));
    expect(generic).not.toMatch(/\$\{MODEL_NAME\}|running on \$\{/);
    expect(generic).toMatch(GUIDANCE);
  });
});
