// Ready means the committed, privacy-filtered Movies listener is installed.
const listeners = new Set<symbol>();
const seriesListeners = new Set<symbol>();
export const pandaSeriesReady = () => seriesListeners.size > 0;
export function markPandaSeriesReady() {
  const id = Symbol();
  seriesListeners.add(id);
  return () => { seriesListeners.delete(id); };
}
export const pandaMoviesReady = () => listeners.size > 0;
export function markPandaMoviesReady() {
  const id = Symbol();
  listeners.add(id);
  return () => {
    listeners.delete(id);
  };
}
