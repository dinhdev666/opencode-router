/**
 * B-13: process-level token for configuration mutations that replace the provider or
 * model catalog. A model sync probes upstream asynchronously; delete/import can finish
 * before the probe resolves. Capturing this generation before the round-trip and
 * comparing it inside the synchronous write transaction makes the sync abort instead
 * of resurrecting rows for a deleted provider or overwriting a restored snapshot.
 */
let generation = 0;

/** Marks a catalog-replacing mutation. Callers bump before the transaction starts. */
export function bumpConfigGeneration(): number {
  generation += 1;
  return generation;
}

export function currentConfigGeneration(): number {
  return generation;
}
