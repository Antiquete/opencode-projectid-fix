import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Keep OpenCode projects consolidated.
//
// OpenCode ids projects two ways for the same folder:
//   sha1("directory:<path>")          when git resolution is skipped
//   sha1("git-remote:<host>/<repo>")  when it succeeds
// Sessions are scoped per project, so a split hides older sessions from the
// list. The merge ships with this plugin (consolidate.mjs, node:sqlite, no
// external deps) and folds duplicates into the most recently active
// project; the last run report lands beside it (last-run.json). This plugin
// runs the merge when the service starts, and whenever the bus reports
// something that can change project assignment (new sessions, resolved
// worktrees, vcs/project updates), debounced so bursts collapse into one
// run. Replaces the old "Consolidate opencode projects" automation job.

const HERE = fileURLToPath(new URL(".", import.meta.url));
const STATE_PATH = HERE + "last-run.json";
const DEBOUNCE_MS = 2_000;
const TRIGGER_TYPES = [
  "session.created",
  "project.updated",
  "worktree.resolved",
  "worktree.ready",
  "vcs.branch.updated",
];
const TRIGGER_SET = new Set(TRIGGER_TYPES);

let inFlight = false;
let timer = null;
let sqliteMissing = false;

function log(msg) {
  console.error("[opencode-projectid-fix] " + msg);
}

function stamp(report) {
  try {
    writeFileSync(STATE_PATH, JSON.stringify(report, null, 2));
  } catch {}
}

async function consolidate() {
  if (inFlight || sqliteMissing) return;
  inFlight = true;
  const at = new Date().toISOString();
  try {
    const mod = await import("./consolidate.mjs");
    if (!mod.available) {
      sqliteMissing = true;
      stamp({ at, exit: "skipped", detail: "node:sqlite unavailable in this runtime; consolidation disabled" });
      log("node:sqlite unavailable; consolidation disabled");
      return;
    }
    const res = await mod.consolidate(mod.defaultDbPath());
    stamp({ at, exit: "ok", detail: res.lines.join("\n") });
    for (const line of res.lines) log(line);
  } catch (e) {
    stamp({ at, exit: "error", detail: String(e?.message ?? e) });
    log("run failed: " + String(e?.message ?? e));
  } finally {
    inFlight = false;
  }
}

function schedule(reason) {
  log("trigger: " + reason);
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void consolidate();
  }, DEBOUNCE_MS);
}

export default {
  id: "opencode-projectid-fix",
  setup(ctx) {
    log("plugin loaded");
    void consolidate();

    // Subscribe once per trigger type. Today's runtime delivers every bus
    // type through each subscription regardless of the argument, so the
    // duplicates collapse in the debounce; if a future runtime filters by
    // type, each stream still gets its own type.
    for (const type of TRIGGER_TYPES) {
      void (async () => {
        try {
          const stream = ctx?.event?.subscribe?.(type);
          if (!stream || typeof stream[Symbol.asyncIterator] !== "function") {
            log("no event stream for " + type);
            return;
          }
          for await (const ev of stream) {
            if (TRIGGER_SET.has(ev?.type)) schedule(ev.type);
          }
        } catch (e) {
          log("subscription ended (" + type + "): " + (e?.message ?? e));
        }
      })();
    }
  },
};