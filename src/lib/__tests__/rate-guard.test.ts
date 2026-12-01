import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LtfrbRateLimitError, parseRetryAfterSeconds } from "@/lib/ltfrb/client";
import {
  computeRateLimitBackoffUntil,
  CRON_MIN_INTERVAL_MS,
  evaluateCronGuard,
  formatRateLimitErrorMessage,
  shouldPersistSlotSnapshotBatch,
  SNAPSHOT_HEARTBEAT_INTERVAL_MS,
  STALE_RUNNING_TIMEOUT_MS,
} from "@/lib/monitor/rate-guard";

describe("LTFRB rate-limit parsing and cron circuit breaker", () => {
  it("parses Retry-After numeric seconds and HTTP dates with sensible bounds", () => {
    const now = Date.parse("2026-12-02T00:00:00.000Z");
    assert.equal(parseRetryAfterSeconds("120", now), 120);
    assert.equal(parseRetryAfterSeconds("999999", now), 7200);
    assert.equal(parseRetryAfterSeconds("0", now), null);
    assert.equal(
      parseRetryAfterSeconds("Wed, 02 Dec 2026 00:05:00 GMT", now),
      300
    );
    assert.equal(
      parseRetryAfterSeconds("Tue, 01 Dec 2026 23:59:00 GMT", now),
      null
    );

    const err = new LtfrbRateLimitError(429, 180);
    assert.equal(err.httpStatus, 429);
    assert.equal(err.retryAfterSeconds, 180);
  });

  it("scales exponential backoff across 5m -> 15m -> 30m -> 60m and honors Retry-After", () => {
    const now = Date.parse("2026-12-02T00:00:00.000Z");
    assert.equal(
      computeRateLimitBackoffUntil({ consecutiveErrors: 1, nowMs: now }),
      "2026-12-02T00:05:00.000Z"
    );
    assert.equal(
      computeRateLimitBackoffUntil({ consecutiveErrors: 2, nowMs: now }),
      "2026-12-02T00:15:00.000Z"
    );
    assert.equal(
      computeRateLimitBackoffUntil({ consecutiveErrors: 3, nowMs: now }),
      "2026-12-02T00:30:00.000Z"
    );
    assert.equal(
      computeRateLimitBackoffUntil({ consecutiveErrors: 5, nowMs: now }),
      "2026-12-02T01:00:00.000Z"
    );
    // Retry-After of 1200s (20m) overrides 5m step on 1st failure
    assert.equal(
      computeRateLimitBackoffUntil({
        consecutiveErrors: 1,
        retryAfterSeconds: 1200,
        nowMs: now,
      }),
      "2026-12-02T00:20:00.000Z"
    );
  });

  it("blocks active concurrent runs and schedules stale running rows for cleanup", () => {
    const now = Date.parse("2026-12-02T00:05:00.000Z");
    const activeDecision = evaluateCronGuard({
      recentRuns: [
        {
          id: "run-active",
          status: "running",
          started_at: new Date(now - 10_000).toISOString(),
          finished_at: null,
          error_message: null,
        },
        {
          id: "run-stale",
          status: "running",
          started_at: new Date(now - STALE_RUNNING_TIMEOUT_MS - 5_000).toISOString(),
          finished_at: null,
          error_message: null,
        },
      ],
      triggerSource: "cron",
      nowMs: now,
    });

    assert.equal(activeDecision.allowed, false);
    if (!activeDecision.allowed) {
      assert.equal(activeDecision.reason, "concurrent_run");
    }
    assert.deepEqual(activeDecision.staleRunIdsToCleanup, ["run-stale"]);
  });

  it("enforces minimum 45s cron spacing without blocking manual override checks", () => {
    const now = Date.parse("2026-12-02T00:05:00.000Z");
    const recentRuns = [
      {
        id: "run-ok",
        status: "success",
        started_at: new Date(now - 25_000).toISOString(),
        finished_at: new Date(now - (CRON_MIN_INTERVAL_MS - 15_000)).toISOString(),
        error_message: null,
      },
    ];

    const cronDecision = evaluateCronGuard({
      recentRuns,
      triggerSource: "cron",
      nowMs: now,
    });
    assert.equal(cronDecision.allowed, false);
    if (!cronDecision.allowed) {
      assert.equal(cronDecision.reason, "min_interval_cooldown");
    }

    const manualDecision = evaluateCronGuard({
      recentRuns,
      triggerSource: "manual",
      nowMs: now,
    });
    assert.equal(manualDecision.allowed, true);
  });

  it("enforces circuit-breaker backoff on HTTP 429/403/503 and resets after cooldown passes", () => {
    const t0 = Date.parse("2026-12-02T00:00:00.000Z");
    const cooldownUntilIso = "2026-12-02T00:15:00.000Z";
    const errMsg = formatRateLimitErrorMessage({
      httpStatus: 429,
      cooldownUntilIso,
      consecutiveErrors: 2,
    });

    const recentRuns = [
      {
        id: "run-err-2",
        status: "error",
        started_at: "2026-12-02T00:00:00.000Z",
        finished_at: "2026-12-02T00:00:01.000Z",
        error_message: errMsg,
      },
      {
        id: "run-err-1",
        status: "error",
        started_at: "2026-12-01T23:55:00.000Z",
        finished_at: "2026-12-01T23:55:01.000Z",
        error_message: "LTFRB asked us to slow down (HTTP 429). Skipping this check safely.",
      },
      {
        id: "run-prior-ok",
        status: "success",
        started_at: "2026-12-01T23:54:00.000Z",
        finished_at: "2026-12-01T23:54:02.000Z",
        error_message: null,
      },
    ];

    // Inside cooldown: blocked for both cron and manual
    const pausedCron = evaluateCronGuard({
      recentRuns,
      triggerSource: "cron",
      nowMs: t0 + 60_000,
    });
    assert.equal(pausedCron.allowed, false);
    if (!pausedCron.allowed) {
      assert.equal(pausedCron.reason, "rate_limit_backoff");
      assert.equal(pausedCron.consecutiveRateLimitErrors, 2);
      assert.equal(pausedCron.cooldownUntil, cooldownUntilIso);
    }

    // Past cooldown: allowed and carries streak = 2 so a 3rd failure escalates to 30m
    const resumed = evaluateCronGuard({
      recentRuns,
      triggerSource: "cron",
      nowMs: Date.parse(cooldownUntilIso) + 1_000,
    });
    assert.equal(resumed.allowed, true);
    assert.equal(resumed.consecutiveRateLimitErrors, 2);
  });

  it("skips duplicate snapshot inserts unless counts change or 15-minute heartbeat elapsed", () => {
    const now = Date.parse("2026-12-02T00:10:00.000Z");

    assert.equal(
      shouldPersistSlotSnapshotBatch({
        prevCount: 120,
        currentCount: 120,
        movementsCount: 0,
        lastSnapshotAtIso: new Date(now - 60_000).toISOString(),
        nowMs: now,
      }),
      false
    );

    assert.equal(
      shouldPersistSlotSnapshotBatch({
        prevCount: 120,
        currentCount: 120,
        movementsCount: 1,
        lastSnapshotAtIso: new Date(now - 60_000).toISOString(),
        nowMs: now,
      }),
      true
    );

    assert.equal(
      shouldPersistSlotSnapshotBatch({
        prevCount: 120,
        currentCount: 120,
        movementsCount: 0,
        lastSnapshotAtIso: new Date(now - SNAPSHOT_HEARTBEAT_INTERVAL_MS - 1_000).toISOString(),
        nowMs: now,
      }),
      true
    );

    assert.equal(
      shouldPersistSlotSnapshotBatch({
        prevCount: 0,
        currentCount: 120,
        movementsCount: 0,
        lastSnapshotAtIso: null,
        nowMs: now,
      }),
      true
    );
  });
});
