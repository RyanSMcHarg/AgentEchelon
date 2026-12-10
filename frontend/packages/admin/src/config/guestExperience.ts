/**
 * THE GUEST EXPERIENCE IS SHOWN IN THE CONSOLE.
 *
 * The whole guest panel is shown: the guest panel, the guest-to-customer funnel, the Registrations view where a guest issuer holds
 * registrations for an administrator (DESIGN-EVENT-TARGETS 13.11, step 7), and the visitor toggle and label in
 * Manage users. Changing it is a code change and a frontend deploy, on purpose: it follows what the guest
 * experience offers, not an operator's preference. While false, the guest queries are not run.
 */
export const GUEST_EXPERIENCE_SHOWN = true;
