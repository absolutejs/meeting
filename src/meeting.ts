import {
  createVoiceScribe,
  type STTAdapter,
  type VoiceLanguageStrategy,
  type VoiceLexiconEntry,
  type VoicePhraseHint,
  type VoiceScribeTurn,
  type VoiceScribeSession,
} from "@absolutejs/voice";
import { createEmitter } from "./emitter";
import {
  recordMeetingFailure,
  recordMeetingProblem,
  recordMeetingSuccess,
  watchMeeting,
} from "./healthLog";
import type {
  ChatMessage,
  MeetingCapabilities,
  MeetingParticipant,
  MeetingSource,
  SpeakAudio,
} from "./source";

export type MeetingTurn = VoiceScribeTurn & {
  /** Resolved participant for this turn, when the source identified speakers. */
  participant?: MeetingParticipant;
};

export type MeetingEventMap = {
  turn: { turn: MeetingTurn };
  /** The speaker stopped: the turns finalized since the previous end of turn,
   *  i.e. one utterance the STT vendor may have finalized in several pieces
   *  while the person was still talking. Act on requests here rather than on
   *  each `turn`. Needs @absolutejs/voice 0.0.22-beta.679 or later; older
   *  scribes never emit it. */
  endOfTurn: { turns: MeetingTurn[] };
  /** Roster update. `status` mirrors the source: "joined"/absent on appear,
   *  "left" when a participant leaves the call. */
  participant: {
    participant: MeetingParticipant;
    status?: "joined" | "left";
  };
  /** A text message arrived in the call chat. */
  chat: { message: ChatMessage };
  end: { reason?: string; transcript: MeetingTurn[] };
  error: { error: Error };
};

export type MeetingSession = {
  on: <K extends keyof MeetingEventMap>(
    event: K,
    handler: (payload: MeetingEventMap[K]) => void | Promise<void>,
  ) => () => void;
  /** Join the call and start transcribing. */
  start: () => Promise<void>;
  /** Leave the call, finalize, and emit `end` with the full transcript. */
  stop: (reason?: string) => Promise<void>;
  /**
   * Play audio INTO the call (the bot speaks). Delegates to the source; throws
   * if the underlying adapter doesn't implement `speak`. See `SpeakAudio` for
   * the formats each adapter accepts (Recall: mp3; Discord: pcm).
   */
  speak: (audio: SpeakAudio) => Promise<void>;
  /** Cut the bot's in-progress speech (barge-in). No-op when the source can't
   *  inject/stop audio or nothing is playing. */
  stopSpeaking: () => Promise<void>;
  /**
   * Post a text message INTO the call chat. Delegates to the source; throws if
   * the underlying adapter doesn't implement `sendChat`. `opts.system` is a hint
   * for platforms that distinguish system messages (ignored elsewhere).
   */
  sendChat: (text: string, opts?: { system?: boolean }) => Promise<void>;
  /** What the underlying source can do (speak / chat). */
  readonly capabilities: MeetingCapabilities;
  getTranscript: () => MeetingTurn[];
  /** Total raw audio duration submitted across transcription streams. */
  getTranscriptionSeconds: () => number;
  getParticipants: () => MeetingParticipant[];
};

export type CreateMeetingOptions = {
  source: MeetingSource;
  stt: STTAdapter;
  sessionId: string;
  languageStrategy?: VoiceLanguageStrategy;
  lexicon?: VoiceLexiconEntry[];
  phraseHints?: VoicePhraseHint[];
};

const asError = (error: unknown) =>
  error instanceof Error ? error : new Error(String(error));

/* A speech connection that drops is reopened after half a second, then after
 * twice as long each time, up to half a minute. */
