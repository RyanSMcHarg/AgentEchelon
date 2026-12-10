/**
 * ONE TYPED VALUE FROM AN EVENT OR A HAND-OFF: the scalar checks a process hand-off's fields (DESIGN-PROCESSES section 4.1) and a
 * trigger's declared values (DESIGN-EVENT-TARGETS section 14.2) share, so a time or an id means the same thing in both. Pure, with
 * no imports, so the deployment's configuration can check an opener's declaration at synth without loading the workflow engine.
 */

/** A hand-off field's or a declared value's name. */
export const VALUE_NAME = /^[A-Za-z][A-Za-z0-9]{0,31}$/;
/** An ISO 8601 time with its offset. */
export const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
/** An id: no spaces, no markup, at most 256 characters. */
export const SCALAR_ID = /^[A-Za-z0-9._:/-]{1,256}$/;

export type ScalarType = 'enum' | 'number' | 'boolean' | 'time' | 'id';

/** One value as its declared scalar type, or undefined where it is outside it. */
export function typedScalar(raw: unknown, type: ScalarType, values?: readonly string[]): string | number | boolean | undefined {
  switch (type) {
    case 'enum': return typeof raw === 'string' && (values ?? []).includes(raw) ? raw : undefined;
    case 'number': { const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN; return Number.isFinite(n) ? n : undefined; }
    case 'boolean': return raw === true || raw === 'true' ? true : raw === false || raw === 'false' ? false : undefined;
    case 'time': return typeof raw === 'string' && ISO_TIME.test(raw) && Number.isFinite(Date.parse(raw)) ? raw : undefined;
    case 'id': return typeof raw === 'string' && SCALAR_ID.test(raw) ? raw : undefined;
    default: return undefined;
  }
}
