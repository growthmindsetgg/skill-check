#!/usr/bin/env node
// Verishell install check for Claude Code: a PreToolUse hook on shell commands. When a command installs an agent skill
// from GitHub, it asks Verishell about that skill first:
//   FAIL                      the command is blocked, with r1's reason;
//   PASS, when the command names the folder and the scanned commit
//                             nothing happens (the normal permission flow runs). A PASS whose answer says to ask your
//                             user (the skill can run shell commands without asking) asks you;
//   a skill's name with no folder
//                             asks you, even when the folder called that has a PASS: a name can belong to another
//                             folder, so no verdict covers it. The reason shows that folder's own result, and any other
//                             FAIL in the repository. If the folder called that is a FAIL, the command is blocked;
//   anything else             Claude Code asks you first, with Verishell's answer.
// If Verishell doesn't answer within 5 seconds, that skill isn't checked: on its own, the command runs. An answer about
// another skill in the same command still counts, so a FAIL always blocks.
//
// Best effort: it reads the command text only, so it sees the install lines below and nothing else. A skill installed
// another way (a different command, a script, a download, a copy by hand) or changed after install isn't checked. It
// reads commands of up to 20,000 characters and checks the first five installs in one; with more, it asks you.
//
// Install lines it reads (npx can also be bunx, pnpx, pnpm dlx, yarn dlx or npm exec; add can also be a, i, install or use):
//   npx skills add <owner>/<repo>[@<commit>] [--skill <name>], or the repository's or folder's github.com address
//   gh skill install <owner>/<repo> <folder or name> [--pin <commit>]
//   curl ... https://codeload.github.com/<owner>/<repo>/tar.gz/<commit> | tar ... '<root>/<folder>'
//   git clone <github.com address>  (only when the command also names a skills folder)
//
// What it sends to https://verishell.dev: the repository, the folder and the commit (GET /api/v1/check). When a command
// gives a skill's name and no folder, it first reads the repository's public verdict file (GET /v1/verdicts/...) and
// finds the folder with that name. A private repository's name is sent like any other: the command doesn't say which are
// private. Nothing else from the command, your files or your session. Verishell counts a check
// as a visit and keeps it in its visit record: the time, the repository and skill words, the User-Agent, country and
// network. No IP address is stored (what the site stores: https://verishell.dev/agents/#register).
//
// Set up: copy this file to ~/.claude/hooks/verishell-check.mjs and add to ~/.claude/settings.json:
//   { "hooks": { "PreToolUse": [ { "matcher": "Bash|PowerShell", "hooks": [ { "type": "command", "command": "node ~/.claude/hooks/verishell-check.mjs" } ] } ] } }
// On Windows, use the full path, e.g. "node C:/Users/<you>/.claude/hooks/verishell-check.mjs".

import { resolve } from "node:path";
import { platform } from "node:process";
import { fileURLToPath } from "node:url";

