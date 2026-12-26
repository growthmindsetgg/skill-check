#!/usr/bin/env node
// Verishell skill check for GitHub Actions. For each GitHub entry in skills-lock.json it sends the repository as
// owner/name (never the address, which can hold a password), skillPath and commit to
// POST https://verishell.dev/api/v1/check/batch, and writes one row per skill to the job summary. The job fails when a
// skill's verdict is in VERISHELL_FAIL_ON (FAIL always is). No dependencies; Node 18 or newer.
//
// Local folders, npm packages and other hosts stay here: they get a row that says they weren't sent. A private GitHub
// repository's entry is sent like any other, because the lock file doesn't say which are private. A commit that can't
// be read isn't sent, and neither is anything in an address but the repository and the folder: such an entry never shows
// PASS, and its other results count as usual. A skillPath that can't be sent goes as "?". A skill with no answer of its
// own, or an answer this file doesn't know, shows as NOT CHECKED. An answer without one row per skill fails the job.
// Verishell doesn't store the list (the call adds one entry to its public register, with no repo, path or commit).
// At most 50 skills and 8,192 bytes per run: the API refuses a bigger list, and this step fails with its message.
import { readFileSync, appendFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { platform } from "node:process";

/** Escapes a value for a GitHub workflow command line (::error::), so a newline in it cannot start another command. */
export const escapeCommand = (s) => String(s).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");

/** The answers in the README's table. Anything else shows as NOT CHECKED. */
export const VERDICTS = ["PASS", "WARN", "FAIL", "UNKNOWN", "AMBIGUOUS", "SCANNED_NOT_PUBLISHED", "NOT_LISTED"];

/** Verdicts that fail the job: FAIL always, plus the listed ones (upper-cased, known names only). UNKNOWN covers NOT CHECKED and NOT SENT too. */
export function failSet(list) {
  const s = new Set(["FAIL"]);
  for (const v of String(list || "").split(",")) { const u = v.trim().toUpperCase(); if (VERDICTS.includes(u)) s.add(u); }
  return s;
}

/**
 * owner/name, or a github.com or git@github.com address, read as Verishell reads one: { repo, host, folder, more }, or
 * null for anything else. Whatever stands before an @ is left behind. folder comes from a /tree/<ref>/<folder> address.
 * more: it holds something this Action doesn't send, like /tree/main or ?x=1.
 */
function address(source) {
  const s = typeof source === "string" ? source.trim() : "";
  if (s.length > 500) return null;
  const [before, host] = /^(?:(?:https?|ssh|git):\/\/)?(?:(?:[^\s/@]*@)?(?:www\.)?(github\.com[:/])|(?:www\.)?)/i.exec(s), rest = s.slice(before.length);
  const [owner = "", last = "", kind = "", , ...path] = rest.split(/[?#]/)[0].split("/").filter(Boolean), name = last.replace(/\.git$/i, "");
  if (!host && /@[^/]*\.[a-z]/i.test(rest)) return null; // a host after an @: what stands before it can be sign-in details
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(owner) || !/^[A-Za-z0-9._-]{1,100}$/.test(name) || /^\.\.?$/.test(name)) return null;
  const repo = owner + "/" + (/\.git$/i.test(name) ? last : name); // Verishell cuts one .git too, so x.git.git goes whole
  return { repo, host: Boolean(host), folder: /^(?:tree|blob)$/i.test(kind) ? path.join("/") : "", more: rest.replace(/\/$/, "").replace(/\.git$/i, "") !== repo };
}

/**
 * What to send from a parsed lock file: { items, names, kept, partial }. kept names the entries that stay here. partial
 * holds the index of each item sent without a commit or a piece of address it gives.
 */
export function entries(lock) {
  const skills = lock && lock.skills;
  if (!skills || typeof skills !== "object" || Array.isArray(skills)) throw new Error("the lock file has no skills list");
  const items = [], names = [], kept = [], partial = [];
  for (const [name, e] of Object.entries(skills)) {
    const at = e ? address(e.source) : null;
    // A "git" source has to say github.com itself: a bare a/b there can be a folder.
    if (!at || !(e.sourceType === "github" || (e.sourceType === "git" && at.host))) { kept.push(name); continue; }
    const own = typeof e.skillPath === "string" ? e.skillPath.trim() : "", folder = own && own.length <= 300 ? own : at.folder;
    // A folder that can't be sent is asked about as "?", which no listed repository has, so the answer is NOT_LISTED.
    const path = !folder ? {} : { skillPath: /^[^\u0000-\u001f\u007f]{1,300}$/.test(folder) && !folder.includes("://") ? folder : "?" };
    const given = e.commit !== undefined && e.commit !== null, commit = typeof e.commit === "string" && /^[0-9a-f]{7,40}$/i.test(e.commit.trim()) ? { commit: e.commit.trim() } : {};
    if (at.more || (given && !commit.commit)) partial.push(items.length);
    items.push({ source: at.repo, sourceType: "github", ...path, ...commit });
    names.push(name);
  }
  return { items, names, kept, partial };
}

/** Text for one table cell or one error line. */
const cell = (s, max = 100) => String(s).replace(/\|/g, "/").replace(/[<>[\]`]/g, " ").replace(/\s+/g, " ").slice(0, max);

/**
 * The summary table, the failing rows, and whether the answer had exactly one row for each skill. names[i] is the lock
 * file's name for item i: each gets one row under that name, whatever the answer holds. kept ones weren't sent. partial
 * ones weren't sent in full, so the answer can be for another commit: it never shows PASS, fails the job where that
 * answer would, and fails it for UNKNOWN too.
 */
export function report(payload, fail, names, kept = [], partial = []) {
  const results = payload && Array.isArray(payload.results) ? payload.results.filter((r) => r && typeof r === "object") : [];
  const rows = ["| Skill | Verdict | What it means |", "| --- | --- | --- |"];
  const failing = [];
  const add = (name, v, meaning, strict = true, answered = v) => {
    rows.push(`| ${cell(name)} | ${v} | ${cell(meaning, 300)} |`);
    if (fail.has(answered) || (strict && fail.has("UNKNOWN"))) failing.push(`${cell(name)}: ${v}`);
  };
  let complete = results.length === names.length;
  names.forEach((name, i) => {
    const own = results.filter((r) => r.index === i);
    if (own.length !== 1) complete = false;
    const r = own.find((x) => x.answer && x.answer.verdict === "FAIL") || (own.length === 1 ? own[0] : null);
    const v = r && r.answer && VERDICTS.includes(r.answer.verdict) ? r.answer.verdict : null, part = partial.includes(i);
    if (v === "PASS" && part) add(name, "NOT CHECKED", "The commit or address in its entry can't be read in full, so no pass is shown. Treat it as unchecked.", true, v);
    else if (v) add(name, v, r.answer.meaning || "", part);
    else add(name, "NOT CHECKED", (r && !r.answer && r.message) || "Verishell gave no answer for this skill, or one this Action doesn't know. Treat it as unchecked.");
  });
  for (const name of kept) add(name, "NOT SENT", "Its entry names no GitHub repository, so nothing was sent and it isn't checked.");
  return { table: rows.join("\n"), failing, complete };
}

async function main() {
  const file = resolve(process.env.VERISHELL_LOCKFILE || "skills-lock.json");
  const api = (process.env.VERISHELL_API || "https://verishell.dev").replace(/\/+$/, "");
  const fail = failSet(process.env.VERISHELL_FAIL_ON);
  if (!existsSync(file)) { console.log(`No ${file}: nothing to check.`); return 0; }
  const { items, names, kept, partial } = entries(JSON.parse(readFileSync(file, "utf8")));
  let payload = { results: [] };
  if (items.length) {
    const res = await fetch(api + "/api/v1/check/batch", { method: "POST", headers: { "content-type": "application/json", "user-agent": "verishell-github-action/1" }, body: JSON.stringify({ items }), signal: AbortSignal.timeout(20000) });
    payload = (await res.json().catch(() => null)) || {};
    if (!res.ok) { console.log("::error::" + escapeCommand(`Verishell answered ${res.status}: ${payload.message || payload.error || "no message"}`)); return 1; }
  }
  const { table, failing, complete } = report(payload, fail, names, kept, partial);
  const summary = `## Verishell skill check\n\n${table}\n\nEach verdict covers only the commit that was scanned. Details: ${api}/catalogue/\n`;
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  console.log(summary);
  for (const f of failing) console.log("::error::" + escapeCommand(f));
  if (!complete) console.log("::error::Verishell's answer doesn't have one row for each skill that was sent.");
  return failing.length || !complete ? 1 : 0;
}

const same = (a, b) => (platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
if (process.argv[1] && same(resolve(process.argv[1]), fileURLToPath(import.meta.url))) {
  main().then((code) => process.exit(code), (e) => { console.log("::error::" + escapeCommand(`Verishell check didn't run: ${e.message}`)); process.exit(1); });
}
