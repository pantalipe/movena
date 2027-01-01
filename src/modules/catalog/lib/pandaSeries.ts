import type { PandaMovieMessage, PandaMovieReply } from '@/platform/contracts';
import type { MediaItem } from '../model/media';

export type SeriesEpisode = { id: string; season: number; episode: number; title: string };
export type SeriesHistory = { id?: string | undefined; season?: number | undefined; episode?: number | undefined; seconds: number };
export type SeriesDetails = {
  episodes: SeriesEpisode[];
  history: () => SeriesHistory | undefined;
  valid: () => boolean;
  play: (episode: SeriesEpisode, seconds: number, requestId: string, current: () => boolean) => Promise<boolean>;
};
export type SeriesCatalogue = {
  items: readonly MediaItem[];
  sources: ReadonlySet<string>;
  categories: ReadonlyMap<string, string>;
  hidden: ReadonlySet<string>;
};
type Choice = { id: string; title: string; play?: true };
type MenuAction = () => Promise<Choice[]>;
type PlayAction = (requestId: string) => Promise<boolean>;
type Action = { menu: MenuAction } | { play: PlayAction };
const safeText = (value: string, min: number, max: number) => typeof value === 'string' &&
  value === value.trim() && [...value].length >= min && [...value].length <= max &&
  /[\p{L}\p{N}]/u.test(value) && /^[\p{L}\p{N} ''.,:!?()[\]+&.-]+$/u.test(value);
const fold = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const opaque = (id: string) => typeof id === 'string' && /^[0-9a-f]{32}$/.test(id);
const timeLabel = (seconds: number) => {
  const whole = Math.floor(seconds);
  return String(Math.floor(whole / 60)).padStart(2, '0') + ':' + String(whole % 60).padStart(2, '0');
};
const epLabel = (e: SeriesEpisode) => `T${e.season} E${e.episode}`;
const clean = (text: string) => [...text.replace(/[^\p{L}\p{N} ''.,:!?()[\]+&.-]/gu, ' ').trim()].slice(0, 68).join('');
const lifetime = 90_000;
const maximum = 100_000;
function remembered(details: SeriesDetails) {
  const h = details.history();
  if (!h) return undefined;
  const e = details.episodes.find(e => e.id === h.id) ??
    details.episodes.find(e => e.season === h.season && e.episode === h.episode);
  if (!e) return undefined;
  return { episode: e, seconds: Number.isFinite(h.seconds) && h.seconds > 0 ? h.seconds : 0 };
}

