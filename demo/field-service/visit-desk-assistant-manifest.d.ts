import { type ProfileManifest } from '../../backend/lambda/src/lib/profile-manifest.js';
/** The assistant this manifest is for: the `shared` classification's primary. */
export declare const VISIT_DESK_ASSISTANT = "visit-desk";
/** The customer assistant's first version, as a manifest the profile API imports. */
export declare function visitDeskAssistantManifest(): ProfileManifest;
