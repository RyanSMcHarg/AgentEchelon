/**
 * The deployment's declared conversation types, read at runtime: an admin's whole list (`GET /admin/conversation-types`,
 * `manage-event-triggers`), or a team's own (`GET /admin/assistants/{assistant}/conversation-types`, `view-event-triggers`), which
 * lists only the declared types that permit a classification the team's assistant serves.
 */
import { adminUrl } from './adminApi';
import { adminRequest } from './sigv4Fetch';
import type { ConversationTypeConfig } from '../../../../../backend/lib/config/conversation-types.ts';

/** The types the deployment declares beside the core ones, by key; empty where it declares none. */
export async function listDeclaredConversationTypes(): Promise<Record<string, ConversationTypeConfig>> {
  return (await adminRequest<{ conversationTypes: Record<string, ConversationTypeConfig> }>('GET', adminUrl('admin-conversations', '/admin/conversation-types'))).conversationTypes ?? {};
}

/** The declared types a team's assistant may use: those permitting a classification it serves, by key. */
export async function listTeamDeclaredConversationTypes(assistant: string): Promise<Record<string, ConversationTypeConfig>> {
  return (await adminRequest<{ conversationTypes: Record<string, ConversationTypeConfig> }>('GET', adminUrl('admin-conversations', `/admin/assistants/${encodeURIComponent(assistant)}/conversation-types`))).conversationTypes ?? {};
}
