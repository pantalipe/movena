import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { desktopApi } from '@/platform/desktop';
import { tauriApi } from '@/platform/tauri';
import { useSourceStore } from '@/modules/sources/public/store/useSourceStore';
import { useAuthStore } from '@/modules/sources/public/store/useAuthStore';
import { pandaMoviesReady, pandaSeriesReady } from '@/shared/lib/pandaMovieReadiness';

const safePages = new Set([
  '/',
  '/movies',
  '/series',
  '/live',
  '/epg',
  '/search',
  '/continue',
  '/favorites',
  '/collections',
  '/downloads',
  '/upcoming',
]);

/** Requests the shared catalogue lazily, without changing routes or playback. */
export function usePandaMoviesNavigation(blocked: boolean) {
  const location = useLocation();
  const [requested, setRequested] = useState({ movies: false, series: false });
  const state = useRef({ location, blocked });
  useLayoutEffect(() => {
    state.current = { location, blocked };
  }, [location, blocked]);
  useEffect(() => {
    if (!desktopApi.isDesktop()) return;
    let disposed = false;
    let closing = false;
    const close = () => {
      closing = true;
    };
    window.addEventListener('pagehide', close);
    window.addEventListener('beforeunload', close);
    // Do not subscribe using onCloseRequested: Tauri then requires a destroy
    // permission which the minimal desktop capability intentionally omits.
    const listener = desktopApi
      .onPandaMoviesNavigation((message) => {
        if (
          disposed ||
          !/^[a-f0-9]{32}$/.test(message?.requestId) ||
          Object.keys(message).length !== 2 ||
          !message.request ||
          (message.request.op !== 'movies' && message.request.op !== 'series') ||
          Object.keys(message.request).length !== 1
        )
          return;
        const { location: page, blocked: unsafe } = state.current;
        const source = useSourceStore.getState();
        const auth = useAuthStore.getState();
        const unavailable =
          closing ||
          unsafe ||
          !safePages.has(page.pathname) ||
          !!page.search ||
          !!page.hash;
        const initializing = source.isInitializing || auth.isInitializing;
        const failed = source.initializationError || auth.initializationError;
        let status: 'ready' | 'pending' | 'unavailable' = 'unavailable';
        if (!unavailable && !failed) {
          status = 'pending';
          if (!initializing) {
            const kind = message.request.op;
            setRequested(prev => prev[kind] ? prev : { ...prev, [kind]: true });
            if (kind === 'movies' ? pandaMoviesReady() : pandaSeriesReady()) status = 'ready';
          }
        }
        void tauriApi.pandaMovieReply(message.requestId, { status }).catch(() => undefined);
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      window.removeEventListener('pagehide', close);
      window.removeEventListener('beforeunload', close);
      void listener.then((unlisten) => unlisten?.());
    };
  }, []);
  return requested;
}
