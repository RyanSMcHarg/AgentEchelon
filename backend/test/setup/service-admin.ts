/**
 * THE SERVICE ADMIN EVERY FUNCTION READS A PERSON'S MEMBERSHIP AND MODERATION BEARING, FOR EVERY SUITE.
 *
 * Each stack names it to a function as `SERVICE_ADMIN_ARN` (`serviceAdminArnOf`), and `serviceAdminArn`
 * (`lambda/src/lib/chime/clients.ts`) reads it at call time, so a function never bears the person it serves (tenet D1).
 * A suite about a route is given the service admin a deployment names; a suite about its absence deletes it.
 */
process.env.SERVICE_ADMIN_ARN ??= 'arn:aws:chime:us-east-1:111122223333:app-instance/test/user/agent-echelon-admin';
