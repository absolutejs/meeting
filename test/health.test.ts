import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { STTAdapter } from "@absolutejs/voice";
import {
  clearMeetingHealthLog,
  createMeetingHealthChecks,
  type MeetingHealthCheckName,
  type MeetingHealthOptions,
} from "../src/health";
import {
  meetingFailureKind,
  recordMeetingProblem,
  recordMeetingSuccess,
} from "../src/healthLog";
import { createMeeting, createMeetingManager } from "../src";
import type { MeetingSource } from "../src";

const MINUTE = 60_000;
const format = {
  channels: 1,
  container: "raw",
  encoding: "pcm_s16le",
  sampleRateHz: 16_000,
} as const;

const run = async (
  name: MeetingHealthCheckName,
  options: MeetingHealthOptions = {},
) => {
  const check = createMeetingHealthChecks({ graceMs: 0, ...options }).find(
    (candidate) => candidate.name === name,
  );
  if (!check) throw new Error(`no ${name}`);

  return check.check();
};

type Handler = (payload: never) => unknown;
const events = () => {
  const handlers = new Map<string, Set<Handler>>();

  return {
    emit: (name: string, payload: object) => {
      for (const handler of [...(handlers.get(name) ?? [])])
        void handler(payload as never);
    },
    on: (name: string, handler: Handler) => {
      const set = handlers.get(name) ?? new Set();
      handlers.set(name, set.add(handler));

      return () => void set.delete(handler);
    },
  };
};

const makeSource = (overrides: object = {}) => {
  const bus = events();
  const source = {
    format,
    on: bus.on,
    start: async () => {},
    stop: async (reason?: string) =>
      bus.emit("end", { reason: reason ?? "stopped" }),
    ...overrides,
  } as unknown as MeetingSource;

  return { emit: bus.emit, source };
};

type Channel = ReturnType<typeof events> & { closed: boolean; frames: number };
const makeStt = (overrides: object = {}) => {
  const channels: Channel[] = [];
  const stt = {
    kind: "stt",
    open: async () => {
      const channel: Channel = { ...events(), closed: false, frames: 0 };
      channels.push(channel);

      return {
        close: async () => {
          channel.closed = true;
        },
        on: channel.on,
        send: async () => {
          channel.frames += 1;
        },
      };
    },
    ...overrides,
  } as unknown as STTAdapter;

  return { channels, stt };
};
const say = (channel: Channel | undefined, text: string) =>
  channel?.emit("final", { transcript: { text }, type: "final" });

const audio = { chunk: new Uint8Array([1, 0]), participant: "Ana" };
const loud = (seconds: number) => ({
  chunk: new Uint8Array(new Int16Array(16_000 * seconds).fill(3_000).buffer),
  participant: "Ana",
});
const meet = async (source: object = {}, speech: object = {}) => {
  const { channels, stt } = makeStt(speech);
  const made = makeSource(source);
  const meeting = await createMeeting({
    sessionId: "secret-deal",
    source: made.source,
    stt,
  });
  const errors: string[] = [];
  meeting.on("error", ({ error }) => void errors.push(error.message));

  return { channels, emit: made.emit, errors, meeting };
};
const status = (code: number) => () => {
  throw Object.assign(new Error("https://meet.example/secret"), {
    status: code,
  });
};
const failing = async (count: number, work: () => Promise<unknown>) => {
  for (let index = 0; index < count; index += 1)
    await work().catch(() => undefined);
};

beforeEach(clearMeetingHealthLog);
afterEach(clearMeetingHealthLog);

describe("meeting health checks", () => {
  test("pass when no meeting has run", async () => {
    for (const check of createMeetingHealthChecks({ graceMs: 0 }))
      expect((await check.check()).status).toBe("pass");
  });

  test("describe themselves, with a group on public ones only", () => {
    const checks = createMeetingHealthChecks({
      describe: { meeting_join: { title: "Joining" } },
      exclude: ["meeting_handlers"],
      group: "Meetings",
    });
    const described = new Map(checks.map((c) => [c.name, c.describe]));
    expect(described.has("meeting_handlers")).toBe(false);
    expect(described.get("meeting_join")).toMatchObject({
      group: "Meetings",
      source: "@absolutejs/meeting",
      title: "Joining",
    });
    expect(described.get("meeting_leaving")?.group).toBeUndefined();
  });

  test("grace passes and says what it would be", async () => {
    recordMeetingProblem("join", "join", "credentials");
    expect(await run("meeting_join", { graceMs: MINUTE })).toMatchObject({
      observed: { wouldBe: "fail" },
      status: "pass",
    });
  });
});