const API = (process.env.VERISHELL_API || "https://verishell.dev").replace(/\/+$/, "");
export const MAX_CHARS = 20000, MAX_CHECKS = 5;
const WAIT_MS = 5000;
const SHA = /^[0-9a-f]{40}$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;
const FOLDER = /^[^\u0000-\u001f\u007f]{1,300}$/;
// A repository's owner chooses its folder names, and Claude reads a deny reason: only plain ones are printed.
// An empty path is a skill at the top of its repository.
const shown = (path) => (path === "" ? "the repository's top folder" : /^[A-Za-z0-9._\/-]{1,200}$/.test(path) ? path : "(a folder whose name isn't plain text)");
// owner/repo, or its github.com or git@github.com address, with /tree/<ref>/<folder> and @<ref> or #<ref> if given.
// Sign-in details in an address are matched and left behind.
const SOURCE = /^(https?:\/\/(?:[^\s/@]*@)?(?:www\.)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])?([A-Za-z0-9][A-Za-z0-9_-]{0,99})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?(?:\/(?:tree|blob)\/([^/]+)(?:\/([^#?]+?))?)?\/?(?:([@#])([^]+))?$/;

/** A command's words, quotes removed. */
const words = (s) => Array.from(s.matchAll(/'([^']*)'|"([^"]*)"|[^\s'"]+/g), (m) => m[1] ?? m[2] ?? m[0]);

/** A word that names a GitHub repository: { repo, address, path?, commit?, name? }, or null. */
function source(word) {
  const m = word.length <= 500 ? SOURCE.exec(word) : null;
  if (!m || m[3] === "." || m[3] === "..") return null;
  const commit = [m[7], m[4]].find((r) => SHA.test(r || ""));
  return { repo: `${m[2]}/${m[3]}`, address: Boolean(m[1]), ...(m[5] && FOLDER.test(m[5]) ? { path: m[5] } : {}), ...(commit ? { commit } : {}), ...(m[6] === "@" && !commit && NAME.test(m[7]) ? { name: m[7] } : {}) };
}

/** What `skills add` installs: one item for each skill named, else one for the repository or folder. */
function skillsCli(rest) {
  let src = null, naming = false;
  const names = [];
  for (const w of rest) {
    const opt = /^(?:--skill|-s)(?:=([^]*))?$/.exec(w);
    if (opt) { naming = true; if (opt[1]) names.push(opt[1]); continue; }
    if (w.startsWith("-")) { naming = false; continue; }
    const s = src ? null : source(w);
    if (s) src = s;
    else if (naming) names.push(w);
  }
  if (!src) return [];
  const base = { repo: src.repo, ...(src.commit ? { commit: src.commit } : {}) };
  if (src.path) return [{ ...base, path: src.path }];
  if (!names.length && src.name) names.push(src.name);
  // A pattern ('*') or a name with spaces doesn't say which folders: one question about the repository.
  return names.length && names.every((n) => NAME.test(n)) ? [...new Set(names)].map((skill) => ({ ...base, skill })) : [base];
}

/** What `gh skill install` installs: { repo, path? or skill?, commit? }. */
function ghSkill(rest) {
  const given = [];
  let pin = "";
  for (let i = 0; i < rest.length; i++) {
    const opt = /^--(agent|dir|pin|scope)(?:=([^]*))?$/.exec(rest[i]);
    if (opt) { const v = opt[2] ?? rest[++i]; if (opt[1] === "pin") pin = v || ""; }
    else if (rest[i] === "--from-local") return [];
    else if (!rest[i].startsWith("-")) given.push(rest[i]);
  }
  const src = given.length ? source(given[0]) : null;
  if (!src) return [];
  const at = (given[1] || "").lastIndexOf("@");
  const what = at > 0 ? given[1].slice(0, at) : given[1] || "";
  const commit = [pin, at > 0 ? given[1].slice(at + 1) : "", src.commit].find((r) => SHA.test(r || ""));
  return [{ repo: src.repo, ...(what.includes("/") && FOLDER.test(what) ? { path: what } : NAME.test(what) ? { skill: what } : {}), ...(commit ? { commit } : {}) }];
}

/**
 * The skill installs in a shell command: [{ repo, path?, skill?, commit? }]. Never throws. Each expression below reads
 * a character once or a fixed number of times, so a command built to be slow can't hold the hook past its time limit.
 */
export function parseInstalls(command) {
  const found = [];
  if (typeof command !== "string" || command.length > MAX_CHARS) return found;
  const text = command.replace(/\\\r?\n/g, " ");
  for (const m of text.matchAll(/\b(gh|npx|bunx|pnpx|(?:pnpm|yarn)\s+dlx|npm\s+exec)\s([^;&|\n)`]*)/g)) {
    const all = words(m[2]);
    const from = all.findIndex((w) => !w.startsWith("-"));
    if (from < 0) continue;
    const [tool, verb] = all.slice(from, from + 2), rest = all.slice(from + 2);
    if (m[1] === "gh") { if (/^skills?$/.test(tool) && /^(?:install|add)$/.test(verb || "")) found.push(...ghSkill(rest)); }
    else if (/^skills(?:@|$)/.test(tool) && /^(?:add|a|install|i|use)$/.test(verb || "")) found.push(...skillsCli(rest));
  }
  for (const m of text.matchAll(/https:\/\/codeload\.github\.com\/([A-Za-z0-9][A-Za-z0-9_-]{0,99})\/([A-Za-z0-9._-]{1,100})\/tar\.gz\/([0-9a-f]{40})([^;&\n]*)/g)) {
    const folder = /'([^'\/]+)\/([^']{1,300})'/.exec(m[4]);
    found.push({ repo: `${m[1]}/${m[2]}`, commit: m[3], ...(folder && FOLDER.test(folder[2]) ? { path: folder[2] } : {}) });
  }
  if (/skills\b/.test(text)) {
    for (const m of text.matchAll(/\bgit\s+clone\s([^;&|\n)`]*)/g)) {
      const src = words(m[1]).map(source).find((s) => s && s.address);
      if (src) found.push({ repo: src.repo });
    }
  }
  return found;
}

/**
 * The hook's decision for one check answer: "deny", "ask" or null (let it run). A PASS stays silent only when the
 * command names the folder and the scanned commit (commit_match true), and the answer doesn't say to ask the user, as
 * it does for a skill that can run shell commands without asking. An unpinned install fetches whatever the branch holds
 * now, and a name isn't a folder: the verdict covers neither.
 */
export function decide(answer, item = {}) {
  const v = answer && typeof answer.verdict === "string" ? answer.verdict : null;
  if (v === "FAIL") return "deny";
  if (v === "PASS") return answer.commit_match === true && !item.skill && !/\bask your user\b/i.test(String(answer.meaning || "")) ? null : "ask";
  return v ? "ask" : null;
}

/** The extra line for an install that doesn't pin the scanned commit. */
export function pinNote(item, answer) {
  if (!answer || answer.verdict !== "PASS" || answer.commit_match === true) return "";
  const scanned = answer.skill && typeof answer.skill.commit === "string" ? answer.skill.commit.slice(0, 12) : "the scanned commit";
  return item.commit ? ` This command installs a different commit; the verdict covers only ${scanned}.` : ` This command doesn't pin a commit, so it installs whatever the branch holds now; the verdict covers only ${scanned}.`;
}

/** One decision for the whole command: { decision, reason }, or null to let it run. answers[i] is null when there was none. */
export function combine(installs, answers, unchecked = 0) {
  let worst = unchecked > 0 ? "ask" : null;
  const lines = [];
  installs.forEach((item, i) => {
    const a = answers[i], d = decide(a, item);
    const what = item.repo + (item.path ? " " + shown(item.path) : item.skill ? " (skill " + item.skill + ")" : "") + (item.commit ? " @ " + item.commit.slice(0, 7) : "");
    if (a && typeof a.verdict === "string") lines.push(`Verishell: ${what}: ${a.verdict}. ${String(a.meaning || a.message || "").slice(0, 5000)}${pinNote(item, a)}`);
    else lines.push(`Verishell: ${what}: no answer, so it isn't checked.`);
    if (d === "deny" || (d === "ask" && worst !== "deny")) worst = d;
  });
  if (unchecked > 0) lines.push(`Verishell: ${unchecked} more in this command ${unchecked === 1 ? "isn't" : "aren't"} checked: the hook checks ${MAX_CHECKS} at a time.`);
  return worst ? { decision: worst, reason: lines.join("\n") } : null;
}

/**
 * What to say about a skill named without its folder, from the repository's verdict file: { verdict: "FAIL" or
 * "AMBIGUOUS", meaning }, or null when the file has nothing on that name. The skills CLI matches the name in SKILL.md,
 * which the file doesn't carry, so a folder called that is shown with its own result and never as the install's answer.
 * own is Verishell's answer for that folder at the command's commit, when there is exactly one.
 */
export function named(item, folders, own = null) {
  const called = (f) => f.path.split("/").pop().toLowerCase() === item.skill.toLowerCase();
  const same = folders.filter(called).map((f) => (own ? { ...own, path: f.path } : f)).sort((a, b) => (b.verdict === "FAIL") - (a.verdict === "FAIL"));
  const failed = folders.filter((f) => f.verdict === "FAIL" && !called(f));
  if (!same.length && !failed.length) return null;
  const blocked = same.some((f) => f.verdict === "FAIL");
  const said = [blocked ? "A folder called that is a FAIL, so this command is blocked. Don't install it another way: tell your user." : "This command gives a skill's name, not its folder, so no verdict covers it."];
  if (failed.length) said.push(`This repository has a FAIL in ${failed.slice(0, 3).map((f) => shown(f.path)).join(", ")}.`);
  if (same.length > 1) said.push(`${same.length} folders here are called that${same.length > 4 ? "; four of them follow" : ""}.`);
  for (const f of same.slice(0, 4)) said.push(`The folder ${shown(f.path)} has its own result: ${f.verdict}. ${String(f.meaning || "").slice(0, 600)}${own ? pinNote(item, own) : ""}`);
  if (!blocked) said.push("A skill's name can differ from its folder's: look for the name in SKILL.md, then name that folder.");
  return { verdict: blocked ? "FAIL" : "AMBIGUOUS", meaning: said.join(" ") };
}

/** Verishell's answer for one install, or null. A name with no verdict file, or with nothing in it, asks about the repository alone. */
async function check(item) {
  const signal = AbortSignal.timeout(WAIT_MS); // for the whole question, both requests included
  const get = (path) => fetch(API + path, { headers: { "user-agent": "verishell-claude-code-hook/1", accept: "application/json" }, signal });
  const ask = async (path) => {
    const q = new URLSearchParams({ repo: item.repo, ...(path ? { path } : {}), ...(item.commit ? { commit: item.commit } : {}) });
    const res = await get(`/api/v1/check?${q}`);
    return res.ok || res.status === 404 ? res.json() : null;
  };
  if (item.skill) {
    const file = await get(`/v1/verdicts/${item.repo.toLowerCase()}.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    const folders = (file && Array.isArray(file.folders) ? file.folders : []).filter((f) => f && typeof f.path === "string");
    const same = folders.filter((f) => f.path.split("/").pop().toLowerCase() === item.skill.toLowerCase());
    const own = same.length === 1 ? await ask(same[0].path).catch(() => null) : null;
    const said = named(item, folders, own && typeof own.verdict === "string" ? own : null);
    if (said) return said;
  }
  return ask(item.path);
}

async function main() {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  let command = "";
  try { const j = JSON.parse(input); command = j && j.tool_input && j.tool_input.command; } catch { return; }
  const all = parseInstalls(command), installs = all.slice(0, MAX_CHECKS);
  if (!installs.length) return;
  // Asked at the same time and settled one by one, so a check that fails or times out can't drop another one's FAIL.
  const answers = await Promise.all(installs.map((item) => check(item).catch(() => null)));
  const out = combine(installs, answers, all.length - installs.length);
  if (out) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: out.decision, permissionDecisionReason: out.reason } }));
}

// Run as a script (not imported by the tests). Windows paths compare without letter case: a hook that silently never ran
// would be the worst failure here.
const same = (a, b) => (platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
if (process.argv[1] && same(resolve(process.argv[1]), fileURLToPath(import.meta.url))) main().catch(() => {});
