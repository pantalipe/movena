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
  request: { op: 'search'; query: string } | { op: 'select'; id: string };
}

export type PandaMovieReply =
  | { status: 'results'; items: { id: string; title: string }[] }
  | { status: 'pending' }
  | { status: 'unavailable' };
