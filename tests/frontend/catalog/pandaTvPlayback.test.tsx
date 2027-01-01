import { act, render } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { PandaMovieDialog } from '@/modules/catalog/components/PandaMovieDialog';
import { pandaTvPlayback } from '@/modules/catalog/lib/pandaTvPlayback';
import type { PandaMovieMessage } from '@/platform/contracts';
import type { MediaItem } from '@/modules/catalog/model/media';

const f = vi.hoisted(() => ({
  source: { enabledSourceIds: ['m3u-test'], runtimes: {} as Record<string, unknown> },
  credentials: null as object | null,
  player: { activeStream: null as { id: string } | null, sessionId: null as string | null, isRecording: false, setIsFullscreen: vi.fn(), playStream: vi.fn() },
  prepare: vi.fn(),
  reply: vi.fn(),
  details: vi.fn(),
  url: vi.fn(),
  error: vi.fn(),
  receive: null as ((m: PandaMovieMessage) => void) | null,
}));
vi.mock('@/platform/tauri', () => ({
  tauriApi: { pandaMoviePrepareTv: f.prepare, pandaMovieReply: f.reply },
}));
vi.mock('@/platform/desktop', () => ({
  desktopApi: {
    isDesktop: () => true,
    onPandaMovies: async (handler: typeof f.receive) => {
      f.receive = handler;
      return () => {};
    },
  },
}));
vi.mock('@/modules/sources/public/store/useSourceStore', () => ({
  useSourceStore: { getState: () => f.source },
}));
vi.mock('@/modules/sources/public/store/useAuthStore', () => ({
  getXtreamCredentials: () => f.credentials,
  resolveXtreamSourceId: (id: string) => id,
}));
vi.mock('@/modules/sources/public/data/xtreamClient', () => ({
  getVodInfo: f.details,
  getStreamUrl: f.url,
}));
vi.mock('@/modules/playback/public/store/usePlayerStore', () => ({
  usePlayerStore: { getState: () => f.player },
}));
vi.mock('@/shared/notifications/useNotificationStore', () => ({ notify: { error: f.error } }));

const movie: MediaItem = {
  id: 'local',
  sourceId: 'm3u-test',
  sourceItemId: 'one',
  categoryId: 'visible',
  type: 'vod',
  title: 'Órbita Azul',
  posterUrl: '',
};
const requestId = 'a'.repeat(32);
beforeEach(() => {
  vi.clearAllMocks();
  f.source = {
    enabledSourceIds: ['m3u-test'],
    runtimes: {
      'm3u-test': {
        playlist: { entries: [{ id: 'one', url: 'synthetic-only', headers: { Test: 'fixture' } }] },
      },
    },
  };
  f.credentials = null;
  f.player.activeStream = null;
  f.player.sessionId = null;
  f.player.isRecording = false;
  f.receive = null;
  f.prepare.mockResolvedValue(true);
  f.reply.mockResolvedValue(true);
  f.details.mockResolvedValue({ movie_data: { container_extension: 'mkv' } });
  f.url.mockReturnValue('synthetic-xtream');
});

it('routes Movies listener -> fresh play choice -> native prep -> accepted -> public player model', async () => {
  const details = vi.fn();
  render(
    <PandaMovieDialog
      items={[movie]}
      sources={new Set(['m3u-test'])}
      categories={new Map([['visible', 'Visible']])}
      hidden={new Set()}
      onDetails={details}
    />,
  );
  await act(async () => {
    f.receive!({ requestId, request: { op: 'searchplay', query: 'orbita' } });
  });
  const results = f.reply.mock.calls[0]![1];
  expect(results.items[0].play).toBe(true);
  expect(Object.keys(results.items[0]).sort()).toEqual(['id', 'play', 'title']);
  const order: string[] = [];
  f.prepare.mockImplementation(async () => {
    order.push('prepare');
    return true;
  });
  f.reply.mockImplementation(async (_, r) => {
    order.push(r.status);
    return true;
  });
  f.player.playStream.mockImplementation(() => {
    order.push('model');
  });
  await act(async () => {
    f.receive!({ requestId, request: { op: 'play', id: results.items[0].id } });
  });
  expect(order).toEqual(['prepare', 'accepted', 'model']);
  expect(f.prepare).toHaveBeenCalledWith(requestId, null);
  expect(f.player.setIsFullscreen).toHaveBeenCalledWith(true);
  expect(f.player.playStream).toHaveBeenCalledWith(
    expect.objectContaining({
      sourceId: 'm3u-test',
      streamUrl: 'synthetic-only',
      httpHeaders: { Test: 'fixture' },
    }),
  );
  expect(details).not.toHaveBeenCalled();
  expect(f.details).not.toHaveBeenCalled();
});

