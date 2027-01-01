/** Raw payload emitted by the native download manager. Domain normalization
 * happens in the downloads module after this platform boundary. */
export interface DownloadStatusEvent {
  id: unknown;
  state: unknown;
  downloadedBytes?: unknown | undefined;
  totalBytes?: unknown | undefined;
  path?: unknown | undefined;
  error?: unknown | undefined;
}

export interface PandaMovieMessage {
  requestId: string;
  request:
    | { op: 'movies' }
    | { op: 'search' | 'searchplay' | 'searchpage' | 'searchplaypage'; query: string }
    | { op: 'page'; id: string; query: string; page: number }
    | { op: 'select' | 'play'; id: string };
}

export type PandaMovieReply =
  | {
      status: 'results';
      items: { id: string; title: string; play?: true }[];
      page?: number;
      hasMore?: boolean;
      previous?: string;
      next?: string;
    }
  | { status: 'ready' }
  | { status: 'pending' }
  | { status: 'accepted' }
  | { status: 'unavailable' };
