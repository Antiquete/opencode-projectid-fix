import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Merge duplicate OpenCode projects that point at the same worktree.
//
// OpenCode derives a project id two different ways for the same folder:
//   sha1("directory:<realpath>")        when git-based resolution is skipped
//   sha1("git-remote:<host>/<path>")    when it succeeds (origin remote)
// Sessions are listed per project, so a folder that flips between the two
// modes makes older sessions disappear from the list. This folds every
// duplicate back into the most recently active project for that worktree
// and deletes the emptied duplicate rows.
//
// Usage as a CLI:
//   node consolidate.mjs [--dry-run] [--db PATH]
//
// The database defaults to $XDG_DATA_HOME/opencode/opencode.db, falling
// back to ~/.local/share/opencode/opencode.db. Requires node:sqlite in the
// runtime; `available` reports whether it is present.

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import("node:sqlite"));
} catch {
  // Built-in sqlite missing in this runtime; callers degrade gracefully.
}

export const available = Boolean(DatabaseSync);

// Tables carrying a project_id column (schema-checked at runtime too).
const PROJECT_SCOPED_TABLES = [
  "session_v2",
  "session",
  "permission",
  "automation",
  "artifact",
  "env_secret",
];
// Tables with (project_id, directory) uniqueness to dedupe against the target.
const DIRECTORY_TABLES = ["worktree", "project_directory"];

export function defaultDbPath() {
  const base = process.env.XDG_DATA_HOME || path.join(homedir(), ".local", "share");
  return path.join(base, "opencode", "opencode.db");
}

function hasColumn(db, table, column) {
  for (const row of db.prepare(`pragma table_info(${table})`).all()) {
    if (row.name === column) return true;
  }
  return false;
}

function realpathSafe(p) {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

export function consolidate(dbPath, { dryRun = false } = {}) {
  if (!available) throw new Error("node:sqlite unavailable in this runtime");
  const db = new DatabaseSync(dbPath);
  const lines = [];
  let moved = 0;
  try {
    db.exec("pragma busy_timeout=30000");
    // Match the server's behaviour so ON DELETE CASCADE fires on project removal.
    db.exec("pragma foreign_keys=ON");
    db.exec("BEGIN");

    const projects = db
      .prepare("select id, worktree, vcs, time_active, time_created from project where id <> 'global'")
      .all();

    const groups = new Map();
    for (const p of projects) {
      if (!p.worktree) continue;
      const key = realpathSafe(p.worktree);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push([p.id, p.worktree, p.vcs, p.time_active || 0, p.time_created || 0]);
    }

    const merged = [];
    for (const [, members] of [...groups.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      if (members.length < 2) continue;
      // Keep the most recently active project; fold the rest into it.
      members.sort((a, b) => a[3] - b[3] || a[4] - b[4]);
      const target = members[members.length - 1][0];
      for (const [dupId, dupWorktree, vcs] of members.slice(0, -1)) {
        for (const table of PROJECT_SCOPED_TABLES) {
          if (hasColumn(db, table, "project_id")) {
            const r = db.prepare(`update ${table} set project_id=? where project_id=?`).run(target, dupId);
            moved += Number(r.changes ?? 0);
          }
        }
        for (const table of DIRECTORY_TABLES) {
          const dirs = db.prepare(`select directory from ${table} where project_id=?`).all(dupId);
          for (const { directory } of dirs) {
            const clash = db
              .prepare(`select 1 from ${table} where project_id=? and directory=?`)
              .get(target, directory);
            if (clash) {
              db.prepare(`delete from ${table} where project_id=? and directory=?`).run(dupId, directory);
            } else {
              db.prepare(`update ${table} set project_id=? where project_id=? and directory=?`).run(target, dupId, directory);
            }
          }
        }
        merged.push(dupId);
        lines.push(`merge ${dupId.slice(0, 12)} (vcs=${vcs}) -> ${target.slice(0, 12)}  [${dupWorktree}]`);
      }
    }

    if (dryRun) {
      db.exec("ROLLBACK");
    } else {
      for (const dupId of merged) {
        // Children were re-pointed above; cascade only mops up stragglers.
        db.prepare("delete from project where id=?").run(dupId);
      }
      db.exec("COMMIT");
    }

    // Stay quiet when there is nothing to report (scheduled runs).
    if (dryRun || merged.length) {
      lines.push(
        `done${dryRun ? " (dry-run)" : ""}: ${merged.length} duplicate project(s) merged, ${moved} row(s) re-pointed`,
      );
    }
    return { merged, moved, lines };
  } finally {
    db.close();
  }
}

function main(argv) {
  if (!available) {
    console.error("node:sqlite unavailable in this runtime");
    return 2;
  }
  const dryRun = argv.includes("--dry-run");
  let dbPath = defaultDbPath();
  const i = argv.indexOf("--db");
  if (i >= 0) {
    if (i + 1 >= argv.length) {
      console.error("--db requires a path");
      return 1;
    }
    dbPath = argv[i + 1];
  }
  if (!existsSync(dbPath)) {
    console.error(`database not found: ${dbPath}`);
    return 1;
  }
  const res = consolidate(dbPath, { dryRun });
  for (const line of res.lines) console.log(line);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}