/**
 * How long an unclaimed registration, and its claim, lasts. A leaf module, so a reader that needs only the window (the
 * registration notice, which the admin notice run carries and which holds no registry read) does not load the upgrade
 * module's conversation types.
 */
export const REGISTRATION_DAYS = 30;
