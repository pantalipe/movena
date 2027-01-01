import { useEffect, useLayoutEffect, useState } from 'react';
import { desktopApi } from '@/platform/desktop';
import { tauriApi } from '@/platform/tauri';
import { ConfirmDialog } from '@/shared/ui/ConfirmDialog';
import { createPandaMovies, type MovieCatalogue, type MoviePrompt } from '../lib/pandaMovies';
import type { MediaItem } from '../model/media';
import { pandaTvPlayback } from '../lib/pandaTvPlayback';

interface PandaMovieDialogProps extends MovieCatalogue {
  onDetails: (movie: MediaItem) => void;
}

export function PandaMovieDialog({
  items,
  sources,
  categories,
  hidden,
  onDetails,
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
    const listener = desktopApi
      .onPandaMovies((message) => {
        void session.receive(message).catch(() => session.dispose());
      })
      .catch(() => undefined);
    return () => {
      session.dispose();
      void listener.then((unlisten) => unlisten?.());
    };
  }, [items, sources, categories, hidden, onDetails]);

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
