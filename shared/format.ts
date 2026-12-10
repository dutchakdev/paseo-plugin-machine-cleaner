const UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

/** Human-readable byte count with one decimal for the larger units. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 ? 0 : value >= 100 ? 0 : 1;
  return `${value.toFixed(digits)} ${UNITS[unit]}`;
}

/** "3 days ago" / "12 min ago" / "just now" for a millisecond timestamp. */
export function formatAge(timestampMs: number, nowMs = Date.now()): string {
  const delta = Math.max(0, nowMs - timestampMs);
  const minutes = Math.floor(delta / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "1 day ago" : `${days} days ago`;
}

/** "2026-12-07" in local time. Stable and readable on every platform. */
export function formatDate(timestampMs: number): string {
  const date = new Date(timestampMs);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Relative for the last week, an absolute date after that. */
export function formatWhen(timestampMs: number, nowMs = Date.now()): string {
  const age = Math.max(0, nowMs - timestampMs);
  return age < 7 * 24 * 60 * 60 * 1000 ? formatAge(timestampMs, nowMs) : formatDate(timestampMs);
}

/** Parses an ISO timestamp/null into milliseconds; null when absent or invalid. */
export function isoToMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}
