import { useEffect, useLayoutEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { desktopApi } from '@/platform/desktop';
import { tauriApi } from '@/platform/tauri';
import { usePlayerStore } from '@/modules/playback/public/store/usePlayerStore';
import { useSourceStore } from '@/modules/sources/public/store/useSourceStore';
import { useAuthStore } from '@/modules/sources/public/store/useAuthStore';
import { pandaMoviesReady } from '@/shared/lib/pandaMovieReadiness';
import { useSettingsStore } from '@/modules/settings/public/store/useSettingsStore';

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

/** Authenticated Movies navigation selects all visible categories; never interrupts a local workflow. */
export function usePandaMoviesNavigation(blocked: boolean) {
  const location = useLocation();
  const navigate = useNavigate();
  const state = useRef({ location, blocked, navigate });
  useLayoutEffect(() => {
    state.current = { location, blocked, navigate };
  }, [location, blocked, navigate]);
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
          message.request.op !== 'movies' ||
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
          !!page.hash ||
          !!usePlayerStore.getState().activeStream ||
          !!document.querySelector('[role="dialog"], [role="alertdialog"], [aria-modal="true"]');
        const initializing = source.isInitializing || auth.isInitializing;
        const failed = source.initializationError || auth.initializationError;
        let status: 'ready' | 'pending' | 'unavailable' = 'unavailable';
        if (!unavailable && !failed) {
          status = 'pending';
          if (!initializing) {
            const settings = useSettingsStore.getState();
            const resetCategory = settings.selectedCategoryIds.vod !== null;
            if (resetCategory) settings.setSelectedCategory('vod', null);
            if (page.pathname !== '/movies') void state.current.navigate('/movies');
            else if (!resetCategory && pandaMoviesReady()) status = 'ready';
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
}
