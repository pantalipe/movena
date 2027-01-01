import { act, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { usePandaMoviesNavigation } from '@/app/hooks/usePandaMoviesNavigation';
import { PandaMovieDialog } from '@/modules/catalog/components/PandaMovieDialog';
import type { PandaMovieMessage } from '@/platform/contracts';

const f = vi.hoisted(() => ({
  desktop: true,
  player: { activeStream: null as unknown },
  source: { isInitializing: false, initializationError: null as string | null },
  auth: { isInitializing: false, initializationError: null as string | null },
  receive: null as ((message: PandaMovieMessage) => void) | null,
  movies: null as ((message: PandaMovieMessage) => void) | null,
  reply: vi.fn(),
  category: null as string | null,
  setSelectedCategory: vi.fn(),
  unlisten: vi.fn(),
  unmovies: vi.fn(),
}));
vi.mock('@/platform/desktop', () => ({
  desktopApi: {
    isDesktop: () => f.desktop,
    onPandaMoviesNavigation: async (handler: typeof f.receive) => {
      f.receive = handler;
      return f.unlisten;
    },
    onPandaMovies: async (handler: typeof f.movies) => {
      f.movies = handler;
      return f.unmovies;
    },
  },
}));
vi.mock('@/platform/tauri', () => ({ tauriApi: { pandaMovieReply: f.reply } }));
vi.mock('@/modules/settings/public/store/useSettingsStore', () => ({
  useSettingsStore: { getState: () => ({ selectedCategoryIds: { vod: f.category }, setSelectedCategory: f.setSelectedCategory }) },
}));
vi.mock('@/modules/playback/public/store/usePlayerStore', () => ({
  usePlayerStore: { getState: () => f.player },
}));
vi.mock('@/modules/sources/public/store/useSourceStore', () => ({
  useSourceStore: { getState: () => f.source },
}));
vi.mock('@/modules/sources/public/store/useAuthStore', () => ({
  useAuthStore: { getState: () => f.auth },
}));
vi.mock('@/modules/catalog/lib/pandaTvPlayback', () => ({
  pandaTvPlayback: { busy: () => false, play: vi.fn() },
}));

function Root({ blocked = false, catalogue = false }: { blocked?: boolean; catalogue?: boolean }) {
  const requested = usePandaMoviesNavigation(blocked);
  const location = useLocation();
  return (
    <>
      <span data-testid="path">{location.pathname}</span>
      {catalogue && requested.movies && (
        <PandaMovieDialog
          items={[]}
          sources={new Set()}
          categories={new Map()}
          hidden={new Set()}
          onDetails={() => {}}
        />
      )}
    </>
  );
}
function mount(path = '/', blocked = false, catalogue = false) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Root blocked={blocked} catalogue={catalogue} />
    </MemoryRouter>,
  );
}
async function request() {
  await act(async () => {
    f.receive?.({ requestId: 'a'.repeat(32), request: { op: 'movies' } });
  });
  return f.reply.mock.lastCall?.[1];
}
beforeEach(() => {
  vi.clearAllMocks();
  f.desktop = true;
  f.receive = null;
  f.movies = null;
  f.player.activeStream = null;
  f.category = null;
  f.setSelectedCategory.mockImplementation((_type, id) => { f.category = id; });
  f.source = { isInitializing: false, initializationError: null };
  f.auth = { isInitializing: false, initializationError: null };
  f.reply.mockResolvedValue(true);
});

it('does nothing on normal startup; authenticated request waits for global catalogue without navigation', async () => {
  const view = mount('/', false, true);
  expect(screen.getByTestId('path').textContent).toBe('/');
  expect(f.reply).not.toHaveBeenCalled();
  expect(await request()).toEqual({ status: 'pending' });
  expect(screen.getByTestId('path').textContent).toBe('/');
  expect(f.movies).toBeTypeOf('function');
  expect(await request()).toEqual({ status: 'ready' });
  view.unmount();
  await act(async () => {});
  expect(f.unlisten).toHaveBeenCalledOnce();
  expect(f.unmovies).toHaveBeenCalledOnce();
});

it('searches from another route during playback without changing category or route', async () => {
  mount('/series', false, true);
  f.category = 'other-category';
  f.player.activeStream = { id: 'current' };
  expect(await request()).toEqual({ status: 'pending' });
  expect(f.setSelectedCategory).not.toHaveBeenCalled();
  expect(await request()).toEqual({ status: 'ready' });
  expect(screen.getByTestId('path').textContent).toBe('/series');
});

it('Movies without loaded catalogue remains pending, including while sources initialize', async () => {
  const view = mount('/movies');
  expect(await request()).toEqual({ status: 'pending' });
  view.unmount();
  f.source.isInitializing = true;
  mount('/');
  expect(await request()).toEqual({ status: 'pending' });
  expect(screen.getByTestId('path').textContent).toBe('/');
});

it('fails closed on startup failure and unsafe routes, even though read-only queries do not change local workflows', async () => {
  for (const path of [
    '/settings',
    '/m3u-editor/source',
    '/movies?reset=1',
    '/unknown',
    '/movies#unsafe',
  ]) {
    const view = mount(path);
    expect(await request()).toEqual({ status: 'unavailable' });
    view.unmount();
  }
  const blocked = mount('/', true);
  expect(await request()).toEqual({ status: 'unavailable' });
  blocked.unmount();
  const view = mount('/series');
  f.player.activeStream = {};
  expect(await request()).toEqual({ status: 'pending' });
  f.player.activeStream = null;
  f.auth.initializationError = 'synthetic';
  expect(await request()).toEqual({ status: 'unavailable' });
  f.auth.initializationError = null;
  const dialog = document.createElement('div');
  dialog.setAttribute('role', 'dialog');
  document.body.append(dialog);
  expect(await request()).toEqual({ status: 'pending' });
  dialog.remove();
  expect(screen.getByTestId('path').textContent).toBe('/series');
  view.unmount();
});

it('rechecks current player state, shutdown and unmount before processing events', async () => {
  const view = mount('/movies', false, true);
  expect(await request()).toEqual({ status: 'pending' });
  expect(await request()).toEqual({ status: 'ready' });
  f.player.activeStream = {};
  expect(await request()).toEqual({ status: 'ready' });
  f.player.activeStream = null;
  window.dispatchEvent(new Event('pagehide'));
  expect(await request()).toEqual({ status: 'unavailable' });
  view.unmount();
  f.reply.mockClear();
  await request();
  expect(f.reply).not.toHaveBeenCalled();
});

it('rejects arbitrary navigation payloads and ignores the bridge in normal browser mode', async () => {
  const view = mount();
  await act(async () => {
    for (const message of [
      { requestId: 'bad', request: { op: 'movies' } },
      { requestId: 'a'.repeat(32), request: { op: 'movies', path: '/movies' } },
      { requestId: 'a'.repeat(32), request: { op: 'search', query: 'ab' } },
    ])
      f.receive?.(message as PandaMovieMessage);
  });
  expect(f.reply).not.toHaveBeenCalled();
  view.unmount();
  f.receive = null;
  f.desktop = false;
  mount();
  expect(f.receive).toBeNull();
});
