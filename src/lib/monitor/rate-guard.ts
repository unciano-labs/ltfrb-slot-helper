export const CRON_MIN_INTERVAL_MS = 45_000; // 45s floor so 1-minute crons or duplicate schedulers never overlap
export const STALE_RUNNING_TIMEOUT_MS = 90_000; // Recover crashed/timed-out running rows after 90s
export const SNAPSHOT_HEARTBEAT_INTERVAL_MS = 15 * 60_000; // Persist unchanged snapshots at most every 15 minutes
export const CRON_JITTER_MIN_MS = 2_000;
export const CRON_JITTER_MAX_MS = 8_000;

export const BACKOFF_STEPS_MINUTES = [5, 15, 30, 60] as const;

const BACKOFF_MARKER_REGEX = /\[BACKOFF_UNTIL=([^\]]+)\]/;
const RATE_LIMIT_STATUS_REGEX = /\bHTTP\s+(403|429|503)\b/;

export interface CronRunGuardRow {
  id: string;
  status: string;
  started_at: string;
  finished_at: string | null;
  error_message: string | null;
}

export type CronGuardSkipReason =
  | "rate_limit_backoff"
  | "concurrent_run"
  | "min_interval_cooldown";

export type CronGuardDecision =
  | {
      allowed: true;
      consecutiveRateLimitErrors: number;
      staleRunIdsToCleanup: string[];
    }
  | {
      allowed: false;
      reason: CronGuardSkipReason;
      message: string;
      cooldownUntil: string | null;
      consecutiveRateLimitErrors: number;
      staleRunIdsToCleanup: string[];
    };

/**
 * Detects whether a failed cron run message came from an LTFRB HTTP 403/429/503 throttle/block.
 */
export function isRateLimitErrorMessage(errorMessage: string | null | undefined): boolean {
  if (!errorMessage) return false;
  return (
    BACKOFF_MARKER_REGEX.test(errorMessage) || RATE_LIMIT_STATUS_REGEX.test(errorMessage)
  );
}

/**
 * Extracts the persisted ISO backoff timestamp from an error_message if present.
 */