describe("joining", () => {
  const join = async (start: () => unknown) =>
    (await meet({ start: async () => start() })).meeting.start();

  test("one failure warns and passes after the window", async () => {
    await failing(1, () => join(status(503)));
    const later = (ms: number) => ({ now: () => Date.now() + ms });
    expect((await run("meeting_join")).status).toBe("warn");
    expect((await run("meeting_join", later(6 * MINUTE))).status).toBe("pass");
  });

  test("three in a row fail, even far apart, until one works", async () => {
    const now = Date.now();
    for (const ago of [40, 20, 10])
      recordMeetingProblem("join", "join", "down", now - ago * MINUTE);
    const result = await run("meeting_join");
    expect(result.status).toBe("fail");
    expect(result.message).toContain("can't be reached");
    await join(() => undefined);
    expect((await run("meeting_join")).status).toBe("pass");
  });

  test("a refused key fails at once, with no link in the message", async () => {
    await failing(1, () => join(status(401)));
    const result = await run("meeting_join");
    expect(result.status).toBe("fail");
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  test("a link that doesn't work isn't the app's failure", async () => {
    await failing(4, () => join(status(400)));
    expect((await run("meeting_join")).status).toBe("pass");
  });

  test("a join that never answers warns", async () => {
    let release: () => void = () => undefined;
    const pending = join(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    await Bun.sleep(1);
    const later = { now: () => Date.now() + 3 * MINUTE };
    expect((await run("meeting_join", later)).status).toBe("warn");
    release();
    await pending;
    expect((await run("meeting_join", later)).status).toBe("pass");
  });

  test("the manager counts a source it can't make, and cleans up a failed join", async () => {
    const manager = createMeetingManager({
      source: status(402),
      stt: makeStt().stt,
    });
    await failing(1, () => manager.start({ sessionId: "a", target: "b" }));
    expect((await run("meeting_join")).message).toContain("allowance");

    let stopped = 0;
    const cleaning = createMeetingManager({
      source: () =>
        makeSource({
          start: async () => status(503)(),
          stop: async () => {
            stopped += 1;
          },
        }).source,
      stt: makeStt().stt,
    });
    await expect(
      cleaning.start({ sessionId: "a", target: "b" }),
    ).rejects.toThrow();
    expect(stopped).toBe(1);
    expect(cleaning.list()).toEqual([]);
  });
});

describe("staying in calls", () => {
  const end = async (reason: string) => {
    const { emit, meeting } = await meet();
    await meeting.start();
    emit("end", { reason });
  };

  test("dropping out counts; an ended or stopped call doesn't", async () => {
    await end("bot.done");
    const stopped = await meet();
    await stopped.meeting.start();
    await stopped.meeting.stop("fatal mistake by the host");
    expect((await run("meeting_calls")).status).toBe("pass");
    await end("socket-closed-unrecovered:1006");
    expect((await run("meeting_calls")).status).toBe("warn");
    await end("bot.fatal");
    await end("disconnected");
    expect((await run("meeting_calls")).status).toBe("fail");
  });

  test("an adapter's error mid-call counts, even with no one listening", async () => {
    const { emit, source } = makeSource();
    const meeting = await createMeeting({
      sessionId: "secret-deal",
      source,
      stt: makeStt().stt,
    });
    // Before joining it's the join's to judge.
    emit("error", { error: Object.assign(new Error("x"), { status: 401 }) });
    expect((await run("meeting_calls")).status).toBe("pass");
    await meeting.start();
    emit("error", {
      error: Object.assign(new Error("https://meet.example/secret"), {
        status: 401,
      }),
    });
    const result = await run("meeting_calls");
    expect(result.status).toBe("fail");
    expect(result.message).toBe(
      "The assistant dropped out of a meeting: the provider refused the app's key",
    );
    expect(JSON.stringify(result)).not.toContain("secret");
    clearMeetingHealthLog();
    // A link that doesn't work is the caller's, not the call's.
    emit("error", { error: Object.assign(new Error("x"), { status: 404 }) });
    await meeting.stop();
    emit("error", { error: Object.assign(new Error("x"), { status: 503 }) });
    expect((await run("meeting_calls")).status).toBe("pass");
  });
});

describe("transcription", () => {
  test("a speech connection that closes mid-call is reopened", async () => {
    const { channels, emit, errors, meeting } = await meet();
    emit("audio", audio);
    await Bun.sleep(2);
    say(channels[0], "before");
    channels[0]?.emit("close", { code: 1006, type: "close" });
    emit("audio", audio);
    await Bun.sleep(2);
    expect(channels).toHaveLength(1);
    await Bun.sleep(520);
    emit("audio", audio);
    await Bun.sleep(2);
    expect(channels).toHaveLength(2);
    say(channels[1], "after");
    expect(meeting.getTranscript().map((turn) => turn.text)).toEqual([
      "before",
      "after",
    ]);
    expect(errors).toHaveLength(1);
    expect((await run("meeting_transcription")).status).toBe("warn");
    await meeting.stop();
    expect(channels[1]?.closed).toBe(true);
  });

  test("one that can't open is reported once, not once per piece of audio", async () => {
    let opened = 0;
    const { emit, errors, meeting } = await meet(
      {},
      {
        open: async () => {
          opened += 1;
          throw new Error("Deepgram: 401 Unauthorized");
        },
      },
    );
    for (let index = 0; index < 30; index += 1) emit("audio", audio);
    await Bun.sleep(5);
    for (let index = 0; index < 30; index += 1) emit("audio", audio);
    await Bun.sleep(5);
    expect(opened).toBe(1);
    expect(errors).toHaveLength(1);
    expect((await run("meeting_transcription")).status).toBe("fail");
    await meeting.stop();
  });

  test("one that never opens can't hold back the end of the meeting", async () => {
    const { emit, errors, meeting } = await meet(
      {},
      { open: () => new Promise(() => {}) },
    );
    emit("audio", audio);
    await Bun.sleep(1);
    const real = globalThis.setTimeout;
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
      handler: () => void,
      ms?: number,
    ) => real(handler, ms === 15_000 ? 1 : ms)) as typeof setTimeout);
    let ended = false;
    meeting.on("end", () => void (ended = true));
    await meeting.stop();
    timers.mockRestore();
    expect(ended).toBe(true);
    expect(errors[0]).toContain("timed out");
  });

  test("a provider's own time limit isn't a failure", async () => {
    const { channels, emit, errors, meeting } = await meet();
    emit("audio", audio);
    await Bun.sleep(2);
    channels[0]?.emit("close", { code: 1000, type: "close" });
    expect(errors).toEqual([]);
    expect((await run("meeting_transcription")).status).toBe("pass");
    await meeting.stop();
  });

  test("an error it can't come back from reopens too; a passing one doesn't", async () => {
    const { channels, emit, errors, meeting } = await meet();
    emit("audio", audio);
    await Bun.sleep(2);
    const error = (recoverable: boolean) =>
      channels[0]?.emit("error", {
        error: new Error("x"),
        recoverable,
        type: "error",
      });
    error(true);
    expect((await run("meeting_transcription")).status).toBe("pass");
    error(false);
    expect((await run("meeting_transcription")).status).toBe("warn");
    expect(errors).toHaveLength(2);
    await Bun.sleep(1);
    expect(channels[0]?.closed).toBe(true);
    await meeting.stop();
  });
});

