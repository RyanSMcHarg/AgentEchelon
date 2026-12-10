/**
 * THE EMAIL REPLY POSTERS' NAMES (M-8; DESIGN-CONNECTOR-PERSON-MESSAGES): one role per classification, built by the Notifications
 * stack, that posts a verified email reply into a conversation of that classification as its relay. The names are fixed, so the
 * email-reply function's own role, built by the Identity stack before Notifications exists, is bounded to assuming these roles alone.
 */
import { RES_PREFIX } from '../stacks/agent-classification-common';

const PREFIX = `${RES_PREFIX}-email-reply-poster-`;

/** The reply poster of one classification. */
export const emailReplyPosterRoleName = (classification: string): string => `${PREFIX}${classification}`;

/** Every reply poster of this instance, as an IAM role ARN pattern. */
export const emailReplyPosterRoleArns = (account: string): string => `arn:aws:iam::${account}:role/${PREFIX}*`;

/** Where SES stores a reply before the email-reply function reads it, in the Notifications stack's inbound bucket. */
export const INBOUND_REPLY_PREFIX = 'replies/';