export function extractRateLimitCooldownIso(
  errorMessage: string | null | undefined
): string | null {
  if (!errorMessage) return null;
  const match = errorMessage.match(BACKOFF_MARKER_REGEX);
  if (!match?.[1]) return null;
  const parsed = Date.parse(match[1]);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

/**
 * Calculates exponential backoff timestamp for consecutive HTTP 403/429/503 errors,
 * honoring any server-provided Retry-After duration when longer than our baseline step.
 */
export function computeRateLimitBackoffUntil(params: {
  consecutiveErrors: number;
  retryAfterSeconds?: number | null;
  nowMs?: number;
}): string {
  const nowMs = params.nowMs ?? Date.now();
  const stepIndex = Math.max(
    0,
    Math.min(params.consecutiveErrors - 1, BACKOFF_STEPS_MINUTES.length - 1)
  );
  const stepDelayMs = BACKOFF_STEPS_MINUTES[stepIndex] * 60_000;
  const retryAfterMs =
    params.retryAfterSeconds && params.retryAfterSeconds > 0
      ? Math.min(params.retryAfterSeconds * 1000, 120 * 60_000)
      : 0;
  const delayMs = Math.max(stepDelayMs, retryAfterMs);
  return new Date(nowMs + delayMs).toISOString();
}

/**
 * Formats a clean operator-facing error message carrying the backoff marker in ltfrb_cron_runs.
 */
export function formatRateLimitErrorMessage(params: {
  httpStatus: number;
  cooldownUntilIso: string;
  consecutiveErrors: number;
}): string {
  const waitMinutes = Math.max(
    1,
    Math.ceil((Date.parse(params.cooldownUntilIso) - Date.now()) / 60_000)
  );
  return `LTFRB rate limit / protection triggered (HTTP ${params.httpStatus}). Pausing checks for ~${waitMinutes}m to protect connection (streak #${params.consecutiveErrors}). [BACKOFF_UNTIL=${params.cooldownUntilIso}]`;
}

/**
 * Evaluates recent cron runs (newest-first) to enforce:
 * 1) Exponential circuit-breaker cooldown after HTTP 403/429/503
 * 2) Single-flight lock while another check is actively running
 * 3) Minimum 45s spacing between cron ticks to avoid duplicate scheduler pile-ups
 */
export function evaluateCronGuard(params: {
  recentRuns: CronRunGuardRow[];
  triggerSource: "cron" | "manual";
  nowMs?: number;
}): CronGuardDecision {
  const nowMs = params.nowMs ?? Date.now();
  const { recentRuns, triggerSource } = params;

  const staleRunIdsToCleanup: string[] = [];
  let activeRunningRun: CronRunGuardRow | null = null;

  for (const run of recentRuns) {
    if (run.status === "running") {
      const startedMs = Date.parse(run.started_at);
      if (!Number.isNaN(startedMs) && nowMs - startedMs < STALE_RUNNING_TIMEOUT_MS) {
        if (!activeRunningRun) activeRunningRun = run;
      } else {
        staleRunIdsToCleanup.push(run.id);
      }
    }
  }

  // Count consecutive rate-limit failures from the newest non-running run backward
  let consecutiveRateLimitErrors = 0;
  let newestRateLimitRun: CronRunGuardRow | null = null;

  for (const run of recentRuns) {
    if (run.status === "running") continue;
    if (run.status === "error" && isRateLimitErrorMessage(run.error_message)) {
      if (!newestRateLimitRun) newestRateLimitRun = run;
      consecutiveRateLimitErrors++;
      continue;
    }
    break;
  }

  if (newestRateLimitRun) {
    let cooldownUntilIso = extractRateLimitCooldownIso(newestRateLimitRun.error_message);
    if (!cooldownUntilIso) {
      const refMs = Date.parse(newestRateLimitRun.finished_at ?? newestRateLimitRun.started_at);
      if (!Number.isNaN(refMs)) {
        cooldownUntilIso = computeRateLimitBackoffUntil({
          consecutiveErrors: consecutiveRateLimitErrors,
          nowMs: refMs,
        });
      }
    }

    if (cooldownUntilIso) {
      const cooldownUntilMs = Date.parse(cooldownUntilIso);
      if (!Number.isNaN(cooldownUntilMs) && cooldownUntilMs > nowMs) {
        const waitSeconds = Math.ceil((cooldownUntilMs - nowMs) / 1000);
        const waitLabel =
          waitSeconds >= 60
            ? `${Math.ceil(waitSeconds / 60)} minute(s)`
            : `${waitSeconds} second(s)`;
        return {
          allowed: false,
          reason: "rate_limit_backoff",
          message: `LTFRB rate-limit cooldown is active. Automatic checks resume in ~${waitLabel}.`,
          cooldownUntil: cooldownUntilIso,
          consecutiveRateLimitErrors,
          staleRunIdsToCleanup,
        };
      }
    }
  }

  if (activeRunningRun) {
    return {
      allowed: false,
      reason: "concurrent_run",
      message: "Another slot check is already running. Skipping duplicate check safely.",
      cooldownUntil: null,
      consecutiveRateLimitErrors,
      staleRunIdsToCleanup,
    };
  }

  if (triggerSource === "cron") {
    const newestSuccess = recentRuns.find((run) => run.status === "success");
    if (newestSuccess) {
      const refMs = Date.parse(newestSuccess.finished_at ?? newestSuccess.started_at);
      if (!Number.isNaN(refMs) && nowMs - refMs < CRON_MIN_INTERVAL_MS) {
        const nextAllowedAt = new Date(refMs + CRON_MIN_INTERVAL_MS).toISOString();
        const waitSeconds = Math.ceil((refMs + CRON_MIN_INTERVAL_MS - nowMs) / 1000);
        return {
          allowed: false,
          reason: "min_interval_cooldown",
          message: `Slots were checked ${Math.floor((nowMs - refMs) / 1000)}s ago. Waiting ${waitSeconds}s before next cron poll.`,
          cooldownUntil: nextAllowedAt,
          consecutiveRateLimitErrors,
          staleRunIdsToCleanup,
        };
      }
    }
  }

  return {
    allowed: true,
    consecutiveRateLimitErrors,
    staleRunIdsToCleanup,
  };
}

/**
 * Avoids inserting 200+ identical snapshot rows every minute when nothing changed,
 * while still persisting whenever counts change, schema entries change, or 15m elapsed.
 */
export function shouldPersistSlotSnapshotBatch(params: {
  prevCount: number;
  currentCount: number;
  movementsCount: number;
  lastSnapshotAtIso: string | null;
  nowMs?: number;
}): boolean {
  const nowMs = params.nowMs ?? Date.now();
  if (params.currentCount === 0) return false;
  if (params.prevCount === 0 || params.prevCount !== params.currentCount) return true;
  if (params.movementsCount > 0) return true;
  if (!params.lastSnapshotAtIso) return true;

  const lastMs = Date.parse(params.lastSnapshotAtIso);
  if (Number.isNaN(lastMs)) return true;
  return nowMs - lastMs >= SNAPSHOT_HEARTBEAT_INTERVAL_MS;
}

/**
 * Generates a randomized initial cron delay (2-8s) to prevent :00 top-of-minute spikes.
 */
export function waitCronJitter(
  minMs = CRON_JITTER_MIN_MS,
  maxMs = CRON_JITTER_MAX_MS
): Promise<void> {
  const ms = Math.floor(minMs + Math.random() * Math.max(0, maxMs - minMs));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}
