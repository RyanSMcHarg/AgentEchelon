import { type ProfileManifest } from '../../backend/lambda/src/lib/profile-manifest.js';
/** The assistant this manifest is for: the `shared` classification's `dispatch` role. */
export declare const DISPATCH_ASSISTANT = "dispatch-shared";
/** The dispatch assistant's first version, as a manifest the profile API imports. */
export declare function dispatchAssistantManifest(): ProfileManifest;
