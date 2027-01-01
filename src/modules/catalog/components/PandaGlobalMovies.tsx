import { useCallback, useMemo } from 'react';
import { useLocation } from 'react-router-dom';
import { useEnabledSources } from '@/modules/sources/public/hooks/useEnabledSources';
import { usePlayerStore } from '@/modules/playback/public/store/usePlayerStore';
import { useCatalogByType } from '../data/useCatalog';
import { useCategories, useHiddenCategoryIds } from '../data/useCategories';
import { useMediaDetailState } from '../hooks/useMediaDetailsState';
import { MediaDetailsDialogs } from '../details/MediaDetailsDialogs';
import { PandaMovieDialog } from './PandaMovieDialog';

const safePages = new Set(['/', '/movies', '/series', '/live', '/epg', '/search', '/continue', '/favorites', '/collections', '/downloads', '/upcoming']);

/** Mounted only after an authenticated readiness request. No navigation or filter mutation. */
export function PandaGlobalMovies({ blocked }: { blocked: boolean }) {
  const location = useLocation();
  const sources = useEnabledSources();
  const catalog = useCatalogByType('vod');
  const categories = useCategories('vod');
  const hidden = useHiddenCategoryIds('vod');
  const { selectedMovie, setSelectedMovie, handleCloseMovie } = useMediaDetailState();
  const availableIds = useMemo(() => new Set([...sources.availableXtreamSources, ...sources.availableM3uSources].map(s => s.id)), [sources]);
  const categoryMap = useMemo(() => new Map((categories.data ?? []).map(c => [String(c.category_id), c.category_name])), [categories.data]);
  const safe = !blocked && safePages.has(location.pathname) && !location.search && !location.hash;
  const allowRequest = useCallback((op: string) => {
    if (!safe) return false;
    if (op === 'search' || op === 'searchplay' || op === 'searchpage' || op === 'searchplaypage' || op === 'page') return true;
    // A detail dialog may remain mounted behind the active player. An explicit
    // TV play choice can replace that exact session; do not navigate the dialog.
    if (usePlayerStore.getState().activeStream) return op === 'play';
    if (selectedMovie || document.querySelector('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')) return false;
    return true;
  }, [safe, selectedMovie]);
  const ready = safe && sources.isAvailable && !sources.isLoading && catalog.isSuccess && categories.isSuccess
    && (!catalog.isFetching || !!catalog.data?.length) && (!categories.isFetching || !!categories.data?.length);
  return <>
    {ready && <PandaMovieDialog key={sources.queryScope} items={catalog.data ?? []} sources={availableIds}
      categories={categoryMap} hidden={hidden} onDetails={setSelectedMovie} allowRequest={allowRequest} />}
    <MediaDetailsDialogs selectedMovie={selectedMovie} onCloseMovie={handleCloseMovie} />
  </>;
}
