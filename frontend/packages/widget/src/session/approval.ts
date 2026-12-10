/**
 * THE APPROVE CONTROL'S SEAM.
 *
 * The platform writes an approval as data on an assistant's message (`approvalAction` in its Metadata, read by
 * `parseMessageActions`), and the widget draws its button and its three states. The route that acts on it is
 * the admin console's `POST /users/guest/registrations/{registrationId}/approve`, IAM-authorized on `AdminApi`,
 * which a signed-in person's session does not reach, so the control answers `unavailable` and says where to
 * approve. This function is the one call to replace when a route a person's session can reach serves approval.
 */
import type { ApprovalAction } from '@ae/shared/utils/messageParser.ts';

export type ApprovalOutcome = 'approved' | 'unavailable';

export async function approveRegistration(_action: ApprovalAction): Promise<ApprovalOutcome> {
  return 'unavailable';
}