describe("hearing", () => {
  const deaf = async (words: boolean) => {
    const { channels, emit, meeting } = await meet();
    await meeting.start();
    emit("audio", loud(60));
    await Bun.sleep(2);
    if (words) say(channels[0], "hello");
    emit("audio", loud(60));
    await Bun.sleep(2);
    await meeting.stop();
  };

  test("minutes of sound without words, three times over, warn then fail", async () => {
    await deaf(false);
    await deaf(false);
    expect((await run("meeting_hearing")).status).toBe("pass");
    await deaf(false);
    expect((await run("meeting_hearing")).status).toBe("warn");
    await deaf(false);
    await deaf(false);
    await deaf(false);
    expect((await run("meeting_hearing")).status).toBe("fail");
    await deaf(true);
    expect((await run("meeting_hearing")).status).toBe("pass");
  });

  test("silence isn't sound", async () => {
    const { emit, meeting } = await meet();
    emit("audio", { chunk: new Uint8Array(16_000 * 2 * 300) });
    await meeting.stop();
    expect((await run("meeting_hearing")).observed).toEqual({
      noAudio: 0,
      noWords: 0,
    });
  });

  test("meetings that send no sound at all say where to look", async () => {
    for (let index = 0; index < 3; index += 1) {
      const { meeting } = await meet();
      await meeting.start();
      const start = Date.now();
      const clock = spyOn(Date, "now").mockReturnValue(start + 3 * MINUTE);
      await meeting.stop();
      clock.mockRestore();
    }
    const result = await run("meeting_hearing");
    expect(result.status).toBe("warn");
    expect(result.message).toContain("no sound");
  });
});

