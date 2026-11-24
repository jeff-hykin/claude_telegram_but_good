// ---------------------------------------------------------------------------
// lib/standards-gate.js — runs inside the PreToolUse hook for Bash `git commit`
// and `git push`. Diffs what the command would commit or push, checks it
// against Jeff's standing code rules (lib/pure/standards.js), and returns a
// deny reason the first time a given diff breaks them. Running the same
// command again on an unchanged diff goes through, so a rule that truly
// can't be met never wedges the agent. Settings: $CBG_DIR/guards/standards.json
// ---------------------------------------------------------------------------

import { versionedImport } from "./version.js"

const { paths } = await versionedImport("./paths.js", import.meta)
const { dbg } = await versionedImport("./logging.js", import.meta)
const { checkStandards, standardsBlockText } = await versionedImport("./pure/standards.js", import.meta)

const GIT_ACTION = /(?:^|[;&|]\s*|\s)git\s+(?:-C\s+(\S+)\s+)?(commit|push)\b/

function readJson(path, fallback) {
    try {
        return JSON.parse(Deno.readTextFileSync(path))
    } catch (e) {
        if (!(e instanceof Deno.errors.NotFound)) {
            dbg("STANDARDS", `unreadable ${path}:`, e)
        }
        return fallback
    }
}

function git(cwd, args) {
    const output = new Deno.Command("git", { args, cwd, stdout: "piped", stderr: "null" }).outputSync()
    return output.code == 0 ? new TextDecoder().decode(output.stdout) : null
}

/** The directory a command's git runs in: `git -C dir`, else a leading `cd dir &&`, else the session cwd. */
function commandDir(command, cwd, gitDashC) {
    const resolve = (dir) => dir.replace(/^["']|["']$/g, "").replace(/^~(?=\/|$)/, Deno.env.get("HOME") ?? "~")
    if (gitDashC) {
        const dir = resolve(gitDashC)
        return dir.startsWith("/") ? dir : `${cwd}/${dir}`
    }
    const leadingCd = /^\s*cd\s+(\S+)\s*&&/.exec(command)
    if (leadingCd) {
        const dir = resolve(leadingCd[1])
        return dir.startsWith("/") ? dir : `${cwd}/${dir}`
    }
    return cwd
}

function diffFor(action, command, dir) {
    if (action == "commit") {
        // -a/--all commits tracked changes that aren't staged yet
        return /\s-(?:[a-zA-Z]*a[a-zA-Z]*)\b|--all\b/.test(command) ? git(dir, ["diff", "HEAD", "-U0"]) : git(dir, ["diff", "--cached", "-U0"])
    }
    const upstream = git(dir, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])?.trim()
    const base = upstream || ["origin/main", "origin/master", "origin/dev"].find((ref) => git(dir, ["rev-parse", "--verify", "-q", ref]) != null)
    return base ? git(dir, ["diff", `${base}...HEAD`, "-U0"]) : null
}

async function hashText(text) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
    return [...new Uint8Array(digest)].slice(0, 12).map((byte) => byte.toString(16).padStart(2, "0")).join("")
}

/**
 * @param {{ command: string, cwd: string, sessionId?: string }} call
 * @returns {Promise<string|null>} deny reason, or null to let the command run
 */
export async function standardsGate({ command, cwd, sessionId }) {
    const match = GIT_ACTION.exec(command ?? "")
    if (!match || !cwd) {
        return null
    }
    const guardsDir = `${paths.CBG_DIR}/guards`
    const config = readJson(`${guardsDir}/standards.json`, null)
    if (!config?.enabled) {
        return null
    }
    const dir = commandDir(command, cwd, match[1])
    const repoRoot = git(dir, ["rev-parse", "--show-toplevel"])?.trim()
    if (!repoRoot || (config.repos?.length && !config.repos.some((pattern) => repoRoot.includes(pattern)))) {
        return null
    }
    const diff = diffFor(match[2], command, dir)
    if (!diff) {
        return null
    }
    const findings = checkStandards(diff)
    // a finding is shown once: the next attempt (fixed or not) and later pushes of the same branch skip it
    const statePath = `${guardsDir}/standards_seen.json`
    const seen = readJson(statePath, {})
    const keyOf = (finding) => `${repoRoot}:${finding.file}:${finding.text}`
    const log = (event, count) => {
        const entry = { ts: Date.now(), guard: "standards", event, action: match[2], repo: repoRoot, sessionId: sessionId ?? null, rules: [...new Set(findings.map((finding) => finding.rule))], findings: count }
        try {
            Deno.writeTextFileSync(`${paths.STATE_DIR}/cold-storage/guards.jsonl`, JSON.stringify(entry) + "\n", { append: true })
        } catch (e) {
            dbg("STANDARDS", "could not log guard event:", e)
        }
    }
    const fresh = findings.filter((finding) => !seen[keyOf(finding)])
    if (!fresh.length) {
        if (findings.length) {
            log("overridden", findings.length)
        }
        return null
    }
    for (const finding of fresh) {
        seen[keyOf(finding)] = Date.now()
    }
    const kept = Object.fromEntries(Object.entries(seen).sort((a, b) => b[1] - a[1]).slice(0, 5000))
    try {
        Deno.writeTextFileSync(statePath, JSON.stringify(kept))
    } catch (e) {
        dbg("STANDARDS", "could not save seen findings:", e)
    }
    log("blocked", fresh.length)
    return standardsBlockText(fresh)
}
