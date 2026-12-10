/**
 * A CONVERSATION PEOPLE FROM OUTSIDE THE DEPLOYMENT READ NAMES NO ROLE TO THEM THAT IS NOT VISIBLE TO GUESTS, WHATEVER ITS
 * TYPE DECLARES (SPEC-CONVERSATION-SECURITY Layer 7, "The shared audience").
 *
 * Mixed trust is decided by the conversation's own audience as well as by its type: a type with no `classifications` list (a
 * meeting's conversation, an ordinary one) held at a shared classification is read by customers, so the router passes the
 * audience of the classification it runs at, and a role's holding is said in that room only when the role is `visibleToGuests`.
 */
import { mixedTrustOf, roleSaidInRoom, typeIsMixedTrust } from '../../lib/config/participant-roles';
import { CONVERSATION_TYPES } from '../../lib/config/conversation-types';
import { useDefaultDeployment, useFieldServiceTypes } from '../helpers/field-service-deployment';

// THE DEMO'S DECLARED TYPES, beside the core types, for every test in this file.
useFieldServiceTypes();
afterAll(() => { useDefaultDeployment(); });

describe('a meeting conversation at a shared classification', () => {
  it('the meeting type declares no classifications, so the type alone would not call it mixed trust', () => {
    expect(CONVERSATION_TYPES.meeting.classifications).toBeUndefined();
    expect(typeIsMixedTrust('meeting', {})).toBe(false);
  });

  it('DENY: held at a shared classification, it is mixed trust and says no role that is not visible to guests', () => {
    expect(mixedTrustOf('meeting', { conversationAudience: 'shared' })).toBe('shared');
    // A ROLE THAT IS NOT VISIBLE TO GUESTS (an incident's lead) is said in a members room and never in a shared one, whatever
    // its type declares about classifications.
    expect(CONVERSATION_TYPES.ops.participants!.participantRoles!.lead.visibleToGuests).toBeUndefined();
    expect(roleSaidInRoom('ops', 'lead', { conversationAudience: 'members' })).toBe(true);
    expect(roleSaidInRoom('ops', 'lead', { conversationAudience: 'shared' })).toBe(false);
    // A role that is visible to guests is said there (a service visit's assignee).
    expect(roleSaidInRoom('service-visit', 'assignee', { conversationAudience: 'shared' })).toBe(true);
  });

  it('an ordinary conversation is mixed trust there too, and a members audience changes nothing', () => {
    expect(typeIsMixedTrust('general', { conversationAudience: 'shared' })).toBe(true);
    expect(mixedTrustOf('meeting', { conversationAudience: 'outside' })).toBe('outside');
    expect(mixedTrustOf('meeting', { conversationAudience: 'members' })).toBeUndefined();
    expect(mixedTrustOf('ops', { conversationAudience: 'members' })).toBeUndefined();
  });
});
