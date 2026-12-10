/**
 * THE SURFACE MESSAGE INDEX IN MEMORY, with the semantics the deployed one has (`mirrorDeps`, `mirror-on-delivery.ts`), so a test of the
 * layer runs the same rules the conditional writes enforce:
 *  - `set` writes the fields it names and leaves the rest (a row that names its copy is no longer a claim), and names only the fields the mirror's grant allows
 *    (`SURFACE_INDEX_ROW_ATTRIBUTES`), or it throws, as IAM would refuse it;
 *  - `edited` moves an edit's instant only forward, on a row that names a copy, comparing the ISO strings as DynamoDB does;
 *  - `claim` takes a row that names no copy, once, unless its claim is stale; `release` makes a claim that names no copy stale.
 */
import { SURFACE_CLAIM_STALE_MS, SURFACE_INDEX_ROW_ATTRIBUTES, type MirrorDeps, type SurfaceRef } from '../../lambda/src/lib/client-surface/surface';

type Row = SurfaceRef & { claimedAt?: number };

export function memoryRefs(rows: Map<string, SurfaceRef> = new Map()): MirrorDeps['refs'] {
  const at = (k: string) => rows.get(k) as Row | undefined;
  return {
    get: async (k) => rows.get(k) ?? null,
    put: async (k, v) => { rows.set(k, v); },
    set: async (k, fields) => {
      for (const f of Object.keys(fields)) if (!(SURFACE_INDEX_ROW_ATTRIBUTES as readonly string[]).includes(f)) throw new Error(`AccessDenied: the mirror's grant names no field ${f}`);
      const { claimedAt: _claim, ...row } = (rows.get(k) ?? {}) as Row;
      rows.set(k, { ...(fields.messageRef ? row : rows.get(k)), ...fields });
    },
    edited: async (k, editedAt) => {
      const r = at(k);
      if (!r?.messageRef || (r.editedAt !== undefined && !(r.editedAt < editedAt))) return false;
      rows.set(k, { ...r, editedAt });
      return true;
    },
    claim: async (k) => {
      const r = at(k);
      if (r && (r.messageRef || !(typeof r.claimedAt === 'number' && r.claimedAt < Date.now() - SURFACE_CLAIM_STALE_MS))) return false;
      rows.set(k, { claimedAt: Date.now() } as Row);
      return true;
    },
    release: async (k) => {
      const r = at(k);
      if (!r?.messageRef) rows.set(k, { claimedAt: 0 } as Row);
    },
  };
}
