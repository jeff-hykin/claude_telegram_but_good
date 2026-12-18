// Jeff's standing code rules (no tuning constants, no timers, one-line comments, docs say how it is) checked on added lines; tests exempt.

const CODE_FILE = /\.(py|pyi|rs|js|mjs|ts|tsx|jsx|c|cc|cpp|h|hpp|go)$/
const TEST_FILE = /(^|\/)(tests?|__tests__)\/|(^|\/)test_[^/]*$|_test\.[a-z]+$|-test\.[a-z]+$|\.test\.[a-z]+$|\.spec\.[a-z]+$/

const CONSTANT_ASSIGNMENT = /^\s*(?:pub\s+)?(?:const|static|let|var|export\s+const)?\s*[A-Z][A-Z0-9_]{2,}\s*(?::\s*[\w<>&]+)?\s*=\s*-?\d[\d_]*(?:\.\d+)?(?:e-?\d+)?\s*(?:\*\s*[\d.]+\s*)*[;,]?\s*(?:#.*|\/\/.*)?$/
// version counters are identifiers, not tuning
const VERSION_NAME = /\b[A-Z_]*VERSION[A-Z_]*\s*(?::\s*\w+)?\s*=/
const TUNING_NAME = /\b\w*(timeout|interval|period|delay|grace|threshold|backoff|cooldown|deadline|max_age|min_age|_hz|_ms|_s|_sec|_secs|_seconds|tolerance|margin|budget)\w*\s*[:=]\s*-?\d*\.?\d+/i
const TIMER = /\b(time\.sleep|asyncio\.sleep|thread::sleep|sleep_for|sleep\(|setInterval\(|rx\.interval|ops\.interval|throttle\w*\(|debounce\w*\(|cooldown|rate_limit\w*\()/i
// CSS rules and declarations (in a <style> inside JS or Python) are layout, not tuning
const CSS_LINE = /^\s*[-.#:@\w[\]="*>+~,\s()]+\{[^{}]*\}\s*$|^\s*[a-z][a-z-]*\s*:\s*[^;{}]+;\s*$/
const COMMENT_LINE = /^\s*(#(?!!|\[)|\/\/|\/\*|\*(?!\/)|\*\/)/
const DOC_FILE = /\.(md|mdx|rst)$/i
const CHANGELOG_FILE = /(^|\/)(CHANGELOG|CHANGES|HISTORY|RELEASE_NOTES)[^/]*$/i
// docs that describe a change ("now uses", "no longer", "has been removed") instead of how it is
const CHANGE_WORDING = /\b(no longer (ships|exists|uses|runs|imports|needs|has|does|creates|registers|drops|works)|now (uses|lives|runs|takes|returns|reads|writes|defaults)|(is|are) now [a-z`]|(has|have) been (replaced|removed|renamed|moved|dropped|retired)|(down|up) from \d|used to (be|use|run|live|have)|formerly|the former|instead of the old|unlike before|before this (change|PR))\b/i
const DOCSTRING_OPEN = /^\s*(?:[rRbBuU]?)("""|''')(?![\s\S]*\1)/

export function addedLines(diff) {
    const added = []
    let file = null
    let lineNumber = 0
    for (const raw of String(diff ?? "").split("\n")) {
        if (raw.startsWith("+++ ")) {
            file = raw.startsWith("+++ b/") ? raw.slice(6) : null
            continue
        }
        const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw)
        if (hunk) {
            lineNumber = Number(hunk[1])
            continue
        }
        if (!file || raw.startsWith("---")) {
            continue
        }
        if (raw.startsWith("+")) {
            added.push({ file, line: lineNumber, text: raw.slice(1) })
            lineNumber++
        } else if (!raw.startsWith("-")) {
            lineNumber++
        }
    }
    return added
}

export function checkStandards(diff) {
    const added = addedLines(diff)
    const lines = added.filter((each) => CODE_FILE.test(each.file) && !TEST_FILE.test(each.file))
    const findings = []
    let commentRun = []
    const flushComments = () => {
        if (commentRun.length >= 2) {
            findings.push({ rule: "comments", file: commentRun[0].file, line: commentRun[0].line, text: `${commentRun.length}-line comment: ${commentRun[0].text.trim()}` })
        }
        commentRun = []
    }
    for (const each of lines) {
        const previous = commentRun.at(-1)
        const isComment = COMMENT_LINE.test(each.text)
        if (isComment && previous && (previous.file != each.file || previous.line + 1 != each.line)) {
            flushComments()
        }
        if (isComment) {
            commentRun.push(each)
            continue
        }
        flushComments()
        if (DOCSTRING_OPEN.test(each.text)) {
            findings.push({ rule: "comments", file: each.file, line: each.line, text: `multi-line docstring: ${each.text.trim()}` })
        }
        if (CSS_LINE.test(each.text)) {
            continue
        }
        const code = each.text.replace(/(#|\/\/).*$/, "")
        if ((CONSTANT_ASSIGNMENT.test(each.text) && !VERSION_NAME.test(each.text)) || TUNING_NAME.test(code)) {
            findings.push({ rule: "constants", file: each.file, line: each.line, text: each.text.trim() })
        } else if (TIMER.test(code)) {
            findings.push({ rule: "timers", file: each.file, line: each.line, text: each.text.trim() })
        }
    }
    flushComments()
    for (const each of added) {
        if (DOC_FILE.test(each.file) && !CHANGELOG_FILE.test(each.file) && !TEST_FILE.test(each.file) && CHANGE_WORDING.test(each.text)) {
            findings.push({ rule: "docs", file: each.file, line: each.line, text: each.text.trim() })
        }
    }
    return findings
}

const RULE_HELP = {
    constants: "hardcoded tuning number: derive it from an equation or an existing config value",
    timers: "timer/sleep/throttle: use events, or a busy check (busy → drop or cancel), not time",
    comments: "comment longer than one line: make it one line or delete it",
    docs: "the doc describes a change: say how it is now, without comparing to before (the commit message holds the history)",
}

export function standardsBlockText(findings) {
    const lines = ["Blocked by Jeff's standing code rules. These lines in your change break them:"]
    for (const finding of findings.slice(0, 15)) {
        lines.push(`- ${finding.file}:${finding.line} [${finding.rule}] ${finding.text.slice(0, 140)}`)
    }
    if (findings.length > 15) {
        lines.push(`- ...and ${findings.length - 15} more`)
    }
    lines.push("", ...[...new Set(findings.map((finding) => finding.rule))].map((rule) => `${rule}: ${RULE_HELP[rule]}`))
    lines.push("", "Fix them, then run the command again. If one truly can't be fixed (e.g. a vendor-specified rate), run the same command again unchanged, which lets an identical change through, and tell Jeff about it in one plain line in your final message.")
    return lines.join("\n")
}
