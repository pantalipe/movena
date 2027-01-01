import type { PandaMovieMessage, PandaMovieReply } from '@/platform/contracts';
import type { MediaItem } from '../model/media';

/** A single committed Movies view, after category, visibility and genre filtering. */
export interface MovieCatalogue {
  items: readonly MediaItem[];
  sources: ReadonlySet<string>;
  categories: ReadonlyMap<string, string>;
  hidden: ReadonlySet<string>;
}

export interface MoviePrompt {
  title: string;
  remainingMs: number;
  finish: (accepted: boolean) => void;
}

export interface MoviePlayback {
  busy: () => boolean;
  play: (movie: MediaItem, requestId: string, current: () => boolean) => Promise<boolean>;
}

const maxMovies = 20_000;
const lifetimeMs = 90_000;
const opaque = (id: string) => typeof id === 'string' && /^[0-9a-f]{32}$/.test(id);

function safeText(text: string, min: number, max: number) {
  return (
    typeof text === 'string' &&
    text.length <= max * 2 &&
    text === text.trim() &&
    [...text].length >= min &&
    [...text].length <= max &&
    /[\p{L}\p{N}]/u.test(text) &&
    /^[\p{L}\p{N} '’.,:!?()[\]+&…-]+$/u.test(text)
  );
}

function fold(text: string) {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

function allowed(view: MovieCatalogue, movie: MediaItem) {
  return (
    movie.type === 'vod' &&
    !!movie.id &&
    !!movie.sourceItemId &&
    !!movie.sourceId &&
    view.sources.has(movie.sourceId) &&
    !!movie.categoryId &&
    view.categories.has(movie.categoryId) &&
    !view.hidden.has(movie.categoryId) &&
    safeText(movie.title, 1, 96)
  );
}

/** Never send provider identities, source names, artwork, paths, URLs or headers. */
export function createPandaMovies(
  view: MovieCatalogue,
  reply: (requestId: string, message: PandaMovieReply) => Promise<boolean>,
  prompt: (dialog: MoviePrompt | null) => void,
  openDetails: (movie: MediaItem) => void,
  now = () => performance.now(),
  playback?: MoviePlayback,
) {
  const choices = new Map<string, MediaItem>();
  let expires = 0;
  let pending: string | undefined;
  let closed = false;
  let playMenu = false;

  function current(movie: MediaItem) {
    return !closed && now() < expires && view.items.includes(movie) && allowed(view, movie);
  }

  function search(query: string, play: boolean): PandaMovieReply {
    choices.clear();
    playMenu = play && !!playback;
    if (!safeText(query, 2, 80) || view.items.length > maxMovies) return { status: 'unavailable' };
    const needle = fold(query);
    const items = [];
    for (const movie of view.items) {
      if (!allowed(view, movie) || !fold(movie.title).includes(needle)) continue;
      const id = crypto.randomUUID().replaceAll('-', '');
      choices.set(id, movie);
      items.push({ id, title: movie.title, ...(playMenu ? { play: true as const } : {}) });
      if (items.length === 5) break;
    }
    expires = now() + lifetimeMs;
    return { status: 'results', items };
  }

  async function receive(message: PandaMovieMessage) {
    if (closed || !opaque(message?.requestId) || Object.keys(message).length !== 2) return;
    const { requestId, request } = message;
    if (!pending && request && Object.keys(request).length === 2) {
      if (request.op === 'search' || request.op === 'searchplay') {
        await reply(requestId, search(request.query, request.op === 'searchplay'));
        return;
      }
      if (request.op === 'play' && opaque(request.id)) {
        const movie = choices.get(request.id);
        if (playMenu && playback && movie) {
          choices.clear();
          if (!current(movie) || playback.busy()) {
            await reply(requestId, { status: 'unavailable' });
            return;
          }
          pending = request.id;
          try {
            // The adapter acknowledges the exact native request immediately before
            // committing the public player model. No desktop confirmation for play.
            if (await playback.play(movie, requestId, () => current(movie))) return;
          } catch {
            /* Only a bounded unavailable status may cross IPC. */
          } finally {
            pending = undefined;
          }
        }
      }
      if (request.op === 'select' && opaque(request.id)) {
        const ticket = request.id;
        const movie = choices.get(ticket);
        if (movie && current(movie)) {
          // Claim the entire menu before yielding. A stale native request cannot open a dialog.
          choices.clear();
          pending = ticket;
          const accepted = await reply(requestId, { status: 'pending' }).catch(() => false);
          if (!accepted || !current(movie)) {
            pending = undefined;
            return;
          }
          prompt({
            title: movie.title,
            remainingMs: expires - now(),
            finish(confirmed) {
              if (pending !== ticket) return;
              pending = undefined;
              prompt(null);
              if (confirmed && current(movie)) openDetails(movie);
            },
          });
          return;
        }
      }
    }
    await reply(requestId, { status: 'unavailable' });
  }

  return {
    receive,
    dispose() {
      closed = true;
      choices.clear();
      if (pending) prompt(null);
      pending = undefined;
    },
  };
}
