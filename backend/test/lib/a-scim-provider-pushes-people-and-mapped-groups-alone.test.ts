/**
 * THE SCIM RECEIVER'S PROTOCOL (ADR-070 decision 0): a provider pushes its people and groups, a person is the provider's own id, and
 * only the groups the issuer's clearance map names hold members. No AWS: the store is in memory.
 */
import { handleScimRequest, eqFilter, SCIM_USER_SCHEMA, type ScimContext, type ScimGroupRow, type ScimUserRow } from '../../lambda/src/lib/scim/receiver';

const PATCH = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
const JORDAN = '00u1aaaaaaaaaaaaaaaa';
const PRIYA = '00u2bbbbbbbbbbbbbbbb';

function world(mapped: string[] = ['Stratum-Checkout-OnCall', 'Stratum-Checkout']) {
  const users = new Map<string, ScimUserRow>();
  const groups = new Map<string, ScimGroupRow>();
  const admitted: Array<{ subject: string; name: string | null }> = [];
  const changes: Array<{ groups: string[]; subjects: string[] }> = [];
  let n = 0;
  const ctx: ScimContext = {
    mapped: new Set(mapped),
    store: {
      getUser: async (s) => users.get(s) ?? null,
      putUser: async (r) => { users.set(r.subject, r); },
      deleteUser: async (s) => { users.delete(s); },
      listUsers: async () => [...users.values()],
      getGroup: async (id) => groups.get(id) ?? null,
      putGroup: async (r) => { groups.set(r.id, r); },
      deleteGroup: async (id) => { groups.delete(id); },
      listGroups: async () => [...groups.values()],
    },
    admit: async (subject, name) => { admitted.push({ subject, name }); },
    changed: async (c) => { changes.push(c); },
    newGroupId: () => `g-${String(++n).padStart(32, '0')}`,
  };
  const call = (method: string, path: string, body?: unknown, query: Record<string, string> = {}) => handleScimRequest({ method, path, query, body }, ctx);
  return { ctx, users, groups, admitted, changes, call };
}

const jordan = { schemas: [SCIM_USER_SCHEMA], externalId: JORDAN, userName: 'demo-oncall@example.com', name: { givenName: 'Jordan', familyName: 'Reyes' }, emails: [{ value: 'demo-oncall@example.com', primary: true }], active: true };

describe('a SCIM user is the provider\'s own id', () => {
  it('is created, admitted by that id and answered with it', async () => {
    const w = world();
    const r = await w.call('POST', '/Users', jordan);
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ id: JORDAN, externalId: JORDAN, userName: 'demo-oncall@example.com', active: true });
    expect(w.admitted).toEqual([{ subject: JORDAN, name: 'Jordan Reyes' }]);
  });

  it('REFUSES a user with no externalId, or one outside the id alphabet: no person is matched by address', async () => {
    const w = world();
    expect((await w.call('POST', '/Users', { ...jordan, externalId: undefined })).status).toBe(400);
    expect((await w.call('POST', '/Users', { ...jordan, externalId: 'jordan@example.com' })).status).toBe(400);
    expect(w.admitted).toEqual([]);
    expect(w.users.size).toBe(0);
  });

  it('answers a second create of the same id as a conflict, and is found by its userName filter', async () => {
    const w = world();
    await w.call('POST', '/Users', jordan);
    expect((await w.call('POST', '/Users', jordan)).status).toBe(409);
    const found = await w.call('GET', '/Users', undefined, { filter: 'userName eq "DEMO-ONCALL@example.com"' });
    expect(found.body).toMatchObject({ totalResults: 1, Resources: [{ id: JORDAN }] });
    expect((await w.call('GET', '/Users', undefined, { filter: 'emails co "x"' })).status).toBe(400);
  });

  it('a deactivation (patch or delete) is told as a change to every group the user is in, and admits nothing', async () => {
    const w = world();
    await w.call('POST', '/Users', jordan);
    await w.call('POST', '/Groups', { displayName: 'Stratum-Checkout-OnCall', members: [{ value: JORDAN }] });
    w.admitted.length = 0;
    w.changes.length = 0;
    const r = await w.call('PATCH', `/Users/${JORDAN}`, { schemas: [PATCH], Operations: [{ op: 'replace', value: { active: false } }] });
    expect(r.status).toBe(200);
    expect(w.users.get(JORDAN)!.active).toBe(false);
    expect(w.changes).toEqual([{ groups: ['Stratum-Checkout-OnCall'], subjects: [JORDAN] }]);
    expect(w.admitted).toEqual([]);
    // Reactivated: admitted again, and told.
    await w.call('PATCH', `/Users/${JORDAN}`, { schemas: [PATCH], Operations: [{ op: 'replace', path: 'active', value: true }] });
    expect(w.admitted).toEqual([{ subject: JORDAN, name: 'Jordan Reyes' }]);
  });

  it('a delete erases the user, their name and address with them, takes them out of every group and tells the change', async () => {
    const w = world();
    await w.call('POST', '/Users', jordan);
    await w.call('POST', '/Groups', { displayName: 'Stratum-Checkout-OnCall', members: [{ value: JORDAN }] });
    w.changes.length = 0;
    expect((await w.call('DELETE', `/Users/${JORDAN}`)).status).toBe(204);
    expect(w.users.has(JORDAN)).toBe(false);
    expect(JSON.stringify([...w.users.values(), ...w.groups.values()])).not.toMatch(/Jordan|Reyes|demo-oncall|00u1aaaaaaaaaaaaaaaa/);
    expect(w.changes).toEqual([{ groups: ['Stratum-Checkout-OnCall'], subjects: [JORDAN] }]);
    expect((await w.call('GET', `/Users/${JORDAN}`)).status).toBe(404);
    // Pushed again after the delete, the same id is a new user, admitted again.
    w.admitted.length = 0;
    expect((await w.call('POST', '/Users', jordan)).status).toBe(201);
    expect(w.admitted).toEqual([{ subject: JORDAN, name: 'Jordan Reyes' }]);
  });

  it('REFUSES a PATCH whose body does not name the PatchOp schema', async () => {
    const w = world();
    await w.call('POST', '/Users', jordan);
    expect((await w.call('PATCH', `/Users/${JORDAN}`, { Operations: [{ op: 'replace', value: { active: false } }] })).status).toBe(400);
    expect(w.users.get(JORDAN)!.active).toBe(true);
  });
});

