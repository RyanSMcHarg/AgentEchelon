/**
 * A RELEASE'S NAMES IN A HAND-OFF (DESIGN-PROCESSES section 13): the constants a workflow definition is checked against, in a
 * module that imports nothing, so a reader of definitions (the console's editor among them) takes no store client with them.
 * `release.ts` re-exports both.
 */

/** The store a hand-off's `ref` field names for a release: the platform's own, beside the declared connectors. */
export const RELEASE_STORE = 'release';
/** A hand-off step's source for a release field: `release:<approval step>`, the step whose approval it releases. */
export const RELEASE_SOURCE_PREFIX = 'release:';
