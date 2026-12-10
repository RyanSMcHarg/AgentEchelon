import { useEffect, useRef, useState } from 'react';
import { peekSurfaceLink, surfaceLinkOf, SURFACE_LINK_QUERY, type SurfaceLink } from '../services/surfaceLinkService';

/** A link offer the person is asked to confirm: what it is for, as its vendor attested it when it was made. */
export interface PendingSurfaceLink extends SurfaceLink { teamId: string; accountName?: string }

/**
 * A LINK OFFER FROM A CLIENT SURFACE (`?linkAccount=<connector id>.<token>`, integrated edition PLAN, Phase 4a item 3), read once the
 * person is signed in and ready. NOTHING IS SPENT: the token is taken off the address at once (and the page sends no referrer while
 * it is there), the offer is read, and the page asks the person to confirm the account it names (`SurfaceLinkConfirm`). Answers the
 * offer to confirm, or an error code where it could not be read.
 */
export function useSurfaceLink(ready: boolean): { pending: PendingSurfaceLink | null; error: string | null; clear: () => void } {
  const taken = useRef(false);
  const [pending, setPending] = useState<PendingSurfaceLink | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (taken.current) return;
    const link = surfaceLinkOf(window.location.search);
    if (!link) return;
    // OFF THE ADDRESS AT ONCE, signed in or not, so neither history nor a referrer carries it.
    taken.current = true;
    const url = new URL(window.location.href);
    url.searchParams.delete(SURFACE_LINK_QUERY);
    window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
    const meta = document.createElement('meta');
    meta.name = 'referrer';
    meta.content = 'no-referrer';
    document.head.appendChild(meta);
    sessionStorage.setItem('ae.surfaceLink.offer', JSON.stringify(link));
  }, []);
  useEffect(() => {
    if (!ready) return;
    const raw = sessionStorage.getItem('ae.surfaceLink.offer');
    if (!raw) return;
    sessionStorage.removeItem('ae.surfaceLink.offer');
    let link: SurfaceLink | null = null;
    try { link = JSON.parse(raw) as SurfaceLink; } catch { link = null; }
    if (!link) return;
    const held = link;
    void peekSurfaceLink(held)
      .then((p) => setPending({ ...held, teamId: p.teamId, ...(p.accountName ? { accountName: p.accountName } : {}) }))
      .catch((e: { code?: string }) => setError(e?.code || 'generic'));
  }, [ready]);
  return { pending, error, clear: () => { setPending(null); setError(null); } };
}
