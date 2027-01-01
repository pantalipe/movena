import type { PandaMovieMessage, PandaMovieReply } from '@/platform/contracts';
import type { MediaItem } from '../model/media';

/** A committed Movies catalogue; source and hidden-category visibility are checked per item. */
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

// Keep processing bounded while covering large real-world VOD catalogues.
const maxMovies = 100_000;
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
  const pages = new Map<string, number>();
  let searchQuery = '';
  const token = () => crypto.randomUUID().replaceAll('-', '');
  let expires = 0;
  let pending: string | undefined;
  let closed = false;
  let playMenu = false;

  function current(movie: MediaItem) {
    return !closed && now() < expires && view.items.includes(movie) && allowed(view, movie);
  }

  function search(query: string, play: boolean, page = 0, paginated = true): PandaMovieReply {
    choices.clear();
    pages.clear();
    searchQuery = query;
    playMenu = play && !!playback;
    if (
      !safeText(query, 2, 80) ||
      !Number.isInteger(page) ||
      page < 0 ||
      page >= maxMovies / 5 ||
      view.items.length > maxMovies
    )
      return { status: 'unavailable' };
    const needle = fold(query);
    const items = [];
    let matched = 0;
    let hasMore = false;
    for (const movie of view.items) {
      if (!allowed(view, movie) || !fold(movie.title).includes(needle)) continue;
      if (matched++ < page * 5) continue;
      if (items.length === 5) {
        hasMore = true;
        break;
      }
      const id = token();
      choices.set(id, movie);
      items.push({ id, title: movie.title, ...(playMenu ? { play: true as const } : {}) });
    }
    expires = now() + lifetimeMs;
    if (!paginated) return { status: 'results', items };
    const previous = page > 0 ? token() : undefined;
    const next = hasMore ? token() : undefined;
    if (previous) pages.set(previous, page - 1);
    if (next) pages.set(next, page + 1);
    return {
      status: 'results',
      items,
      page,
      hasMore,
      ...(previous ? { previous } : {}),
      ...(next ? { next } : {}),
    };
  }

  async function receive(message: PandaMovieMessage) {
    if (closed || !opaque(message?.requestId) || Object.keys(message).length !== 2) return;
    const { requestId, request } = message;
    if (!pending && request?.op === 'page' && Object.keys(request).length === 4) {
      const target = pages.get(request.id);
      if (
        opaque(request.id) &&
        target !== undefined &&
        target === request.page &&
        request.query === searchQuery &&
        now() < expires
      ) {
        await reply(requestId, search(searchQuery, playMenu, target));
        return;
      }
    }
    if (!pending && request && Object.keys(request).length === 2) {
      if (
        request.op === 'search' ||
        request.op === 'searchplay' ||
        request.op === 'searchpage' ||
        request.op === 'searchplaypage'
      ) {
        await reply(
          requestId,
          search(
            request.query,
            request.op === 'searchplay' || request.op === 'searchplaypage',
            0,
            request.op === 'searchpage' || request.op === 'searchplaypage',
          ),
        );
        return;
      }
      if (request.op === 'play' && opaque(request.id)) {
        const movie = choices.get(request.id);
        if (playMenu && playback && movie) {
          choices.clear();
          pages.clear();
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
          pages.clear();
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
      pages.clear();
      if (pending) prompt(null);
      pending = undefined;
    },
  };
}
