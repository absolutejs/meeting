const from = "@absolutejs/meeting";
const targets = [
  { from, name: "createBufferMeetingSource", methods: ["on", "stop"] },
  { from, name: "createBufferMeetingSourceFactory" },
  { from, name: "createMeeting" },
  { from, name: "createMeetingManager", methods: ["start", "get", "stop"] },
  { from: from + "/health", name: "createMeetingHealthChecks" },
];
const adapters = new Map([
  [from, "createBufferMeetingSource"],
  [from + "-discord", "createDiscordMeetingSource"],
  [from + "-recall", "createRecallMeetingSource"],
]);
function inspectMeeting(r, { absent, unknown }) {
  const { call: c, get, errors, pending, warnings, prod } = r;
  const text = (x) => typeof x === "string" && x.trim().length > 0;
  function check(key, v, valid, optional = false) {
    if (v === unknown) pending.add(key);
    else if (!(optional && v === absent) && !valid(v))
      errors.add("Check " + key);
  }
  function format(prefix) {
    check(prefix + "container", get(prefix + "container"), (v) => v === "raw");
    check(prefix + "encoding", get(prefix + "encoding"), (v) =>
      ["pcm_s16le", "alaw", "mulaw"].includes(v),
    );
    check(
      prefix + "sampleRateHz",
      get(prefix + "sampleRateHz"),
      (v) => Number.isSafeInteger(v) && v > 0,
    );
    check(
      prefix + "channels",
      get(prefix + "channels"),
      (v) => v === 1 || v === 2,
    );
  }
  function list(key, field, unique = false) {
    const items = c.members(key, "list");
    if (!items) {
      check(key, get(key), () => false);
      return;
    }
    const seen = new Set();
    for (const item of items) {
      const v = item.literal(field);
      check(key + " " + field, v, text);
      if (unique && text(v) && seen.has(v))
        errors.add("Use unique " + key + " entries");
      seen.add(v);
    }
  }
  const manager = c.name === "createMeetingManager";
  if (c.method) {
    switch (c.method) {
      case "on":
        check("source event", get("$self"), (v) =>
          ["audio", "participant", "chat", "end", "error"].includes(v),
        );
        check("event handler", c.argumentCallback(1), (v) => v === true);
        break;
      case "start":
        r.text("target");
        r.text("sessionId");
        break;
      case "get":
        r.text("$self");
        break;
      case "stop":
        if (manager) r.text("$self");
        check("stop reason", c.argumentLiteral(manager ? 1 : 0), text, true);
        break;
    }
    return;
  }
  if (c.invalidOptions) errors.add("Use meeting options");
  if (c.name === "createMeetingHealthChecks") {
    for (const key of ["windowMs", "stuckAfterMs", "failAfter"]) r.limit(key);
    r.limit("graceMs", 0);
    r.optionalText("group");
    r.callback("now", true);
    return;
  }
  if (c.name.startsWith("createBuffer")) {
    r.required("pcm");
    if (r.object("format")) format("format.");
    r.limit("chunkMs");
    r.range("chunkMs", 2147483647);
    if (get("participants") !== absent) list("participants", "id", true);
    if (prod) warnings.add("Confirm that replaying a fixed buffer is intended");
    return;
  }
  if (!manager) r.text("sessionId");
  const source = c.factory("source");
  const adapter = source && adapters.get(source.from);
  if (
    adapter &&
    (source.name === adapter || source.name === adapter + "Factory")
  ) {
    if (source.name !== adapter + (manager ? "Factory" : ""))
      errors.add(
        manager
          ? "Supply a source factory for each session"
          : "Supply a single meeting source",
      );
    if (prod && source.from === from)
      warnings.add("Confirm that replaying a fixed buffer is intended");
  } else if (manager) r.callback("source");
  else if (r.object("source")) {
    for (const method of ["start", "stop", "on"])
      r.callback("source." + method);
    for (const method of ["speak", "sendChat", "stopSpeaking"])
      r.callback("source." + method, true);
    format("source.format.");
  }
  if (r.object("stt")) {
    check("stt.kind", get("stt.kind"), (v) => v === "stt");
    r.callback("stt.open");
  }
  if (get("phraseHints") !== absent) list("phraseHints", "text");
  if (get("languageStrategy") !== absent && r.object("languageStrategy")) {
    const mode = get("languageStrategy.mode");
    check("languageStrategy.mode", mode, (x) =>
      ["fixed", "auto-detect", "allow-switching"].includes(x),
    );
    if (mode === "fixed") r.text("languageStrategy.primaryLanguage");
    else r.optionalText("languageStrategy.primaryLanguage");
    if (
      mode === "allow-switching" ||
      get("languageStrategy.secondaryLanguages") !== absent
    )
      list("languageStrategy.secondaryLanguages", "$self", true);
    if (get("languageStrategy.allowedLanguages") !== absent)
      list("languageStrategy.allowedLanguages", "$self", true);
  }
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "meeting diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspectMeeting);
  },
};
