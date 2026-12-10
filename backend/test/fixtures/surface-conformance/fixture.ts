/**
 * WHAT A CLIENT SURFACE'S ADAPTER SUPPLIES TO THE CONNECTOR CONTRACT'S CONFORMANCE SUITE
 * (`backend/test/every-surface-adapter-meets-the-connector-contract.test.ts`).
 *
 * The suite runs every adapter in the registry (`CLIENT_SURFACES`) through the same checks. Most checks need nothing but the adapter;
 * the ones that need a vendor body, a vendor signature or the vendor's own mention markup read them from the adapter's fixture: a file
 * in this directory named by the adapter's registry key (`<vendor>.ts`), exporting `conformanceFixture`. An adapter with no fixture
 * fails the suite, so a new surface cannot join the registry without supplying one.
 *
 * Every id a fixture names is of its vendor's own shape (`SurfaceAdapter.ids`), and every body is one the vendor itself sends.
 */
import type { SurfaceRequest } from '../../../lambda/src/lib/client-surface/surface';
import type { VendRefusal } from '../../../lambda/src/lib/connectors/person-vend';

export interface SurfaceConformanceFixture {
  /** The registry key of the adapter this fixture is for. */
  vendor: string;
  /** The connector's declared workspaces and apps. The first of each delivers every body the fixture builds. */
  connector: { teamIds: string[]; appIds: string[] };
  /** The delivery kind a person's message and a join arrive under (the vend reads `events` and `interactions`). */
  messageKind: string;
  /** Ids of the vendor's own shapes. */
  ids: {
    /** A bound channel that is not a direct channel. */
    channel: string;
    /** A direct channel a private thread is answered in. */
    directChannel: string;
    /** A workspace the connector does not declare. */
    otherTeam: string;
    /** The connector's own app's user in the workspace (what `whoami` answers). */
    self: string;
    /** An assistant's own app's user (its bot user). */
    assistantApp: string;
    /** Surface users: a linked member, a second linked member, someone unlinked, someone whose link cannot be read, someone linked to a person who is no member, another app's bot user. */
    jordan: string;
    maria: string;
    stranger: string;
    flaky: string;
    exMember: string;
    otherBot: string;
  };
  /** Sign a raw body as the vendor does at an instant (seconds), as the headers the ingress queues with it. */
  sign(rawBody: string, secret: string, timestampSec: number): { signature: string; timestamp: string };
  /** A message reference of the vendor's shape, distinct per `n`. */
  messageRef(n: number): string;
  /** The vendor's body of a plain message a person posted. `team` is the delivering workspace; `userTeam` the person's own, where it differs. */
  message(m: { user: string; channel: string; ts: string; text: string; team?: string; userTeam?: string }): string;
  /** The vendor's body of a person joining a channel. */
  joined(m: { user: string; channel: string; userTeam?: string }): string;
  /** Bodies the adapter must refuse as a person's message, each with the refusal the vend counts it under. */
  refusals: Array<{ name: string; body: string; reason: VendRefusal }>;
  /** A body of a person's message whose words are not text (an object, a number): the extractor answers null. */
  nonText: string;
  /**
   * The vendor's own markup for a mention of one user, as its composer writes it. Absent exactly where the adapter declares no
   * `mentionsOf` (a surface whose text carries no mention markup).
   */
  mention?(user: string): string;
  /** Markup a person may type that the vendor would make active (a broadcast, a mention, a disguised link): never active once said. */
  activeMarkup: string[];
  /** The words a request says, as the vendor renders them to a reader. */
  said(req: SurfaceRequest): string;
  /** Whether a request that says text tells the vendor to parse no mention, broadcast or link in it beyond the markup the adapter wrote. */
  inert(req: SurfaceRequest): boolean;
}
