/**
 * THE CLIENT SURFACES (integrated edition PLAN, Phase 4a): one entry per vendor whose connector is a whole place people work. A new
 * surface is its adapter and its entry here; the layer (`surface.ts`), the person vend, the link token, the mirror and the card
 * press read this registry and nothing vendor-specific.
 */
import type { SurfaceAdapter } from './surface.js';
import { slackSurface } from './slack.js';

export const CLIENT_SURFACES: Readonly<Record<string, SurfaceAdapter>> = { slack: slackSurface };

/** The adapter of a vendor that is a client surface, or undefined. */
export const surfaceOf = (vendor: string): SurfaceAdapter | undefined => (Object.prototype.hasOwnProperty.call(CLIENT_SURFACES, vendor) ? CLIENT_SURFACES[vendor] : undefined);
