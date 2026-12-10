import type { ArtifactFact } from "../shared/cleanup";
import { formatWhen, isoToMs } from "../shared/format";

export function fact(label: string, value: string, tone: ArtifactFact["tone"] = "default"): ArtifactFact {
  return { label, value, tone };
}

export function isoFrom(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

export function modifiedFact(mtimeMs: number, now: number): ArtifactFact {
  return fact("Modified", formatWhen(mtimeMs, now), "muted");
}

export function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

export function firstTimestamp(...values: Array<string | null | undefined>): number | null {
  for (const value of values) {
    const ms = isoToMs(value);
    if (ms !== null) return ms;
  }
  return null;
}

export function formatAgeShort(deltaMs: number): string {
  const hours = Math.floor(deltaMs / 3_600_000);
  if (hours < 24) return `${hours} h old`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "1 day old" : `${days} days old`;
}
