/**
 * THE SCIM RECEIVER'S STORE (ADR-070 decision 0): one SCIM issuer's pushed users and groups, in one table the receiver alone writes and
 * the directory reads (`directory: 'scim'`, `lib/issuer-seams.ts`).
 *
 *  - A user is `pk = u#<issuer>`, `sk = <subject>` (the provider's user id): `userName`, `active`, the name and one address.
 *  - A group is `pk = g#<issuer>`, `sk = <group id>`: `displayName` and its member subjects. Only a group the issuer's clearance map
 *    names holds members (`receiver.ts`).
 *
 * An issuer's users and its groups are each one partition, read with one query: a provider pushes the people it assigns to the app and
 * the groups it is told to push, which for one team is tens to a few thousand rows, inside a query's pages.
 */
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { ScimGroupRow, ScimStore, ScimUserRow } from './receiver.js';

type Doc = Pick<DynamoDBDocumentClient, 'send'>;

export const scimUserKey = (issuer: string): string => `u#${issuer}`;
export const scimGroupKey = (issuer: string): string => `g#${issuer}`;

/** Every row of one partition, every page. */
async function queryAll(doc: Doc, table: string, pk: string): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const r = await doc.send(new QueryCommand({
      TableName: table, KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': pk }, ConsistentRead: true,
      ...(ExclusiveStartKey ? { ExclusiveStartKey } : {}),
    }));
    out.push(...((r.Items ?? []) as Record<string, unknown>[]));
    ExclusiveStartKey = r.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (ExclusiveStartKey);
  return out;
}

const userOf = (i: Record<string, unknown>): ScimUserRow => ({
  subject: String(i.sk),
  userName: String(i.userName ?? ''),
  active: i.active === true,
  ...(typeof i.givenName === 'string' ? { givenName: i.givenName } : {}),
  ...(typeof i.familyName === 'string' ? { familyName: i.familyName } : {}),
  ...(typeof i.email === 'string' ? { email: i.email } : {}),
});

const groupOf = (i: Record<string, unknown>): ScimGroupRow => ({
  id: String(i.sk),
  displayName: String(i.displayName ?? ''),
  members: Array.isArray(i.members) ? i.members.filter((m): m is string => typeof m === 'string') : [],
});

/** The store of one issuer, on the table the receiver is given. */
export function dynamoScimStore(doc: Doc, table: string, issuer: string, now: () => Date = () => new Date()): ScimStore {
  const u = scimUserKey(issuer);
  const g = scimGroupKey(issuer);
  return {
    async getUser(subject) {
      const r = await doc.send(new GetCommand({ TableName: table, Key: { pk: u, sk: subject }, ConsistentRead: true }));
      return r.Item ? userOf(r.Item) : null;
    },
    async putUser(row) {
      await doc.send(new PutCommand({ TableName: table, Item: { pk: u, sk: row.subject, ...withoutSubject(row), changedAt: now().toISOString() } }));
    },
    async deleteUser(subject) {
      await doc.send(new DeleteCommand({ TableName: table, Key: { pk: u, sk: subject } }));
    },
    async listUsers() {
      return (await queryAll(doc, table, u)).map(userOf);
    },
    async getGroup(id) {
      const r = await doc.send(new GetCommand({ TableName: table, Key: { pk: g, sk: id }, ConsistentRead: true }));
      return r.Item ? groupOf(r.Item) : null;
    },
    async putGroup(row) {
      await doc.send(new PutCommand({ TableName: table, Item: { pk: g, sk: row.id, displayName: row.displayName, members: row.members, changedAt: now().toISOString() } }));
    },
    async deleteGroup(id) {
      await doc.send(new DeleteCommand({ TableName: table, Key: { pk: g, sk: id } }));
    },
    async listGroups() {
      return (await queryAll(doc, table, g)).map(groupOf);
    },
  };
}

function withoutSubject(row: ScimUserRow): Omit<ScimUserRow, 'subject'> {
  const { subject: _subject, ...rest } = row;
  return rest;
}
