import { useCallback, useEffect, useRef, useState } from 'react';
import { getOutfitMediaLinks, getOutfitProject, patchOutfitNode } from '../api/client';
import type { OutfitMediaRequest, OutfitProject } from '../api/types';
import { errorText } from '../products/format';
import { hasOpenJob, mediaKey, OUTFIT_POLL_MS } from './graph';

export interface XY {
  x: number;
  y: number;
}

/**
 * The project graph, asked again every 3 s while any job is pending or running, and at once after
 * an action (`reload`). A slower answer never overwrites a newer one; a failed load keeps the
 * last graph on screen and tries again, except for a project that does not exist.
 *
 * `positions` holds where the user dropped nodes until the server answers with the same place,
 * so a poll that left before the drag was saved does not jump a node back. `move` saves them.
 */
export function useOutfitGraph(projectId: string) {
  const [project, setProject] = useState<OutfitProject | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [positions, setPositions] = useState<Readonly<Record<string, XY>>>({});
  const loadRef = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let started = 0;
    let applied = 0;

    const load = async () => {
      const mine = ++started;
      clearTimeout(timer);
      try {
        const p = await getOutfitProject(projectId);
        if (cancelled || mine < applied) return;
        applied = mine;
        setProject(p);
        setError(null);
        // A position the server now holds (or a node that is gone) needs no local copy.
        setPositions((prev) => {
          const kept = Object.entries(prev).filter(([id, at]) => {
            const n = p.nodes.find((node) => node.id === id);
            return n !== undefined && (n.x !== at.x || n.y !== at.y);
          });
          return kept.length === Object.keys(prev).length ? prev : Object.fromEntries(kept);
        });
        if (hasOpenJob(p) && mine === started) timer = setTimeout(() => void load(), OUTFIT_POLL_MS);
      } catch (err) {
        if (cancelled || mine < applied) return;
        setError(errorText(err));
        if ((err as { status?: unknown }).status === 404) setNotFound(true);
        else if (mine === started) timer = setTimeout(() => void load(), OUTFIT_POLL_MS);
      }
    };
    loadRef.current = load;
    void load();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [projectId]);

  /** Loads now; resolves once that answer is applied (or dropped as stale). */
  const reload = useCallback(() => loadRef.current(), []);

  /**
   * Saves dropped positions (one PATCH per node; a move resets nothing). A refused one goes back
   * to the server's place; resolves with the error text, or null when every save went through.
   */
  const move = useCallback(
    async (moves: ReadonlyArray<{ id: string } & XY>): Promise<string | null> => {
      if (moves.length === 0) return null;
      setPositions((prev) => ({ ...prev, ...Object.fromEntries(moves.map((m) => [m.id, { x: m.x, y: m.y }])) }));
      const results = await Promise.allSettled(moves.map((m) => patchOutfitNode(m.id, { x: m.x, y: m.y })));
      const failed = moves.filter((_, i) => results[i]!.status === 'rejected');
      if (failed.length > 0) {
        setPositions((prev) => Object.fromEntries(Object.entries(prev).filter(([id]) => !failed.some((f) => f.id === id))));
      }
      await reload();
      const firstError = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      return firstError ? `Không lưu được vị trí: ${errorText(firstError.reason)}` : null;
    },
    [reload],
  );

  return { project, error, notFound, reload, positions, move };
}

/** Renew a link this long before it expires; retry a failed or missing one after this long. */
const RENEW_BEFORE_MS = 60_000;
const MIN_RENEW_MS = 5_000;
const RETRY_MS = 15_000;
/** The server signs at most this many per request. */
const MEDIA_BATCH = 200;

/**
 * Signed URLs of the outfit files on screen, by `mediaKey`. Only files without a fresh link are
 * asked for, so the 3-second poll asks for nothing new; each link is renewed shortly before it
 * expires. A file the server cannot serve yet has no URL and is asked for again later.
 */
export function useOutfitMedia(requests: readonly OutfitMediaRequest[]): Readonly<Record<string, string>> {
  const cache = useRef(new Map<string, { url: string; expiresAt: number }>());
  const [urls, setUrls] = useState<Readonly<Record<string, string>>>({});
  const byKey = new Map(requests.map((r) => [mediaKey(r), r]));
  const keysKey = [...byKey.keys()].sort().join(',');
  const reqRef = useRef(byKey);
  reqRef.current = byKey;

  useEffect(() => {
    if (keysKey === '') return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const keys = keysKey.split(',');
    const fresh = (k: string) => (cache.current.get(k)?.expiresAt ?? 0) - Date.now() > RENEW_BEFORE_MS;

    async function load() {
      let delay = RETRY_MS;
      try {
        const stale = keys.filter((k) => !fresh(k));
        for (let i = 0; i < stale.length; i += MEDIA_BATCH) {
          const batch = stale.slice(i, i + MEDIA_BATCH).flatMap((k) => {
            const r = reqRef.current.get(k);
            return r ? [r] : [];
          });
          if (batch.length === 0) continue;
          const links = await getOutfitMediaLinks(batch);
          if (cancelled) return;
          for (const l of links) {
            if (!l.available || !l.url || !l.expires_at) continue;
            cache.current.set(mediaKey(l), { url: l.url, expiresAt: Date.parse(l.expires_at) });
          }
          setUrls(Object.fromEntries([...cache.current].map(([k, l]) => [k, l.url])));
        }
        const expiries = keys.flatMap((k) => {
          const at = cache.current.get(k)?.expiresAt;
          return at === undefined || Number.isNaN(at) ? [] : [at];
        });
        if (expiries.length === keys.length) delay = Math.max(MIN_RENEW_MS, Math.min(...expiries) - Date.now() - RENEW_BEFORE_MS);
      } catch {
        // The pictures keep their placeholder; the next try comes later.
      }
      if (!cancelled) timer = setTimeout(() => void load(), delay);
    }
    void load();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [keysKey]);

  return urls;
}
