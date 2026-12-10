/**
 * A STRUCTURED CONTEXT VALUE, AS THE GUARDED DEPLOY SCRIPTS FORWARD IT. `deploy.mjs` and `deploy-stack.mjs` pass every object or
 * list of objects in deploy.config.json as `--context key=json64:<base64url JSON>` (`contextFlagsFromConfig`,
 * scripts/lib/deploy-guards.cjs), so no shell can split or unquote it; a test or a hand-run `cdk` may pass the object itself or its
 * plain JSON. This reads all three to the same value.
 */
export function contextJson(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  const text = raw.startsWith('json64:') ? Buffer.from(raw.slice('json64:'.length), 'base64url').toString('utf8') : raw;
  return JSON.parse(text) as unknown;
}
