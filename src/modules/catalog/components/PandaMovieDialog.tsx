import { useEffect, useLayoutEffect, useState } from 'react';
import { markPandaMoviesReady } from '@/shared/lib/pandaMovieReadiness';
import { desktopApi } from '@/platform/desktop';
import { tauriApi } from '@/platform/tauri';
import { ConfirmDialog } from '@/shared/ui/ConfirmDialog';
import { createPandaMovies, type MovieCatalogue, type MoviePrompt } from '../lib/pandaMovies';
import type { MediaItem } from '../model/media';
import { pandaTvPlayback } from '../lib/pandaTvPlayback';

interface PandaMovieDialogProps extends MovieCatalogue {
  onDetails: (movie: MediaItem) => void;
  allowRequest?: (op: string) => boolean;
}

export function PandaMovieDialog({
  items,
  sources,
  categories,
  hidden,
  onDetails,
  allowRequest,
}: PandaMovieDialogProps) {
  const [prompt, setPrompt] = useState<MoviePrompt | null>(null);

  // Revoke before the next view can receive selections, including during a native round trip.
  useLayoutEffect(() => {
    if (!desktopApi.isDesktop()) return;
    const session = createPandaMovies(
      { items, sources, categories, hidden },
      tauriApi.pandaMovieReply,
      setPrompt,
      onDetails,
      undefined,
      pandaTvPlayback,
    );
    let disposed = false;
    let release: (() => void) | undefined;
    const listener = desktopApi
      .onPandaMovies((message) => {
        if (message.request?.op === 'searchseries' || message.request?.op === 'seriesmenu' || message.request?.op === 'seriesplay' || message.request?.op === 'series') return;
        if (allowRequest && !allowRequest(message.request?.op)) {
          void tauriApi.pandaMovieReply(message.requestId, { status: 'unavailable' }).catch(() => undefined);
          return;
        }
        void session.receive(message).catch(() => {
          disposed = true;
          release?.();
          session.dispose();
        });
      })
      .then((unlisten) => {
        if (!disposed) release = markPandaMoviesReady();
        return unlisten;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      release?.();
      session.dispose();
      void listener.then((unlisten) => unlisten?.());
    };
  }, [items, sources, categories, hidden, onDetails, allowRequest]);

  useEffect(() => {
    if (!prompt) return;
    const timer = window.setTimeout(() => prompt.finish(false), prompt.remainingMs);
    return () => window.clearTimeout(timer);
  }, [prompt]);

  if (!prompt) return null;
  return (
    <ConfirmDialog
      title="Panda Home Bot"
      description={`“${prompt.title}”`}
      confirmLabel="View Details"
      onCancel={() => prompt.finish(false)}
      onConfirm={() => prompt.finish(true)}
    />
  );
}
