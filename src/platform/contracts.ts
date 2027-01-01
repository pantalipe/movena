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
  request: { op: 'search' | 'searchplay'; query: string } | { op: 'select' | 'play'; id: string };
}

export type PandaMovieReply =
  | { status: 'results'; items: { id: string; title: string; play?: true }[] }
  | { status: 'pending' }
  | { status: 'accepted' }
  | { status: 'unavailable' };