describe("speaking, leaving and handlers", () => {
  test("speaking fails on its own while chat works", async () => {
    const { meeting } = await meet({
      sendChat: async () => {},
      speak: async () => status(500)(),
    });
    const speak = () =>
      meeting.speak({ data: new Uint8Array(), format: "mp3" });
    for (let index = 0; index < 3; index += 1) {
      await failing(1, speak);
      await meeting.sendChat("hi");
    }
    expect((await run("meeting_output")).status).toBe("fail");
  });

  test("asking for something the platform can't do isn't a failure", async () => {
    const { meeting } = await meet();
    await failing(4, () => meeting.sendChat("hi"));
    expect((await run("meeting_output")).status).toBe("pass");
  });

  test("a call it couldn't leave still delivers the transcript, and can be stopped again", async () => {
    let works = false;
    const manager = createMeetingManager({
      source: () =>
        makeSource({
          stop: async () => {
            if (!works) status(503)();
          },
        }).source,
      stt: makeStt().stt,
    });
    const meeting = await manager.start({ sessionId: "a", target: "b" });
    let ended = 0;
    meeting.on("end", () => void (ended += 1));
    await expect(manager.stop("a")).rejects.toThrow();
    expect(ended).toBe(1);
    expect((await run("meeting_leaving")).status).toBe("warn");
    works = true;
    expect(await manager.stop("a")).toBe(true);
    expect(manager.list()).toEqual([]);
  });

  test("a failed leave an adapter only reports as an event counts", async () => {
    const bus = events();
    const { meeting } = await meet({
      on: bus.on,
      stop: async () => bus.emit("error", { error: new Error("leave failed") }),
    });
    await meeting.start();
    await meeting.stop();
    expect((await run("meeting_leaving")).status).toBe("warn");
  });

  test("a broken handler doesn't stop the others, the transcript or the end", async () => {
    const { channels, emit, errors, meeting } = await meet();
    const seen: string[] = [];
    meeting.on("turn", () => {
      throw new Error("sync");
    });
    meeting.on("turn", async () => {
      throw new Error("async");
    });
    meeting.on("turn", ({ turn }) => void seen.push(turn.text));
    emit("audio", audio);
    await Bun.sleep(2);
    say(channels[0], "hello");
    await Bun.sleep(1);
    expect(seen).toEqual(["hello"]);
    expect(errors).toEqual(["sync", "async"]);
    expect((await run("meeting_handlers")).observed).toMatchObject({
      failures: 2,
    });
    meeting.on("end", () => {
      throw new Error("end");
    });
    await meeting.stop();
    expect(errors).toContain("end");
  });

  test("failure kinds", () => {
    const kind = (message: string, extra: object = {}) =>
      meetingFailureKind(Object.assign(new Error(message), extra));
    expect(kind("x", { code: "TokenInvalid" })).toBe("credentials");
    expect(kind("x", { status: 403 })).toBe("credentials");
    expect(kind("Missing Permissions", { status: 403 })).toBeNull();
    expect(kind("Insufficient credit balance", { status: 400 })).toBe(
      "allowance",
    );
    expect(kind("x", { status: 507 })).toBe("busy");
    expect(kind("The operation timed out")).toBe("timeout");
    expect(kind("fetch failed")).toBe("down");
    expect(kind("channelId is not a voice channel")).toBeNull();
    expect(kind("odd")).toBe("error");
  });
});

test("a busy app is judged by its share of failures, not by a few", async () => {
  const work = (ok: boolean) =>
    ok
      ? recordMeetingSuccess("handlers", "turn")
      : recordMeetingProblem("handlers", "turn", "error");
  const status = async () => (await run("meeting_handlers")).status;
  for (let index = 0; index < 4_000; index += 1) work(index % 400 !== 0);
  expect(await status()).toBe("pass");
  for (let index = 0; index < 1_000; index += 1) work(index % 5 !== 0);
  expect(await status()).toBe("warn");
  for (let index = 0; index < 20_000; index += 1) work(index % 3 === 0);
  expect(await status()).toBe("fail");
});