it('resolves Xtream details with that source credentials and uses public playback helper', async () => {
  const xtream = { ...movie, sourceId: 'xtream-test' };
  const credentials = { url: 'synthetic', username: 'fixture', password: 'fixture' };
  f.credentials = credentials;
  f.source.enabledSourceIds = ['xtream-test'];
  expect(await pandaTvPlayback.play(xtream, requestId, () => true)).toBe(true);
  expect(f.details).toHaveBeenCalledWith(credentials, 'one', expect.any(AbortSignal));
  expect(f.url).toHaveBeenCalledWith(credentials, 'vod', 'one', 'mkv');
  expect(f.player.playStream).toHaveBeenCalledWith(
    expect.objectContaining({ streamUrl: 'synthetic-xtream' }),
  );
});

it.each(['busy', 'stale', 'disabled', 'missing', 'unknown', 'credentials'])(
  'rejects %s before native placement',
  async (mode) => {
    let item = movie;
    if (mode === 'busy') f.player.activeStream = { id: "other" };
    if (mode === 'disabled') f.source.enabledSourceIds = [];
    if (mode === 'missing') f.source.runtimes = {};
    if (mode === 'unknown') {
      item = { ...movie, sourceId: 'other' };
      f.source.enabledSourceIds = ['other'];
    }
    if (mode === 'credentials') {
      item = { ...movie, sourceId: 'xtream-test' };
      f.source.enabledSourceIds = ['xtream-test'];
    }
    expect(await pandaTvPlayback.play(item, requestId, () => mode !== 'stale')).toBe(false);
    expect(f.prepare).not.toHaveBeenCalled();
    expect(f.player.playStream).not.toHaveBeenCalled();
  },
);

it.each(['nonsecondary', 'failed placement', 'stale native request', 'placement exception'])(
  'does not play after %s',
  async (mode) => {
    if (mode === 'placement exception') f.prepare.mockRejectedValue(new Error('private'));
    else if (mode === 'stale native request') f.reply.mockResolvedValue(false);
    else f.prepare.mockResolvedValue(false);
    expect(await pandaTvPlayback.play(movie, requestId, () => true)).toBe(false);
    expect(f.player.playStream).not.toHaveBeenCalled();
    expect(f.player.setIsFullscreen).not.toHaveBeenCalled();
  },
);

it.each(['stale', 'busy', 'disabled', 'source replaced'])(
  'rechecks %s after native round trip',
  async (mode) => {
    let current = true;
    f.prepare.mockImplementation(async () => {
      if (mode === 'stale') current = false;
      if (mode === 'busy') f.player.activeStream = { id: "other" };
      if (mode === 'disabled') f.source.enabledSourceIds = [];
      if (mode === 'source replaced') f.source.runtimes = {};
      return true;
    });
    expect(await pandaTvPlayback.play(movie, requestId, () => current)).toBe(false);
    expect(f.reply).not.toHaveBeenCalled();
    expect(f.player.playStream).not.toHaveBeenCalled();
  },
);

it('rejects changed Xtream credentials after detail resolution', async () => {
  f.credentials = {};
  f.source.enabledSourceIds = ['xtream-test'];
  f.details.mockImplementation(async () => {
    f.credentials = {};
    return { movie_data: { container_extension: 'mkv' } };
  });
  expect(
    await pandaTvPlayback.play({ ...movie, sourceId: 'xtream-test' }, requestId, () => true),
  ).toBe(false);
  expect(f.prepare).not.toHaveBeenCalled();
});

 it('replaces only a known, unchanged session when the user explicitly selects another movie', async () => {
  f.player.activeStream = { id: 'current' };
  f.player.sessionId = 'old-session';
  expect(await pandaTvPlayback.play(movie, requestId, () => true)).toBe(true);
  expect(f.prepare).toHaveBeenCalledWith(requestId, 'old-session');
  expect(f.player.playStream).toHaveBeenCalledOnce();
 });
 it('refuses a changed prior session or active recording', async () => {
  f.player.activeStream = { id: 'current' };
  f.player.sessionId = 'old-session';
  f.prepare.mockImplementation(async () => { f.player.sessionId = 'new-session'; return true; });
  expect(await pandaTvPlayback.play(movie, requestId, () => true)).toBe(false);
  expect(f.reply).not.toHaveBeenCalled();
  expect(f.player.playStream).not.toHaveBeenCalled();
  f.player.isRecording = true;
  expect(await pandaTvPlayback.play(movie, requestId, () => true)).toBe(false);
 });
