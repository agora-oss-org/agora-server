/** A clock that reads `now` at this moment and runs on from there. */
export function clockFrom(now: Date): () => Date {
  const began = performance.now();
  return () => new Date(now.getTime() + performance.now() - began);
}
