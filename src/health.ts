/**
 * `@absolutejs/meeting/health` — the meeting bot's own health checks, for
 * `@absolutejs/health`. Each check is described, so a status page can import
 * it: what it is called, what a failure means for the people using the app,
 * and whether the public sees it.
 *
 *   const checker = createHealthChecker({ checks: createMeetingHealthChecks() });
 *
 * Nothing to wire: meetings record what happens as they run. An app with no
 * meetings passes, and a link that doesn't work or a server that won't let the
 * bot in never counts against the app.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  meetingCounts,
  meetingHealthEvents,
  meetingWaitingSince,
  type MeetingFailureKind,
  type MeetingHealthEvent,
  type MeetingHealthSeries,
} from "./healthLog";

export { clearMeetingHealthLog, type MeetingHealthEvent } from "./healthLog";

export type MeetingHealthCheckName =
  | "meeting_join"
  | "meeting_calls"
  | "meeting_transcription"
  | "meeting_hearing"
  | "meeting_output"
  | "meeting_leaving"
  | "meeting_handlers";

export type MeetingHealthOptions = {
  /** Suggested status page heading for the public checks. */
  group?: string;
  /** How long a single failure warns. Default 5 min. Failures in a row count
   *  for an hour: meetings can be far apart. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3.
   *  Refused keys and used-up allowances fail at once. */
  failAfter?: number;
  /** Joining or leaving unanswered for this long warns. Default 2 min. */
  stuckAfterMs?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly MeetingHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<
    Record<MeetingHealthCheckName, Partial<HealthDescription>>
  >;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/meeting";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DEFAULT_WINDOW_MS = 5 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_STUCK_MS = 2 * MINUTE;
const DEFAULT_FAIL_AFTER = 3;
/* Half of the attempts failing is the app, even when others get through. */
const BROKEN_SHARE = 0.5;
/* Below this, a busy app is having ordinary failures. */
const WARN_SHARE = 0.01;
const ATTEMPTS_TO_JUDGE = 5;

const REASONS: Partial<Record<MeetingFailureKind, string>> = {
  allowance: ": the provider's allowance is used up",
  busy: ": the provider is turning requests away",
  credentials: ": the provider refused the app's key",
  down: ": the provider can't be reached",
  timeout: ": it doesn't answer in time",
};
const isLasting = (event: MeetingHealthEvent | undefined) =>
  event?.kind === "allowance" || event?.kind === "credentials";

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly MeetingHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, word: string) =>
  `${count} ${word}${count === 1 ? "" : "s"}`;

const reason = (events: readonly MeetingHealthEvent[]) => {
  const [first] = events;

  return first &&
    first.kind !== "success" &&
    events.every((event) => event.kind === first.kind)
    ? (REASONS[first.kind] ?? "")
    : "";
};

