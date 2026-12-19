// What the package saw while it ran, for the checks in
// `@absolutejs/meeting/health`: joining, staying in, transcribing, speaking
// and leaving calls, and the app's own event handlers.
//
// The log is per process and lives on `globalThis` under a registered symbol,
// so every bundled entry point shares one log. No names, links, words or error
// text are kept.

export type MeetingHealthSeries =
  | "calls"
  | "handlers"
  | "hearing"
  | "join"
  | "leaving"
  | "output"
  | "transcription";

/** A failure's meaning. The first two last until someone acts. */
export type MeetingFailureKind =
  | "credentials"
  | "allowance"
  | "busy"
  | "timeout"
  | "down"
  | "deaf"
  | "no-audio"
  | "error";

export type MeetingHealthEvent = {
  at: number;
  /** The step, so each is judged by itself. */
  key: string;
  kind: MeetingFailureKind | "success";
  ok: boolean;
};

type Outcomes = { failed: number; ok: number };

type MeetingHealthLog = {
  /** Every outcome by minute: events are spaced and capped, shares are not. */
  counts: Map<string, Map<number, Outcomes>>;
  lastSuccess: Map<string, number>;
  series: Map<MeetingHealthSeries, MeetingHealthEvent[]>;
  waiting: Map<symbol, { series: MeetingHealthSeries; startedAt: number }>;
};

const MINUTE = 60_000;
const RETENTION_MS = 60 * MINUTE;
const MAX_EVENTS = 500;
const SUCCESS_SPACING_MS = 1_000;
const STATE = Symbol.for("@absolutejs/meeting/health-log");

const isLog = (value: unknown): value is MeetingHealthLog =>
  value instanceof Object &&
  Reflect.get(value, "series") instanceof Map &&
  Reflect.get(value, "counts") instanceof Map &&
  Reflect.get(value, "waiting") instanceof Map;

const sharedLog = () => {
  const existing: unknown = Reflect.get(globalThis, STATE);
  if (isLog(existing)) return existing;
  const fresh: MeetingHealthLog = {
    counts: new Map(),
    lastSuccess: new Map(),
    series: new Map(),
    waiting: new Map(),
  };
  Reflect.set(globalThis, STATE, fresh);

  return fresh;
};

const log = sharedLog();

const count = (name: string, ok: boolean, when: number) => {
  const minutes = log.counts.get(name) ?? new Map<number, Outcomes>();
  log.counts.set(name, minutes);
  const minute = Math.floor(when / MINUTE) * MINUTE;
  let counts = minutes.get(minute);
  if (!counts) {
    counts = { failed: 0, ok: 0 };
    minutes.set(minute, counts);
    for (const at of minutes.keys())
      if (at < when - RETENTION_MS) minutes.delete(at);
  }
  counts[ok ? "ok" : "failed"] += 1;
};

const append = (series: MeetingHealthSeries, event: MeetingHealthEvent) => {
  const events = log.series.get(series) ?? [];
  events.push(event);
  if (events.length >= MAX_EVENTS * 2) events.splice(0, MAX_EVENTS);
  log.series.set(series, events);
};

/** Successes are spaced a second apart, but the first one after a failure is
 *  always kept: "in a row" must mean nothing worked in between. */
export const recordMeetingSuccess = (
  series: MeetingHealthSeries,
  key: string,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, true, when);
  const last = log.lastSuccess.get(name);
  if (last !== undefined && when - last < SUCCESS_SPACING_MS) return;
  log.lastSuccess.set(name, when);
  append(series, { at: when, key, kind: "success", ok: true });
};

const read = (value: unknown, name: string): unknown =>
  value instanceof Object ? Reflect.get(value, name) : undefined;

/* A call that can't be joined as asked, and things this app or its platform
 * doesn't offer. Discord's 50001 and 50013 are a server that didn't let the
 * bot in. */
const CALLER =
  /does not implement|unsupported format|sample rate must be|only 1 or 2 channels|without enableSpeak|not created with enableSpeak|has(?:n't| not) joined yet|not connected|different target|is not a voice channel|Missing (?:Access|Permissions)|Unknown Channel|AbortError/iu;
const CALLER_STATUSES = [400, 404, 405, 409, 410, 422];

/** What a failure means, or null when it isn't the app's or provider's. */
export const meetingFailureKind = (
  error: unknown,
): MeetingFailureKind | null => {
  const status = Number(
    read(error, "status") ?? read(error, "statusCode") ?? read(error, "code"),
  );
  const text = ["name", "code", "message"]
    .map((name) => read(error, name))
    .filter((part) => typeof part === "string")
    .join(" ");
  if (CALLER.test(text)) return null;
  if (
    status === 401 ||
    /TokenInvalid|invalid token|(?:api ?key|token|credentials)\b[^.]{0,30}\b(?:required|invalid|expired|missing)|invalid (?:api ?key|credentials)|unauthori[sz]ed|INVALID_AUTH|\b401\b/iu.test(
      text,
    )
  )
    return "credentials";
  if (
    status === 402 ||
    /insufficient|payment required|out of credit|quota|\b402\b/iu.test(text)
  )
    return "allowance";
  if (status === 403) return "credentials";
  if (CALLER_STATUSES.includes(status)) return null;
  if (
    status === 429 ||
    status === 507 ||
    /rate.?limit|too many requests|\b429\b/iu.test(text)
  )
    return "busy";
  if (/TimeoutError|ETIMEDOUT|timed? ?out/iu.test(text)) return "timeout";
  if (
    (status >= 500 && status < 600) ||
    /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|fetch failed|unable to connect|ConnectionRefused|FailedToOpenSocket/iu.test(
      text,
    )
  )
    return "down";

  return "error";
};

export const recordMeetingProblem = (
  series: MeetingHealthSeries,
  key: string,
  kind: MeetingFailureKind,
  when = Date.now(),
) => {
  count(`${series}:${key}`, false, when);
  log.lastSuccess.delete(`${series}:${key}`);
  append(series, { at: when, key, kind, ok: false });
};

export const recordMeetingFailure = (
  series: MeetingHealthSeries,
  key: string,
  error: unknown,
) => {
  const kind = meetingFailureKind(error);
  if (kind !== null) recordMeetingProblem(series, key, kind);
};

/** Run something and record whether it worked. */
export const watchMeeting = async <Value>(
  series: MeetingHealthSeries,
  key: string,
  run: () => Promise<Value> | Value,
) => {
  const call = Symbol(key);
  log.waiting.set(call, { series, startedAt: Date.now() });
  try {
    const value = await run();
    recordMeetingSuccess(series, key);

    return value;
  } catch (error) {
    recordMeetingFailure(series, key, error);
    throw error;
  } finally {
    log.waiting.delete(call);
  }
};

export const meetingWaitingSince = (series: MeetingHealthSeries) =>
  [...log.waiting.values()]
    .filter((call) => call.series === series)
    .map((call) => call.startedAt);

export const meetingCounts = (
  series: MeetingHealthSeries,
  key: string,
  since: number,
) => {
  const total: Outcomes = { failed: 0, ok: 0 };
  for (const [minute, counts] of log.counts.get(`${series}:${key}`) ?? []) {
    if (minute + MINUTE <= since) continue;
    total.failed += counts.failed;
    total.ok += counts.ok;
  }

  return total;
};

export const meetingHealthEvents = (series: MeetingHealthSeries) =>
  log.series.get(series) ?? [];

/** Forget everything recorded, for tests. */
export const clearMeetingHealthLog = () => {
  log.counts.clear();
  log.lastSuccess.clear();
  log.series.clear();
  log.waiting.clear();
};
