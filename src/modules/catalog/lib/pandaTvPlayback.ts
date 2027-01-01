import { tauriApi } from '@/platform/tauri';
import { playableFromMediaItem } from '@/modules/playback/public/lib/playback';
import { usePlayerStore } from '@/modules/playback/public/store/usePlayerStore';
import { useSourceStore } from '@/modules/sources/public/store/useSourceStore';
import { getXtreamCredentials } from '@/modules/sources/public/store/useAuthStore';
import { getVodInfo } from '@/modules/sources/public/data/xtreamClient';
import { notify } from '@/shared/notifications/useNotificationStore';
import type { MediaItem } from '../model/media';

export const pandaTvPlayback = {
  busy: () => {
    const p = usePlayerStore.getState();
    return p.isRecording || (!!p.activeStream && !p.sessionId);
  },
  async play(movie: MediaItem, requestId: string, current: () => boolean): Promise<boolean> {
    const previous = usePlayerStore.getState();
    const previousStream = previous.activeStream;
    const priorSessionId = previous.sessionId;
    const previousSessionId = previousStream ? priorSessionId : null;
    if (previousStream && String(previousStream.id) === String(movie.id)) return false;
    const source = movie.sourceId;
    const id = movie.sourceItemId;
    const runtime = source ? useSourceStore.getState().runtimes[source] : undefined;
    const credentials = source?.startsWith('xtream-') ? getXtreamCredentials(source) : null;
    const enabled = () => !!source && useSourceStore.getState().enabledSourceIds.includes(source);
    const ready = () =>
      current() &&
      enabled() &&
      !pandaTvPlayback.busy() &&
      usePlayerStore.getState().activeStream === previousStream &&
      usePlayerStore.getState().sessionId === priorSessionId &&
      (source?.startsWith('m3u-')
        ? useSourceStore.getState().runtimes[source] === runtime
        : !!source && getXtreamCredentials(source) === credentials);
    if (!source || !id || !ready()) return false;
    try {
      let resolved: MediaItem;
      if (source.startsWith('m3u-')) {
        const entry = useSourceStore
          .getState()
          .runtimes[source]?.playlist?.entries.find((e) => e.id === id);
        if (!entry?.url) return false;
        resolved = { ...movie, streamUrl: entry.url, httpHeaders: entry.headers, fallbacks: [] };
      } else if (source.startsWith('xtream-')) {
        if (!credentials) return false;
        const details = await getVodInfo(credentials, id, AbortSignal.timeout(1500));
        if (!ready() || getXtreamCredentials(source) !== credentials) return false;
        resolved = {
          ...movie,
          streamUrl: details.movie_data.direct_stream_url,
          httpHeaders: details.movie_data.http_headers,
          containerExtension: details.movie_data.container_extension,
          fallbacks: [],
        };
      } else return false;
      const stream = playableFromMediaItem(resolved, null);
      if (!stream || !ready()) return false;
      if (!(await tauriApi.pandaMoviePrepareTv(requestId, previousSessionId)) || !ready()) return false;
      // Native reply revalidates target bounds and the live, single-use request.
      if (!(await tauriApi.pandaMovieReply(requestId, { status: 'accepted' }))) return false;
      const player = usePlayerStore.getState();
      if (!ready()) {
        notify.error(
          'Play on TV failed',
          'A seleção mudou antes de iniciar. Faça outra busca.',
          undefined,
          undefined,
          'playback',
        );
        return true; // Already accepted, never send a second response or retry.
      }
      player.setIsFullscreen(true);
      player.playStream({ ...stream, pandaTvRequestId: requestId });
      return true;
    } catch {
      notify.error(
        'Play on TV failed',
        'Solicitação não concluída. Faça outra busca.',
        undefined,
        undefined,
        'playback',
      );
      return false;
    }
  },
};
