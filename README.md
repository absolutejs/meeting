# @absolutejs/meeting

Meeting-bot core for AbsoluteJS. Join a call through a **source adapter**,
transcribe it live with the [`@absolutejs/voice`](https://github.com/absolutejs/voice)
scribe, and surface **diarized turns + participants** for analysis (deal
coaching, summaries, action items, …).

Platform-agnostic: the core only depends on the small `MeetingSource` contract,
so each platform is a separate adapter under
[`meeting-adapters`](https://github.com/absolutejs/meeting-adapters) (mirrors
`voice-adapters`):

- `@absolutejs/meeting-recall` — Recall.ai (Meet / Zoom / Teams)
- `@absolutejs/meeting-discord` — native `@discordjs/voice` receive

## Usage

```ts
import { createMeeting } from "@absolutejs/meeting";
import { deepgram } from "@absolutejs/voice-deepgram";
import { createRecallMeetingSource } from "@absolutejs/meeting-recall";

const meeting = await createMeeting({
  source: createRecallMeetingSource({
    apiKey: process.env.RECALL_API_KEY!,
    meetingUrl,
    websocketUrl: process.env.RECALL_WEBSOCKET_URL!,
  }),
  stt: deepgram({ apiKey: process.env.DEEPGRAM_API_KEY!, diarize: true }),
  sessionId: "deal-123",
});

meeting.on("turn", ({ turn }) => {
  // { speaker, text, participant? } — stream to your analyzer / UI
});
meeting.on("end", ({ transcript }) => {
  // full diarized transcript — run your deal-call analysis
});

await meeting.start(); // bot joins the call
// ... later: await meeting.stop()
```

For an application that joins dynamic calls, bind provider configuration once
and use the multi-session manager. Installation itself never contacts a meeting
platform:

```ts
import { createMeetingManager } from "@absolutejs/meeting";
import { createRecallMeetingSourceFactory } from "@absolutejs/meeting-recall";

const meetings = createMeetingManager({
  source: createRecallMeetingSourceFactory({
    apiKey: process.env.RECALL_API_KEY!,
    websocketUrl: "wss://app.example.com/meeting/audio",
  }),
  stt: deepgram({ apiKey: process.env.DEEPGRAM_API_KEY!, diarize: true }),
});

await meetings.start({
  sessionId: "deal-123",
  target: "https://meet.google.com/abc-defg-hij",
});
```

### Testing without a platform

`createBufferMeetingSource` streams an in-memory PCM buffer in real time — the
reference `MeetingSource` implementation and a test harness.

## API

- `createMeeting(options)` → `MeetingSession` (`on`, `start`, `stop`,
  `getTranscript`, `getParticipants`).
- `createMeetingManager(options)` → dynamic, idempotent multi-session host
  boundary (`start`, `stop`, `get`, `list`).
- `createBufferMeetingSource(options)` → `MeetingSource`.
- Types: `MeetingSource`, `MeetingSourceEventMap`, `MeetingParticipant`,
  `MeetingSession`, `MeetingTurn`, `CreateMeetingOptions`.

## Health checks

`@absolutejs/meeting/health` gives a status page its checks, for
[`@absolutejs/health`](https://github.com/absolutejs/health):

```ts
import { createHealthChecker } from "@absolutejs/health";
import { createMeetingHealthChecks } from "@absolutejs/meeting/health";

const checker = createHealthChecker({
  checks: createMeetingHealthChecks({ group: "Meetings" }),
});
```

| Check                   | Audience | Warns                                                                                       | Fails                                                                                 |
| ----------------------- | -------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `meeting_join`          | public   | a meeting couldn't be joined, or a join hasn't answered for 2 minutes                       | 3 in a row, or at once when the key is refused or the provider's allowance is used up |
| `meeting_calls`         | public   | the assistant dropped out of a call                                                         | 3 in a row                                                                            |
| `meeting_transcription` | public   | a speech connection failed or closed mid-call                                               | 3 in a row, or at once when the key is refused                                        |
| `meeting_hearing`       | team     | 3 meetings in a row with no sound (over 2 minutes), or with 2 minutes of sound and no words | 6 in a row                                                                            |
| `meeting_output`        | public   | speaking, interrupting or chat failed                                                       | 3 in a row of one of them                                                             |
| `meeting_leaving`       | team     | the assistant couldn't leave a call                                                         | 3 in a row                                                                            |
| `meeting_handlers`      | team     | your code for a meeting event threw                                                         | 3 in a row for one event                                                              |

Nothing to wire: meetings record as they run. A single failure warns
only while failures are at least 1% of what ran. An app with no meetings passes. A
link that doesn't work, a Discord server that won't let the bot in, and things a
platform can't do never count. Messages never hold names, links, words or error
text.

Options: `windowMs` (a single failure warns for 5 min; failures in a row count
for an hour, because meetings can be far apart), `failAfter` (3), `stuckAfterMs`
(2 min), `graceMs` (2 min after start, while a failing check passes with
`observed.wouldBe`), `exclude` and `describe`. The log is per process: each
instance reports what it saw itself.

## License

Business Source License 1.1 — production use is free except offering the package as a competing hosted service (see the Additional Use Grant in [LICENSE](./LICENSE)). Converts to Apache 2.0 on May 29, 2030.
