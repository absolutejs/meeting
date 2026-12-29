import type { AudioFormat } from "@absolutejs/voice";
import { createEmitter } from "./emitter";
import type {
  MeetingParticipant,
  MeetingSource,
  MeetingSourceEventMap,
} from "./source";
import type { MeetingSourceFactory } from "./manager";

export type BufferMeetingSourceOptions = {
  format: AudioFormat;
  /** Raw audio matching `format` (e.g. pcm_s16le bytes). */
  pcm: Uint8Array;
  /** Chunk cadence in ms (how the buffer is paced out). Default 40. */
  chunkMs?: number;
  /** Optional roster to announce on start. */
  participants?: MeetingParticipant[];
};

const bytesPerSample = (format: AudioFormat) =>
  (format.encoding === "pcm_s16le" ? 2 : 1) * format.channels;

/**
 * A meeting source backed by an in-memory PCM buffer, paced out in real time.
 * Used to test the meeting core + voice scribe without a live platform, and as
 * the reference implementation of `MeetingSource` for adapter authors.
 */
export const createBufferMeetingSource = (
  options: BufferMeetingSourceOptions,
): MeetingSource => {
  const chunkMs = options.chunkMs ?? 40;
  if (
    !Number.isFinite(chunkMs) ||
    chunkMs <= 0 ||
    !Number.isSafeInteger(options.format.sampleRateHz) ||
    options.format.sampleRateHz <= 0 ||
    ![1, 2].includes(options.format.channels) ||
    options.pcm.byteLength % bytesPerSample(options.format) !== 0
  )
    throw Error("Invalid buffer cadence or incomplete audio frame");
  const { emit, on } = createEmitter<MeetingSourceEventMap>([
    "audio",
    "chat",
    "end",
    "error",
    "participant",
  ]);
  let stopped = false;

  return {
    format: options.format,
    on,
    start: async () => {
      for (const participant of options.participants ?? []) {
        emit("participant", { participant });
      }
      const stride = bytesPerSample(options.format);
      const framesPerChunk = Math.max(
        1,
        (options.format.sampleRateHz * chunkMs) / 1000,
      );
      void (async () => {
        // Round cumulative frame boundaries so fractional rates do not drift.
        for (
          let off = 0, tick = 1;
          off < options.pcm.length && !stopped;
          tick++
        ) {
          const next = Math.round(tick * framesPerChunk) * stride;
          emit("audio", { chunk: options.pcm.subarray(off, next) });
          off = next;
          await new Promise((resolve) => setTimeout(resolve, chunkMs));
        }
        if (!stopped) emit("end", { reason: "buffer-complete" });
      })();
    },
    stop: async (reason) => {
      stopped = true;
      emit("end", { reason: reason ?? "stopped" });
    },
  };
};

/** Build a fresh buffer source for every managed meeting session. */
export const createBufferMeetingSourceFactory =
  (options: BufferMeetingSourceOptions): MeetingSourceFactory =>
  () =>
    createBufferMeetingSource(options);
