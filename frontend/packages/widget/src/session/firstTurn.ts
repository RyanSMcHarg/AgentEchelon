/**
 * A HOST'S FIRST TURN (the loader's `open`, SPEC-EMBEDDABLE-WIDGET): plain text the person's conversation sends as their
 * first message once it is ready. Bounded, and trimmed; anything else is no first turn.
 */
export const MAX_FIRST_TURN = 500;

export function firstTurnOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text && text.length <= MAX_FIRST_TURN ? text : undefined;
}

/**
 * THE PAGES WHOSE FIRST TURN IS KEPT, BY MODE. A first turn is sent as the person, so it is kept only from a page the
 * deployment already trusts to act for that person in this mode: the declared signed-in hosts, which post the person's
 * own token, in signed-in mode; the assertion hosts, which vouch for the person, in host mode; and the embed hosts for a
 * guest, whose one conversation is the visit itself. A page that may only frame the widget never speaks for a signed-in
 * person.
 */
export function firstTurnHosts(
  mode: 'guest' | 'host' | 'signed-in',
  hosts: { embed: ReadonlySet<string>; assertion: ReadonlySet<string>; signIn: ReadonlySet<string> },
): ReadonlySet<string> {
  return mode === 'signed-in' ? hosts.signIn : mode === 'host' ? hosts.assertion : hosts.embed;
}

/** The host's `open`, as the loader posts it (`embed.ts`). */
export const FRAME_COMMAND = 'ae:widget-command';

/**
 * THE HOST'S `open`, heard from the frame's own parent alone. A first turn is sent as the person, so it is kept only
 * when that parent's origin is one `firstTurnHosts` names for this mode; from any other parent the command only opens
 * the panel.
 */
export function commandListener(win: Window, hosts: ReadonlySet<string>) {
  return (handler: (conversationArn?: string, firstTurn?: string) => void): (() => void) => {
    const listener = (event: MessageEvent) => {
      if (event.source !== win.parent || win.parent === win) return;
      const d = event.data as { type?: unknown; conversationArn?: unknown; firstTurn?: unknown } | null;
      if (d?.type !== FRAME_COMMAND) return;
      handler(
        typeof d.conversationArn === 'string' && d.conversationArn ? d.conversationArn : undefined,
        hosts.has(event.origin) ? firstTurnOf(d.firstTurn) : undefined,
      );
    };
    win.addEventListener('message', listener);
    return () => win.removeEventListener('message', listener);
  };
}
