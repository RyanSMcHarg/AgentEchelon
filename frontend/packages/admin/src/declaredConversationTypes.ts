/**
 * THE DEPLOYMENT'S DECLARED CONVERSATION TYPES, INSTALLED BESIDE THE CORE TYPES THE CONSOLE'S BUILD CARRIES.
 *
 * The console imports `CONVERSATION_TYPES` from the backend source, which holds the core types alone. A deployment's own types
 * (`conversationTypes` in deploy.config.json) are read once per session from `GET /admin/conversation-types` and installed
 * into that same map (`installDeploymentConversationTypes`, the one installer every handler uses), so every place the console
 * lists types (the trigger panel, the workflow editor, a version's room types) offers them, and none keeps a list of its own.
 *
 * An admin's session (`manage-event-triggers`) reads every declared type. A team member's session (`view-event-triggers`, scoped to
 * its team's assistant) reads its team route, which lists only the declared types that permit a classification that assistant
 * serves. A failed read leaves the core types alone, as a deployment that declares none runs.
 */
import { useEffect, useSyncExternalStore } from 'react';
import { installDeploymentConversationTypes, type ConversationTypeConfig } from '../../../../backend/lib/config/conversation-types.ts';
import { useConsoleAccess } from './capabilities';
import { listDeclaredConversationTypes, listTeamDeclaredConversationTypes } from './services/conversationTypesService';
import { teamAssistant } from './services/teamScope';

let installs = 0;
let reading: Promise<void> | undefined;
/** Whose list the read is: `admin`, or a team's assistant. A new scope reads again, so one team's types never stay for another's. */
let readFor: string | undefined;
/** Which read is current: a new scope, or a forget, retires every read still in flight, so its answer is never installed. */
let readToken = 0;
const listeners = new Set<() => void>();

/** Install the declared types beside the core types, and re-render every component that lists them. */
export function installDeclaredConversationTypes(declared: Readonly<Record<string, ConversationTypeConfig>>): void {
  installDeploymentConversationTypes(declared);
  installs += 1;
  for (const l of listeners) l();
}

/** Read the declared types once per session and install them; a refusal or a failure installs nothing. */
export function readDeclaredConversationTypes(
  read: () => Promise<Record<string, ConversationTypeConfig>> = listDeclaredConversationTypes,
  scope = 'admin',
): Promise<void> {
  if (readFor !== scope) {
    if (readFor !== undefined) installDeclaredConversationTypes({});
    reading = undefined;
    readFor = scope;
    readToken += 1;
  }
  if (!reading) {
    const mine = readToken;
    reading = read()
      .then((declared) => { if (mine === readToken) installDeclaredConversationTypes(declared); })
      .catch((err) => {
        if (mine === readToken) reading = undefined;
        console.warn('[console][declared-conversation-types]', { read: 'failed', name: (err as Error)?.name });
      });
  }
  return reading;
}

/** Forget the read and the installed types (a test, or a session that signed out). */
export function forgetDeclaredConversationTypes(): void {
  reading = undefined;
  readFor = undefined;
  readToken += 1;
  installDeclaredConversationTypes({});
}

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
const snapshot = () => installs;

/**
 * The count of installs so far: a component that lists types calls this, so it renders again once the declared types are in,
 * and passes the count to any memo that reads them. The first caller in an admin's session asks for the read.
 */
export function useDeclaredConversationTypes(): number {
  const access = useConsoleAccess();
  const admin = access.status === 'ready' && access.capabilities.has('manage-event-triggers');
  const team = !admin && access.status === 'ready' && access.capabilities.has('view-event-triggers') ? teamAssistant() : null;
  useEffect(() => {
    if (admin) void readDeclaredConversationTypes();
    else if (team) void readDeclaredConversationTypes(() => listTeamDeclaredConversationTypes(team), `team:${team}`);
  }, [admin, team]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