export const createMeetingHealthChecks = (
  options: MeetingHealthOptions = {},
) => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const stuckAfterMs = options.stuckAfterMs ?? DEFAULT_STUCK_MS;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);

  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: MeetingHealthCheckName,
    description: HealthDescription,
    check: () => CheckResult,
  ) => {
    if (excluded.has(name)) return;
    checks.push({
      check: async () => graced(check()),
      describe: {
        ...(options.group &&
          description.audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  const eventsWithin = (series: MeetingHealthSeries, ms: number) =>
    meetingHealthEvents(series).filter((event) => event.at >= now() - ms);

  /* Each step is judged by itself, so one that always fails can't hide behind
   * the others. */
  const judge = (
    series: MeetingHealthSeries,
    words: { failed: string; working: string },
  ) => {
    const hour = eventsWithin(series, HOUR);
    const recent = eventsWithin(series, windowMs);
    const failures = recent.filter((event) => !event.ok);
    const split = (events: readonly MeetingHealthEvent[]) =>
      [...new Set(events.map((event) => event.key))].map((key) =>
        events.filter((event) => event.key === key),
      );
    const rows = split(hour)
      .map(failuresInRow)
      .sort((left, right) => right.length - left.length);
    const stuck = meetingWaitingSince(series).filter(
      (startedAt) => now() - startedAt >= stuckAfterMs,
    ).length;
    // Shares and totals come from every outcome, not the spaced-out events.
    const totals = [...new Set(recent.map((event) => event.key))].map((key) =>
      meetingCounts(series, key, now() - windowMs),
    );
    const failed = totals.reduce((sum, counts) => sum + counts.failed, 0);
    const share = Math.max(
      0,
      ...totals
        .filter((counts) => counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE)
        .map((counts) => counts.failed / (counts.failed + counts.ok)),
    );
    const few = totals.some(
      (counts) =>
        counts.failed > 0 && counts.failed + counts.ok < ATTEMPTS_TO_JUDGE,
    );
    const observed = {
      failures: failed,
      failuresInRow: rows[0]?.length ?? 0,
      stuck,
      successes: totals.reduce((sum, counts) => sum + counts.ok, 0),
      windowMs,
    };
    const lasting = rows.find((row) => isLasting(row.at(-1)));
    if (lasting)
      return verdict(
        "fail",
        `${words.failed}${reason(lasting.slice(-1))}`,
        observed,
      );
    const down = rows.find((row) => row.length >= failAfter);
    if (down)
      return verdict(
        "fail",
        `${words.failed} ${plural(down.length, "time")} in a row${reason(down)}`,
        observed,
      );
    if (failures.length > 0 && (few || share >= WARN_SHARE)) {
      return verdict(
        share >= BROKEN_SHARE ? "fail" : "warn",
        `${words.failed} ${plural(failed, "time")} in the last ${windowMs / MINUTE} min${reason(failures)}`,
        observed,
      );
    }
    if (stuck > 0)
      return verdict(
        "warn",
        `${words.failed}: no answer for over ${Math.round(stuckAfterMs / 1_000)} seconds`,
        observed,
      );

    return verdict("pass", words.working, observed);
  };

  add(
    "meeting_join",
    {
      audience: "public",
      impact: "partial_outage",
      summary: "The assistant can't join meetings.",
      title: "Joining meetings",
    },
    () =>
      judge("join", {
        failed: "Joining a meeting failed",
        working: "Meetings can be joined",
      }),
  );

  add(
    "meeting_calls",
    {
      audience: "public",
      impact: "partial_outage",
      summary: "The assistant drops out of meetings before they end.",
      title: "Staying in meetings",
    },
    () =>
      judge("calls", {
        failed: "The assistant dropped out of a meeting",
        working: "Meetings run to their end",
      }),
  );

  add(
    "meeting_transcription",
    {
      audience: "public",
      impact: "partial_outage",
      summary: "What people say in meetings isn't written down.",
      title: "Meeting transcripts",
    },
    () =>
      judge("transcription", {
        failed: "The speech connection failed",
        working: "Meetings are being transcribed",
      }),
  );

  add(
    "meeting_hearing",
    {
      audience: "team",
      impact: "partial_outage",
      summary:
        "Meetings end with no sound received, or with minutes of sound and no words. Nothing reports an error when this happens.",
      title: "Hearing meetings",
    },
    () => {
      const row = failuresInRow(eventsWithin("hearing", HOUR));
      const observed = {
        noAudio: row.filter((event) => event.kind === "no-audio").length,
        noWords: row.filter((event) => event.kind === "deaf").length,
      };
      // One meeting of music, or one nobody let the bot into, proves nothing.
      if (row.length < failAfter)
        return verdict("pass", "Meetings are being heard", observed);

      return verdict(
        row.length >= failAfter * 2 ? "fail" : "warn",
        observed.noAudio >= observed.noWords
          ? `${plural(row.length, "time")} in a row the assistant joined and received no sound: check the address the meeting provider sends audio to`
          : `${plural(row.length, "time")} in a row there were minutes of sound and no words`,
        observed,
      );
    },
  );

  add(
    "meeting_output",
    {
      audience: "public",
      impact: "degraded",
      summary: "The assistant can't speak or write in the meeting's chat.",
      title: "Speaking in meetings",
    },
    () =>
      judge("output", {
        failed: "Speaking or writing in a meeting failed",
        working: "The assistant can speak and write in meetings",
      }),
  );

  add(
    "meeting_leaving",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "The assistant stays in meetings it was told to leave, still listening and still charged for.",
      title: "Leaving meetings",
    },
    () =>
      judge("leaving", {
        failed: "Leaving a meeting failed",
        working: "The assistant leaves when told to",
      }),
  );

  add(
    "meeting_handlers",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "The app's own code breaks on meeting events, so notes or actions may be missing.",
      title: "Handling meeting events",
    },
    () =>
      judge("handlers", {
        failed: "The app's code for a meeting event broke",
        working: "Meeting events are being handled",
      }),
  );

  return checks;
};