/** Ephemeral opaque tickets. No URLs, provider IDs, or reusable playback authority leave the app. */
export function createPandaSeries(
  view: SeriesCatalogue,
  reply: (requestId: string, message: PandaMovieReply) => Promise<boolean>,
  load: (series: MediaItem, current: () => boolean) => Promise<SeriesDetails | null>,
  safe: (op: string) => boolean,
  now = () => performance.now(),
) {
  const actions = new Map<string, Action>();
  let expires = 0;
  let busy = false;
  let closed = false;
  function allowed(series: MediaItem) {
    return series.type === 'series' && !!series.id && !!series.sourceItemId && !!series.sourceId &&
      view.sources.has(series.sourceId) && !!series.categoryId && view.categories.has(series.categoryId) &&
      !view.hidden.has(series.categoryId) && safeText(series.title, 1, 96);
  }
  function current(series: MediaItem) {
    return !closed && now() < expires && view.items.includes(series) && allowed(series);
  }
  function add(title: string, action: Action): Choice {
    const id = crypto.randomUUID().replaceAll('-', '');
    actions.set(id, action);
    return { id, title, ...('play' in action ? { play: true as const } : {}) };
  }
  function menu(title: string, action: MenuAction) { return add(title, { menu: action }); }
  function showSeries(series: MediaItem, details: SeriesDetails): Choice[] {
    const fresh = () => current(series) && details.valid();
    const episodes = [...details.episodes].filter(e =>
      e.id && Number.isInteger(e.season) && e.season >= 0 && e.season <= 9999 &&
      Number.isInteger(e.episode) && e.episode >= 0 && e.episode <= 99999)
      .sort((a,b) => a.season - b.season || a.episode - b.episode || a.id.localeCompare(b.id));
    if (!episodes.length || episodes.length > 20_000 || !fresh()) return [];
    const seasons = [...new Set(episodes.map(e => e.season))];
    const first = episodes.find(e => e.season === 1 && e.episode === 1) ??
      episodes.find(e => e.season > 0) ?? episodes[0]!;
    const play = (e: SeriesEpisode, title: string, resume: boolean) => add(title, {
      play: async (requestId) => {
        if (!fresh() || !safe('seriesplay')) return false;
        const h = resume ? remembered(details) : undefined;
        // A stale resume ticket must never start a newly remembered episode or an unrelated position.
        if (resume && h?.episode.id !== e.id) return false;
        return details.play(e, h?.seconds ?? 0, requestId, () => fresh() && safe('seriesplay'));
      }
    });
    // Three real choices + back/next keeps native replies <= five, even huge seasons.
    const page = (labels: number[], index: number, row: (n: number) => Choice, back: () => Choice[], more: (i: number) => Choice[]) => {
      const result = labels.slice(index * 3, index * 3 + 3).map(row);
      result.push(menu(index === 0 ? 'Voltar' : 'Anterior', async () => index === 0 ? back() : more(index - 1)));
      if ((index + 1) * 3 < labels.length) result.push(menu('Mais', async () => more(index + 1)));
      return result;
    };
    const episodePage = (season: number, index: number): Choice[] => {
      if (!fresh()) return [];
      const list = episodes.filter(e => e.season === season);
      return page(list.map((_,i) => i), index, n => {
        const e = list[n]!;
        const title = clean(e.title);
        return play(e, `${epLabel(e)}${title ? ' - ' + title : ''}`, false);
      }, () => seasonPage(0), i => episodePage(season, i));
    };
    const seasonPage = (index: number): Choice[] => fresh() ?
      page(seasons, index, n => menu(`Temporada ${n}`, async () => episodePage(n,0)), root, seasonPage) : [];
    const root = (): Choice[] => {
      if (!fresh()) return [];
      const h = remembered(details);
      const choices = h ? [play(h.episode, `Continuar assistindo - ${epLabel(h.episode)} - ${timeLabel(h.seconds)}`, true)] :
        [play(first, `Começar do início - ${epLabel(first)}`, false)];
      choices.push(menu('Escolher episódio', async () => seasonPage(0)));
      return choices;
    };
    return root();
  }
  async function receive(message: PandaMovieMessage) {
    if (closed || !opaque(message?.requestId) || !message.request || Object.keys(message).length !== 2) return;
    const { requestId, request } = message;
    if (!['searchseries','seriesmenu','seriesplay'].includes(request.op)) return;
    if (busy || !safe(request.op) || Object.keys(request).length !== 2) {
      await reply(requestId, { status: 'unavailable' }); return;
    }
    busy = true;
    try {
      if (request.op === 'searchseries') {
        actions.clear();
        if (!safeText(request.query,2,80) || view.items.length > maximum) {
          await reply(requestId,{status:'unavailable'}); return;
        }
        expires = now() + lifetime;
        const needle=fold(request.query);
        const items = view.items.filter(s => allowed(s) && fold(s.title).includes(needle)).slice(0,5).map(series =>
          menu(series.title, async () => {
            if (!current(series)) return [];
            const data = await load(series, () => current(series) && safe('seriesmenu'));
            return data && current(series) && safe('seriesmenu') ? showSeries(series,data) : [];
          }));
        await reply(requestId,{status:'results',items});
        return;
      }
      if (request.op !== 'seriesmenu' && request.op !== 'seriesplay') return;
      const action = opaque(request.id) && now() < expires ? actions.get(request.id) : undefined;
      actions.clear();
      if (action && request.op === 'seriesmenu' && 'menu' in action) {
        expires = now() + lifetime;
        const items = await action.menu();
        if (!closed && safe(request.op) && items.length) {
          await reply(requestId,{status:'results',items}); return;
        }
      }
      if (action && request.op === 'seriesplay' && 'play' in action && await action.play(requestId)) return;
    } catch { /* provider details remain private; return only a bounded status */ }
    finally { busy = false; }
    await reply(requestId,{status:'unavailable'});
  }
  return {receive, dispose() { closed = true; actions.clear(); }};
}
