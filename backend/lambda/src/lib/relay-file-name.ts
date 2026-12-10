/**
 * A RELAY FILE'S DECLARED NAME: lowercase letters, digits and hyphens. A step names the file it reads by this (`relayFile`), and
 * the workflow definitions check it at declaration. Its own module, with no Node import, because the admin console's build reads
 * the workflow definitions and has no Node `crypto`; the reader that resolves the name (`relay-file-read.ts`) imports it from here.
 */
export const RELAY_FILE_NAME = /^[a-z][a-z0-9-]{0,47}$/;
