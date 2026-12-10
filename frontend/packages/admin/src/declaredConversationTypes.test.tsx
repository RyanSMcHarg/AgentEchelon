/**
 * THE CONSOLE LISTS THE DEPLOYMENT'S DECLARED CONVERSATION TYPES (`GET /admin/conversation-types`). Its build carries the core types
 * alone; an admin's session reads the declared ones once and installs them beside the core types, and every list of types renders
 * again with them. A team member's session reads its team route, which lists only its classifications' types. A session with
 * neither asks for nothing and lists the core types, and a failed read installs
 * nothing.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import '@ae/shared/i18n';
import { CapabilityTestProvider } from './capabilities';
import RoomTypeWorkflows from './components/admin/RoomTypeWorkflows';
import { forgetDeclaredConversationTypes, readDeclaredConversationTypes } from './declaredConversationTypes';
import { setTeamAssistant } from './services/teamScope';
import { CONVERSATION_TYPES, CORE_CONVERSATION_TYPE_KEYS } from '../../../../backend/lib/config/conversation-types.ts';

const svc = vi.hoisted(() => ({ listDeclaredConversationTypes: vi.fn(), listTeamDeclaredConversationTypes: vi.fn() }));
vi.mock('./services/conversationTypesService', () => svc);

const DECLARED = { 'delivery-run': { driftEnabled: false, classifications: ['standard'] } };

afterEach(() => { cleanup(); forgetDeclaredConversationTypes(); setTeamAssistant(null); vi.clearAllMocks(); });

const renderRooms = (capabilities: string[]) => render(
  <CapabilityTestProvider capabilities={capabilities}>
    <RoomTypeWorkflows name="dispatch" workflows={{}} classification="standard" />
  </CapabilityTestProvider>,
);

describe('the declared conversation types, in the console', () => {
  it('an admin\'s session reads them once and lists a declared type beside the core types', async () => {
    svc.listDeclaredConversationTypes.mockResolvedValue(DECLARED);
    renderRooms(['manage-event-triggers']);
    expect(await screen.findByTestId('workflows-room-delivery-run')).toBeTruthy();
    expect(screen.getByTestId('workflows-room-general')).toBeTruthy();
    expect(svc.listDeclaredConversationTypes).toHaveBeenCalledTimes(1);
    expect(Object.keys(CONVERSATION_TYPES).filter((k) => !CORE_CONVERSATION_TYPE_KEYS.includes(k))).toEqual(['delivery-run']);
  });

  it('a session without the capability asks for nothing and lists the core types alone', async () => {
    svc.listDeclaredConversationTypes.mockResolvedValue(DECLARED);
    renderRooms(['view-event-triggers']);
    await waitFor(() => expect(screen.getByTestId('workflows-room-general')).toBeTruthy());
    expect(svc.listDeclaredConversationTypes).not.toHaveBeenCalled();
    expect(screen.queryByTestId('workflows-room-delivery-run')).toBeNull();
  });

  it("a team member's session reads its team route, never the whole list, and lists what it returns", async () => {
    svc.listTeamDeclaredConversationTypes.mockResolvedValue(DECLARED);
    setTeamAssistant('dispatch');
    renderRooms(['view-event-triggers']);
    expect(await screen.findByTestId('workflows-room-delivery-run')).toBeTruthy();
    expect(svc.listTeamDeclaredConversationTypes).toHaveBeenCalledWith('dispatch');
    expect(svc.listDeclaredConversationTypes).not.toHaveBeenCalled();
  });

  it('a failed read installs nothing, and the next read asks again', async () => {
    svc.listDeclaredConversationTypes.mockRejectedValueOnce(Object.assign(new Error('refused'), { name: 'ApiError' })).mockResolvedValueOnce(DECLARED);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await readDeclaredConversationTypes();
    expect(CONVERSATION_TYPES['delivery-run']).toBeUndefined();
    await readDeclaredConversationTypes();
    expect(CONVERSATION_TYPES['delivery-run']).toBeTruthy();
    warn.mockRestore();
  });

  it("DENY: a read answered after the scope changed installs nothing; only the current scope's types are listed", async () => {
    let answerAdmin: (v: typeof DECLARED) => void = () => undefined;
    const adminRead = readDeclaredConversationTypes(() => new Promise((resolve) => { answerAdmin = resolve; }), 'admin');
    const teamRead = readDeclaredConversationTypes(async () => ({ 'team-run': { driftEnabled: false, classifications: ['standard'] } }), 'team:dispatch');
    await teamRead;
    answerAdmin(DECLARED);
    await adminRead;
    expect(CONVERSATION_TYPES['team-run']).toBeTruthy();
    expect(CONVERSATION_TYPES['delivery-run']).toBeUndefined();
  });
});