describe('only a mapped group holds members', () => {
  it('a mapped group keeps its members and tells the change', async () => {
    const w = world();
    const r = await w.call('POST', '/Groups', { displayName: 'Stratum-Checkout-OnCall', members: [{ value: JORDAN }] });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ displayName: 'Stratum-Checkout-OnCall', members: [{ value: JORDAN }] });
    expect(w.changes).toEqual([{ groups: ['Stratum-Checkout-OnCall'], subjects: [JORDAN] }]);
  });

  it('an unmapped group is accepted by name alone: its members are not held, and nothing is told', async () => {
    const w = world();
    const r = await w.call('POST', '/Groups', { displayName: 'Everyone', members: [{ value: JORDAN }, { value: PRIYA }] });
    expect(r.status).toBe(201);
    expect([...w.groups.values()][0].members).toEqual([]);
    expect(w.changes).toEqual([]);
  });

  it('members are added and removed by patch, by path filter and by value, and each move is told', async () => {
    const w = world();
    const created = await w.call('POST', '/Groups', { displayName: 'Stratum-Checkout', members: [] });
    const id = (created.body as { id: string }).id;
    await w.call('PATCH', `/Groups/${id}`, { schemas: [PATCH], Operations: [{ op: 'add', path: 'members', value: [{ value: JORDAN }, { value: PRIYA }] }] });
    expect(w.groups.get(id)!.members).toEqual([JORDAN, PRIYA]);
    await w.call('PATCH', `/Groups/${id}`, { schemas: [PATCH], Operations: [{ op: 'remove', path: `members[value eq "${PRIYA}"]` }] });
    expect(w.groups.get(id)!.members).toEqual([JORDAN]);
    expect(w.changes.at(-1)).toEqual({ groups: ['Stratum-Checkout'], subjects: [PRIYA] });
    await w.call('PATCH', `/Groups/${id}`, { schemas: [PATCH], Operations: [{ op: 'remove', path: 'members', value: [{ value: JORDAN }] }] });
    expect(w.groups.get(id)!.members).toEqual([]);
  });

  it('a group renamed out of the map loses its members', async () => {
    const w = world();
    const id = ((await w.call('POST', '/Groups', { displayName: 'Stratum-Checkout', members: [{ value: JORDAN }] })).body as { id: string }).id;
    await w.call('PATCH', `/Groups/${id}`, { schemas: [PATCH], Operations: [{ op: 'replace', path: 'displayName', value: 'Old-Team' }] });
    expect(w.groups.get(id)).toMatchObject({ displayName: 'Old-Team', members: [] });
    expect(w.changes.at(-1)).toEqual({ groups: ['Stratum-Checkout', 'Old-Team'], subjects: [JORDAN] });
  });

  it('REFUSES a member that is not a user id, and an operation it does not support', async () => {
    const w = world();
    const id = ((await w.call('POST', '/Groups', { displayName: 'Stratum-Checkout', members: [] })).body as { id: string }).id;
    expect((await w.call('PATCH', `/Groups/${id}`, { schemas: [PATCH], Operations: [{ op: 'add', path: 'members', value: [{ value: 'a b' }] }] })).status).toBe(400);
    expect((await w.call('PATCH', `/Groups/${id}`, { schemas: [PATCH], Operations: [{ op: 'copy', path: 'members' }] })).status).toBe(400);
    expect(w.groups.get(id)!.members).toEqual([]);
  });

  it('a group id this receiver did not mint is not found, and an unknown path is not a resource', async () => {
    const w = world();
    expect((await w.call('GET', '/Groups/../../Users')).status).toBe(404);
    expect((await w.call('GET', '/Groups/not-an-id')).status).toBe(404);
    expect((await w.call('GET', '/Schemas')).status).toBe(404);
    expect((await w.call('GET', '/ServiceProviderConfig')).body).toMatchObject({ patch: { supported: true }, bulk: { supported: false } });
  });

  it('an id that does not decode is not found, never a fault', async () => {
    const w = world();
    for (const path of ['/Users/%E0%A4%A', '/Groups/%', '/Users/%zz']) {
      const out = await w.call('GET', path);
      expect(out.status).toBe(404);
    }
  });
});

describe('the one filter a provider sends', () => {
  it('reads `attribute eq "value"` and refuses anything else', () => {
    expect(eqFilter('userName eq "a@b.c"', 'userName')).toBe('a@b.c');
    expect(eqFilter('displayName eq "Team \\"A\\""', 'displayName')).toBe('Team "A"');
    expect(eqFilter(undefined, 'userName')).toBeNull();
    expect(eqFilter('userName sw "a"', 'userName')).toBe('refused');
    expect(eqFilter('userName eq "a" or userName eq "b"', 'userName')).toBe('refused');
  });
});
