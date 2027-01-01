import { useEffect, useMemo, useRef } from 'react';
import { useLocation } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { desktopApi } from '@/platform/desktop';
import { tauriApi } from '@/platform/tauri';
import { useEnabledSources } from '@/modules/sources/public/hooks/useEnabledSources';
import { useSourceStore } from '@/modules/sources/public/store/useSourceStore';
import { getXtreamCredentials } from '@/modules/sources/public/store/useAuthStore';
import { getSeriesInfo, type XtreamSeriesInfoResponse } from '@/modules/sources/public/data/xtreamClient';
import { getXtreamQueryScope, queryKeys } from '@/modules/sources/public/model/queryKeys';
import { getM3uSeriesGroups } from '@/modules/sources/public/data/m3uClient';
import { xtreamItemId } from '@/modules/sources/public/lib/sourceIdentity';
import { useLibraryStore } from '@/modules/library/public/store/useLibraryStore';
import { usePlayerStore } from '@/modules/playback/public/store/usePlayerStore';
import { resolveEpisodePlayback } from '@/modules/playback/public/lib/playback';
import { useDownloadStore } from '@/modules/downloads/public/store/useDownloadStore';
import { playableFromDownloadedItem } from '@/modules/playback/public/lib/playback';
import { markPandaSeriesReady } from '@/shared/lib/pandaMovieReadiness';
import { useCatalogByType } from '../data/useCatalog';
import { useCategories, useHiddenCategoryIds } from '../data/useCategories';
import { formatEpisodePlaybackTitle, parseEpisodeTitle, parseMediaDisplayTitle } from '../lib/titleParser';
import { createPandaSeries, type SeriesEpisode, type SeriesDetails } from '../lib/pandaSeries';
import type { MediaItem } from '../model/media';

type PlayableStream = Parameters<ReturnType<typeof usePlayerStore.getState>['playStream']>[0];
const safePages = new Set(['/', '/movies', '/series', '/live', '/epg', '/search', '/continue', '/favorites', '/collections', '/downloads', '/upcoming']);