const REOPEN_MS = 500;
const REOPEN_MAX_MS = 30_000;
/* Time for a speech connection to hand over its last words. */
const CLOSE_TIMEOUT_MS = 15_000;
/* Enough sound without a word, or time without sound, to mean something. */
const LOUD_WITHOUT_WORDS_MS = 2 * 60_000;
const SILENT_MEETING_MS = 2 * 60_000;
/* Speech is well above this, a quiet microphone well below. */
const LOUD_RMS = 500;
const SAMPLE_EVERY = 16;
const NORMAL_CLOSE = 1000;
/* End reasons the adapters give when the call went on without the bot. */
const DROPPED = /unrecovered|fatal|disconnected/iu;

const isLoud = (chunk: ArrayBuffer | ArrayBufferView) => {
  const view =
    chunk instanceof ArrayBuffer
      ? new DataView(chunk)
      : new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  let sum = 0;
  let samples = 0;
  for (let at = 0; at + 1 < view.byteLength; at += 2 * SAMPLE_EVERY) {
    sum += view.getInt16(at, true) ** 2;
    samples += 1;
  }

  return samples > 0 && Math.sqrt(sum / samples) > LOUD_RMS;
};

const within = async (work: Promise<unknown>, ms: number, what: string) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${what} timed out after ${ms} ms`)),
          ms,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Wire a meeting source (any platform) to the voice scribe: audio flows
 * source → scribe → diarized turns; the participant roster from the source is
 * tracked alongside. Platform-agnostic — the Recall / Discord / onSpark
 * adapters all satisfy `MeetingSource`, so this core never changes per platform.
 */
export const createMeeting = async (
  options: CreateMeetingOptions,
): Promise<MeetingSession> => {
  const participants = new Map<string, MeetingParticipant>();
  const transcript: MeetingTurn[] = [];
  const beganAt = Date.now();
  let audioBytes = 0,
    closing = false,
    finished = false;
  let finishPromise: Promise<void> | undefined;
  let joinedAt: number | undefined;
  let heard = false;
  let leaving = false;
  let leaveError: Error | undefined;
  const bytesPerMs =
    (options.source.format.sampleRateHz *
      options.source.format.channels *
      (options.source.format.encoding === "pcm_s16le" ? 2 : 1)) /
    1_000;
  const { emit, has, on } = createEmitter<MeetingEventMap>(
    ["chat", "end", "endOfTurn", "error", "participant", "turn"],
    (event, error) => {
      recordMeetingProblem("handlers", String(event), "error");
      // The app's own code broke: say so where it listens for errors.
      if (event !== "error" && has("error"))
        emit("error", { error: asError(error) });
      else
        console.error(`A meeting "${String(event)}" listener failed:`, error);
    },
    (event) => recordMeetingSuccess("handlers", String(event)),
  );
  type Stream = {
    ready: Promise<VoiceScribeSession>;
    pending: Promise<void>;
    dropped: boolean;
    loudMs: number;
  };
  const reopen = new Map<string | undefined, { at: number; waitMs: number }>();
  // Participant IDs bind separate audio channels to their own STT stream.
  // Delayed results never inherit whichever participant spoke most recently.
  // Sources without participant attribution retain a separate mixed stream.
  const streams = new Map<string | undefined, Stream>();
  const streamFor = (participantId?: string) => {
    const existing = streams.get(participantId);
    if (existing) return existing;
    const offset = Date.now() - beganAt;
    const opening = async () => {
      const scribe = await createVoiceScribe({
        format: options.source.format,
        languageStrategy: options.languageStrategy,
        lexicon: options.lexicon,
        phraseHints: options.phraseHints,
        sessionId: `${options.sessionId}:${participantId ?? "mixed"}`,
        stt: options.stt,
      });
      const resolved = new WeakMap<VoiceScribeTurn, MeetingTurn>();
      const resolve = (turn: VoiceScribeTurn): MeetingTurn => {
        const known = resolved.get(turn);
        if (known) return known;
        const participant =
          participantId !== undefined
            ? (participants.get(participantId) ?? { id: participantId })
            : participants.get(turn.speaker);
        const value = {
          ...turn,
          ...(participantId !== undefined ? { speaker: participantId } : {}),
          ...(turn.startedAtMs !== undefined
            ? { startedAtMs: turn.startedAtMs + offset }
            : {}),
          ...(turn.endedAtMs !== undefined
            ? { endedAtMs: turn.endedAtMs + offset }
            : {}),
          ...(participant ? { participant: { ...participant } } : {}),
        };
        resolved.set(turn, value);
        return value;
      };
      scribe.on("turn", ({ turn }) => {
        if (finished) return;
        stream.loudMs = 0;
        reopen.delete(participantId);
        recordMeetingSuccess("transcription", "speech");
        recordMeetingSuccess("hearing", "meeting");
        const value = resolve(turn);
        transcript.push(value);
        emit("turn", { turn: value });
      });
      try {
        scribe.on("endOfTurn", ({ turns }) => {
          if (!finished) emit("endOfTurn", { turns: turns.map(resolve) });
        });
      } catch {
        /* Older voice scribes still emit finalized turns. */
      }
      scribe.on("error", (event) => {
        // One it can't come back from may not be followed by a close.
        if (event.recoverable === false && !closing && !stream.dropped)
          drop(participantId, stream, event.error);
        else if (!finished) emit("error", event);
      });
      scribe.on("close", ({ code, reason }) => {
        // A normal close mid-call (a provider's time limit) isn't a failure,
        // but the call still needs a new connection.
        drop(
          participantId,
          stream,
          code === NORMAL_CLOSE
            ? undefined
            : new Error(
                `The speech connection closed${code ? ` (${code})` : ""}${reason ? `: ${reason}` : ""}`,
              ),
        );
      });
      return scribe;
    };
    const stream: Stream = {
      dropped: false,
      loudMs: 0,
      pending: Promise.resolve(),
      // Started a tick later, so a provider that calls back at once finds
      // the stream in place.
      ready: Promise.resolve().then(opening),
    };
    // Whoever awaits it handles the failure; nobody may be, yet.
    stream.ready.catch(() => undefined);
    streams.set(participantId, stream);
    return stream;
  };
  /* Give up on a speech connection. The next audio opens a new one. */
  const drop = (
    participantId: string | undefined,
    stream: Stream,
    error?: unknown,
  ) => {
    if (stream.dropped || closing) return;
    stream.dropped = true;
    if (streams.get(participantId) === stream) streams.delete(participantId);
    const waitMs = reopen.get(participantId)?.waitMs ?? REOPEN_MS;
    reopen.set(participantId, {
      at: Date.now() + waitMs,
      waitMs: Math.min(waitMs * 2, REOPEN_MAX_MS),
    });
    void stream.ready
      .then((scribe) => scribe.close("dropped"))
      .catch(() => undefined);
    if (error === undefined) return;
    recordMeetingFailure("transcription", "speech", error);
    emit("error", { error: asError(error) });
  };
  const listen = (stream: Stream, chunk: ArrayBuffer | ArrayBufferView) => {
    heard = true;
    if (
      options.source.format.encoding !== "pcm_s16le" ||
      stream.loudMs >= LOUD_WITHOUT_WORDS_MS ||
      !isLoud(chunk)
    )
      return;
    stream.loudMs += chunk.byteLength / bytesPerMs;
    if (stream.loudMs >= LOUD_WITHOUT_WORDS_MS)
      recordMeetingProblem("hearing", "meeting", "deaf");
  };
  const unsubscribe: (() => void)[] = [];
  const finalize = (reason?: string): Promise<void> => {
    if (finishPromise) return finishPromise;
    closing = true;
    for (const off of unsubscribe) off();
    if (joinedAt !== undefined) {
      if (!leaving && reason !== undefined && DROPPED.test(reason))
        recordMeetingProblem("calls", "call", "error");
      else recordMeetingSuccess("calls", "call");
      if (!heard && Date.now() - joinedAt >= SILENT_MEETING_MS)
        recordMeetingProblem("hearing", "meeting", "no-audio");
    }
    finishPromise = (async () => {
      await Promise.all(
        [...streams.values()].map(async (stream) => {
          // A connection that never opens or never closes can't hold back
          // the transcript everyone is waiting for.
          try {
            await within(
              (async () => {
                await stream.pending;
                await (await stream.ready).close(reason);
              })(),
              CLOSE_TIMEOUT_MS,
              "Closing the speech connection",
            );
          } catch (error) {
            recordMeetingFailure("transcription", "speech", error);
            emit("error", { error: asError(error) });
          }
        }),
      );
      finished = true;
      emit("end", { reason, transcript: [...transcript] });
    })();
    return finishPromise;
  };
  unsubscribe.push(
    options.source.on("audio", ({ chunk, participant }) => {
      if (closing) return;
      if (Date.now() < (reopen.get(participant)?.at ?? 0)) return;
      const stream = streamFor(participant);
      listen(stream, chunk);
      // Keep frames in order while the STT connection opens, too.
      stream.pending = stream.pending
        .then(async () => {
          if (stream.dropped) return;
          const scribe = await stream.ready;
          await scribe.send(chunk);
          audioBytes += chunk.byteLength;
        })
        .catch((error) => drop(participant, stream, error));
    }),
    options.source.on("participant", ({ participant, status }) => {
      if (status !== "left") participants.set(participant.id, participant);
      emit("participant", { participant, ...(status ? { status } : {}) });
    }),
    options.source.on("chat", (payload) => emit("chat", payload)),
    options.source.on("end", ({ reason }) => {
      void finalize(reason);
    }),
    options.source.on("error", ({ error }) => {
      // Adapters report a failed leave as an event, not a rejection.
      if (leaving) leaveError ??= asError(error);
      // Mid-call, an adapter's error (its key refused while checking on the
      // call, a broken connection, frames it can't read) is the call's, and
      // the app may not listen for it.
      else if (joinedAt !== undefined && !closing)
        recordMeetingFailure("calls", "source", error);
      emit("error", { error });
    }),
  );

  const capabilities: MeetingCapabilities = options.source.capabilities ?? {
    canChat: Boolean(options.source.sendChat),
    canSpeak: Boolean(options.source.speak),
  };

  return {
    capabilities,
    getParticipants: () => [...participants.values()],
    getTranscript: () => [...transcript],
    getTranscriptionSeconds: () => audioBytes / (bytesPerMs * 1_000),
    on,
    sendChat: async (text, opts) => {
      if (!options.source.sendChat) {
        throw new Error(
          "meeting.sendChat: this source does not implement sendChat() — the bot can't post to the call chat",
        );
      }
      const { source } = options;
      await watchMeeting("output", "chat", () => source.sendChat?.(text, opts));
    },
    speak: async (audio) => {
      if (!options.source.speak) {
        throw new Error(
          "meeting.speak: this source does not implement speak() — the bot can't play audio into the call",
        );
      }
      const { source } = options;
      await watchMeeting("output", "speech", () => source.speak?.(audio));
    },
    stopSpeaking: async () => {
      // Barge-in: cut the bot's in-progress speech. No-op for sources that
      // can't inject (or stop) audio.
      if (!options.source.stopSpeaking) return;
      const { source } = options;
      await watchMeeting("output", "interrupt", () => source.stopSpeaking?.());
    },
    start: async () => {
      await watchMeeting("join", "join", () => options.source.start());
      joinedAt ??= Date.now();
    },
    stop: async (reason) => {
      // Leave the call first (source emits "end" → finalize), then ensure
      // finalize ran even if the source didn't emit, or couldn't leave:
      // the transcript is delivered either way (finalize is idempotent).
      leaving = true;
      leaveError = undefined;
      let failed: { error: unknown } | undefined;
      const leave = async () => {
        await options.source.stop(reason);
        if (leaveError) throw leaveError;
      };
      // There is nothing to leave until it has joined.
      await (
        joinedAt === undefined
          ? leave()
          : watchMeeting("leaving", "leave", leave)
      ).catch((error: unknown) => {
        if (error !== leaveError) failed = { error };
      });
      await finalize(reason);
      if (failed) throw failed.error;
    },
  };
};
