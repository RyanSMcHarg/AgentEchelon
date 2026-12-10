/**
 * THE BOUNDS EVERY MODEL LOOP OF THE PLATFORM RUNS UNDER, in one module both runtimes import: the processor's Converse
 * loop (`async-processor-core.ts`) and a fan-out leaf (`fan-out-leaf-rules.ts`, DESIGN-MULTI-AGENT-STRANDS-RUNTIME
 * section 5.2). One number, so a leaf can never loop longer than a turn may.
 */

/** Tool rounds a loop may take before it answers; a normal company question resolves in one. */
export const MAX_TOOL_ITERATIONS = 3;