export function PandaGlobalSeries({blocked}: {blocked: boolean}) {
  const location = useLocation();
  const sources = useEnabledSources();
  const catalog = useCatalogByType('series');
  const categories = useCategories('series');
  const hidden = useHiddenCategoryIds('series');
  const client = useQueryClient();
  const availableIds = useMemo(() => new Set([...sources.availableXtreamSources, ...sources.availableM3uSources].map(s=>s.id)),[sources]);
  const categoryMap = useMemo(() => new Map((categories.data ?? []).map(c=>[String(c.category_id),c.category_name])),[categories.data]);
  const safe = !blocked && safePages.has(location.pathname) && !location.search && !location.hash;
  const safeRef = useRef(safe);
  safeRef.current = safe;
  const ready = safe && sources.isAvailable && !sources.isLoading && catalog.isSuccess && categories.isSuccess
    && (!catalog.isFetching || !!catalog.data?.length) && (!categories.isFetching || !!categories.data?.length);
  useEffect(() => {
    if (!desktopApi.isDesktop() || !ready || !catalog.data) return;
    let disposed=false;
    let release:(()=>void)|undefined;
    const allowed = (op: string) => {
      if (disposed || !safeRef.current) return false;
      if (op !== 'seriesplay') return true;
      const player=usePlayerStore.getState();
      if (player.isRecording || (player.activeStream && !player.sessionId)) return false;
      return !!player.activeStream || !document.querySelector('[role="dialog"], [role="alertdialog"], [aria-modal="true"]');
    };
    async function load(series: MediaItem, current:()=>boolean):Promise<SeriesDetails|null>{
      const source = series.sourceId, providerId = series.sourceItemId;
      if (!source || !providerId) return null;
      const runtime = useSourceStore.getState().runtimes[source];
      const credentials = source.startsWith('xtream-') ? getXtreamCredentials(source) : null;
      const valid = () => !disposed && useSourceStore.getState().enabledSourceIds.includes(source) &&
        (source.startsWith('m3u-') ? useSourceStore.getState().runtimes[source] === runtime :
          !!credentials && getXtreamCredentials(source) === credentials);
      if (!valid() || !current()) return null;
      const episodeStreams = new Map<string,PlayableStream>();
      const episodes:SeriesEpisode[]=[];
      const title=parseMediaDisplayTitle(series.title).cleanTitle;
      function add(e:SeriesEpisode, stream:PlayableStream) {
        if (!episodeStreams.has(e.id)) { episodes.push(e); episodeStreams.set(e.id,stream); }
      }
      if (source.startsWith('m3u-')) {
        if (!runtime?.playlist) return null;
        const entries=getM3uSeriesGroups(runtime.playlist).get(providerId) ?? [];
        for(const entry of entries) {
          if (!entry.episode || !entry.url || entry.sourceId!==source || hidden.has(entry.categoryId)) continue;
          const season=entry.episode.seasonNumber, episode=entry.episode.episodeNumber;
          const parsed=parseEpisodeTitle(entry.title,{seriesTitle:title,seasonNum:season,episodeNum:episode});
          add({id:entry.id,season,episode,title:parsed.cleanTitle},{
            id:entry.id,sourceId:source,sourceItemId:entry.id,type:'series',streamUrl:entry.url,httpHeaders:entry.headers,
            title:formatEpisodePlaybackTitle(title,String(season),episode,parsed.cleanTitle),
            posterUrl:entry.logo || series.posterUrl,seriesPosterUrl:series.posterUrl,
            seriesId:series.id,seriesSourceItemId:providerId,seriesTitle:title,seasonNum:String(season),episodeNum:episode,
            episodeTitle:parsed.cleanTitle,knownDuration:entry.duration>0?entry.duration:undefined
          });
        }
      } else if (credentials && source.startsWith('xtream-')) {
        const key=queryKeys.seriesInfo(providerId,getXtreamQueryScope(source,credentials));
        let data=client.getQueryData<XtreamSeriesInfoResponse>(key);
        if (!data) {
          const raw = await getSeriesInfo(credentials,providerId,AbortSignal.timeout(1800));
          if (!valid()||!current()) return null;
          data={...raw,episodes:Object.fromEntries(Object.entries(raw.episodes ?? {}).map(([season,es])=>[season,es.map(e=>({...e,source_id:source}))]))};
          client.setQueryData(key,data);
        }
        if (!valid()||!current()) return null;
        for(const [seasonKey,es] of Object.entries(data.episodes ?? {})) {
          for(const e of es) {
            const playback=resolveEpisodePlayback({...e,source_id:source},credentials);
            if (!playback) continue;
            const season=Number(seasonKey),episode=Number(e.episode_num),id=String(e.id);
            const parsed=parseEpisodeTitle(e.title,{seriesTitle:title,seasonNum:seasonKey,episodeNum:e.episode_num});
            add({id,season,episode,title:parsed.cleanTitle},{
              ...playback,id:xtreamItemId(source,'episode',e.id),sourceId:source,sourceItemId:id,type:'series',
              title:formatEpisodePlaybackTitle(title,seasonKey,e.episode_num,e.title),
              posterUrl:e.info?.movie_image || series.posterUrl,seriesPosterUrl:data.info?.cover || series.posterUrl,
              seriesId:series.id,seriesSourceItemId:providerId,seriesTitle:title,seasonNum:seasonKey,episodeNum:e.episode_num,
              episodeTitle:parsed.cleanTitle,knownDuration:e.info?.duration_secs
            });
          }
        }
      } else return null;
      if (!valid()||!current()) return null;
      const history=()=>useLibraryStore.getState().history.find(h=>h.type==='series' && h.sourceId===source &&
        (h.id===series.id || h.seriesSourceItemId===providerId || h.sourceItemId===providerId));
      return {episodes,valid,history:()=>{
        const h=history();
        if (h) return {id:h.episodeId,season:Number(h.seasonNum),episode:Number(h.episodeNum),seconds:h.currentTime??0};
        // M3U may remove Continue Watching when a finished episode has no
        // preloaded next-episode metadata. Existing per-episode watched marks
        // are still authoritative; move forward only within this exact series.
        const watched = useLibraryStore.getState().watched;
        const ordered = [...episodes].sort((a,b)=>a.season-b.season || a.episode-b.episode);
        const byStreamId = new Map(ordered.map((e,i)=>[String(episodeStreams.get(e.id)?.id),i]));
        for (let i=watched.length-1;i>=0;i--) {
          const index = byStreamId.get(watched[i]!);
          if (index === undefined) continue;
          const next=ordered.slice(index+1).find(e=>!watched.includes(String(episodeStreams.get(e.id)?.id)));
          return next ? {id:next.id,season:next.season,episode:next.episode,seconds:0} : undefined;
        }
        return undefined;
      },async play(episode,seconds,requestId,live){
        const previous=usePlayerStore.getState();
        const stream=episodeStreams.get(episode.id);
        if(!stream || String(previous.activeStream?.id)===String(stream.id)) return false;
        const previousStream=previous.activeStream, previousSession=previous.sessionId;
        const recheck=()=>{
          const p=usePlayerStore.getState();
          return valid() && live() && allowed('seriesplay') && p.activeStream===previousStream && p.sessionId===previousSession;
        };
        if(!recheck()) return false;
        const downloaded=useDownloadStore.getState().downloadedByLibraryId[String(stream.id)];
        const chosen=downloaded ? playableFromDownloadedItem(downloaded,seconds) : {...stream,startPosition:seconds};
        if(!(await tauriApi.pandaMoviePrepareTv(requestId,previousStream?previousSession:null)) || !recheck()) return false;
        if(!(await tauriApi.pandaMovieReply(requestId,{status:'accepted'}))) return false;
        if(!recheck()) return true;
        const player=usePlayerStore.getState();
        player.setIsFullscreen(true);
        player.playStream({...chosen,pandaTvRequestId:requestId});
        return true;
      }};
    }
    const session=createPandaSeries({items:catalog.data,sources:availableIds,categories:categoryMap,hidden},tauriApi.pandaMovieReply,load,allowed);
    const listener=desktopApi.onPandaMovies(message=>{
      if(!['searchseries','seriesmenu','seriesplay'].includes(message.request?.op)) return;
      void session.receive(message).catch(()=>undefined);
    }).then(unlisten=>{if(!disposed)release=markPandaSeriesReady();return unlisten;}).catch(()=>undefined);
    return ()=>{disposed=true;release?.();session.dispose();void listener.then(unlisten=>unlisten?.());};
  },[ready,catalog.data,availableIds,categoryMap,hidden,client]);
  return null;
}
