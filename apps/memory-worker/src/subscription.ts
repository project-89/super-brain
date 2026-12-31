// The ordered source list is part of persisted episode window policy digests.
export const EPISODE_SOURCE_KINDS = [
  "transcript.run-imported", "terminal.observation", "trajectory.recorded", "memory.recorded", "memory.revised", "trajectory.outcome-recorded",
  "transcript.derivation-chunk-recorded", "transcript.chunk-imported",
] as const;

export const MEMORY_WORKER_EVENT_KINDS = [...EPISODE_SOURCE_KINDS, "trajectory.intervention-recorded"] as const;

export function isEpisodeSourceKind(kind: string): boolean {
  return EPISODE_SOURCE_KINDS.some((sourceKind) => sourceKind === kind);
}
