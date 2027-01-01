// Ready means the committed, privacy-filtered Movies listener is installed.
const listeners = new Set<symbol>();
export const pandaMoviesReady = () => listeners.size > 0;
export function markPandaMoviesReady() {
  const id = Symbol();
  listeners.add(id);
  return () => {
    listeners.delete(id);
  };
}
