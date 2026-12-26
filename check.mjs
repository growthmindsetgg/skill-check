#!/usr/bin/env node
// Verishell skill check for GitHub Actions. For each GitHub entry in skills-lock.json it sends source, sourceType,
// skillPath and commit to POST https://verishell.dev/api/v1/check/batch, and writes one row per skill to the job
// summary. The job fails when a skill's verdict is in VERISHELL_FAIL_ON (FAIL always is). No dependencies; Node 18 or newer.
//
// Local folders, npm packages and other hosts stay here: they get a row that says they weren't sent. A private GitHub
// repository's entry is sent like any other, because the lock file doesn't say which are private.
// Verishell doesn't store the list (the call adds one entry to its public register, with no repo, path or commit).
// At most 50 skills and 8,192 bytes per run: the API refuses a bigger list, and this step fails with its message.
import { readFileSync, appendFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { platform } from "node:process";

/** Escapes a value for a GitHub workflow command line (::error::), so a newline in it cannot start another command. */
export const escapeCommand = (s) => String(s).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");

/** Verdicts that fail the job: FAIL always, plus the listed ones (upper-cased, known names only). */
export function failSet(list) {
  const known = new Set(["PASS", "WARN", "FAIL", "NOT_LISTED", "SCANNED_NOT_PUBLISHED", "SCANNED_NOT_PROVEN", "AMBIGUOUS", "UNKNOWN"]);
  const s = new Set(["FAIL"]);
  for (const v of String(list || "").split(",")) { const u = v.trim().toUpperCase(); if (known.has(u)) s.add(u); }
  return s;
}

/** What to send from a parsed lock file, and the names of the entries that stay here: { items, names, kept }. */
export function entries(lock) {
  const skills = lock && lock.skills;
  if (!skills || typeof skills !== "object" || Array.isArray(skills)) throw new Error("the lock file has no skills list");
  const items = [], names = [], kept = [];
  for (const [name, e] of Object.entries(skills)) {
    const source = e && typeof e.source === "string" ? e.source : "";
    if (source && (e.sourceType === "github" || (e.sourceType === "git" && /^(?:ssh:\/\/)?git@github\.com[:/]/i.test(source)))) {
      items.push({ source, sourceType: e.sourceType, skillPath: e.skillPath, commit: e.commit });
      names.push(name);
    } else kept.push(name);
  }
  return { items, names, kept };
}

/** A lock file's own name for a skill, plain enough for a table cell. */
const plain = (s) => String(s).replace(/[|<>[\]`]/g, " ").replace(/\s+/g, " ").slice(0, 100);

/** The summary table and the failing rows for a batch answer. names[i] is the lock file's name for item i; kept ones weren't sent. */
export function report(payload, fail, { names = [], kept = [] } = {}) {
  const rows = ["| Skill | Verdict | What it means |", "| --- | --- | --- |"];
  const failing = [];
  for (const r of payload.results || []) {
    const a = r.answer || {};
    const v = a.verdict || "ERROR";
    const who = a.skill && a.skill.id ? a.skill.id : names[r.index] ? plain(names[r.index]) : "item " + (r.index + 1);
    const meaning = String(a.meaning || r.message || "").replace(/\|/g, "/").replace(/\s+/g, " ").slice(0, 300);
    rows.push(`| ${String(who).replace(/\|/g, "/").replace(/\s+/g, " ")} | ${v} | ${meaning} |`);
    if (fail.has(v) || (!r.answer && fail.has("UNKNOWN"))) failing.push(`${who}: ${v}`);
  }
  for (const name of kept) {
    rows.push(`| ${plain(name)} | NOT SENT | Not from GitHub, so nothing was sent and it isn't checked. |`);
    if (fail.has("UNKNOWN")) failing.push(`${plain(name)}: NOT SENT`);
  }
  return { table: rows.join("\n"), failing };
}

async function main() {
  const file = resolve(process.env.VERISHELL_LOCKFILE || "skills-lock.json");
  const api = (process.env.VERISHELL_API || "https://verishell.dev").replace(/\/+$/, "");
  const fail = failSet(process.env.VERISHELL_FAIL_ON);
  if (!existsSync(file)) { console.log(`No ${file}: nothing to check.`); return 0; }
  const { items, names, kept } = entries(JSON.parse(readFileSync(file, "utf8")));
  let payload = { results: [] };
  if (items.length) {
    const res = await fetch(api + "/api/v1/check/batch", { method: "POST", headers: { "content-type": "application/json", "user-agent": "verishell-github-action/1" }, body: JSON.stringify({ items }), signal: AbortSignal.timeout(20000) });
    payload = await res.json().catch(() => ({}));
    if (!res.ok) { console.log("::error::" + escapeCommand(`Verishell answered ${res.status}: ${payload.message || payload.error || "no message"}`)); return 1; }
    if (!Array.isArray(payload.results) || payload.results.length !== items.length) { console.log("::error::Verishell's answer doesn't cover every skill in the list."); return 1; }
  }
  const { table, failing } = report(payload, fail, { names, kept });
  const summary = `## Verishell skill check\n\n${table}\n\nEach verdict covers only the commit that was scanned. Details: ${api}/catalogue/\n`;
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  console.log(summary);
  for (const f of failing) console.log("::error::" + escapeCommand(f));
  return failing.length ? 1 : 0;
}

const same = (a, b) => (platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
if (process.argv[1] && same(resolve(process.argv[1]), fileURLToPath(import.meta.url))) {
  main().then((code) => process.exit(code), (e) => { console.log("::error::" + escapeCommand(`Verishell check didn't run: ${e.message}`)); process.exit(1); });
}
