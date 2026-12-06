// A reply that says it pushed or names a PR must carry the GitHub link; Jeff asks for it every time.

const PUSH_OR_PR = /(\bpushed\b|\bforce-pushed\b|\bopened (a |the )?(draft )?PRs?\b|\bPRs? (is |are )?(up|open|opened|updated|ready)\b|(\bPRs?\b|\bpull\b)[^.\n]{0,12}#\d{3,}|#\d{3,}\s+`?[\w.-]+\/[\w\/.-]+)/i
const NOT_PUSHED = /\b(not (yet )?pushed|(aren|isn|wasn|haven|hasn)'?t (been |yet )?pushed|didn'?t push|won'?t push|nothing (is |was |has been |gets |will be )?(yet )?pushed|holding off on push|(gets?|will be|'ll be|to be) pushed (unless|once|after|when|if|until)\b|\bas (each|every|the|it|they)\b[\w ]{0,20}\b(is|are|gets?) pushed\b|\bcan be pushed\b|\b(when|once|after|until|before)\b[\w' ]{0,30}\b(is|are|'s|gets?|been) pushed\b|\bpushed and pulled\b|\bneither (is|are|was|were|got) pushed\b|\bnever (been |got |gets )?pushed\b|\bif\b[\w' ]{0,30}\b(got|was|were|is|are) pushed\b)/i
// "a PR link is coming once tests pass": Jeff wants the (draft) PR link before tests pass, not after
const LINK_AFTER_TESTS = /\b(PR|pull request)s?\b[^.\n]{0,40}\b(once|after|when|until)\b[^.\n]{0,40}\b(tests? (pass|are green|finish)|builds?|CI (passes|is green|goes green|finishes))\b|\b(once|after|when)\b[^.\n]{0,40}\b(tests? (pass|are green|finish)|builds?|CI (passes|is green|goes green|finishes))\b[^.\n]{0,40}\b(open|send|post)\b[^.\n]{0,20}\bPRs?\b/i
const GITHUB_LINK = /https?:\/\/(www\.)?github\.com\/\S+\/(pull|commit|tree|compare)\/\S+/i

export function isMissingPrLink(text) {
    const body = String(text ?? "")
    return ((PUSH_OR_PR.test(body) && !NOT_PUSHED.test(body)) || LINK_AFTER_TESTS.test(body)) && !GITHUB_LINK.test(body)
}

export function prLinkBlockText() {
    return [
        "This reply says something was pushed or names a PR, but has no GitHub link. Jeff asks \"send me the link\" every time, so add it:",
        "- a PR: its https://github.com/<owner>/<repo>/pull/<n> link, written with the branch name",
        "- a push with no PR: the branch or commit link",
        "- a PR promised once tests pass: open it as a draft now and send its link; Jeff wants it before the tests pass",
        "If nothing was actually pushed, send it again unchanged; this check fires once per turn.",
    ].join("\n")
}
