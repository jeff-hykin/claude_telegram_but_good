// A long run's "it's done" reply must say what Jeff can do now, how, and show proof it worked.

const DONE_CLAIM = /(✅|\b(done|fixed|works|working now|is live|ready (for you|to (use|run|test))|deployed|shipped|all set|finished|complete[d]?)\b)/i
const NOT_DONE = /\b(not (yet )?(done|fixed|working)|isn'?t (done|fixed|working)|blocked|still (broken|failing)|can'?t|couldn'?t|didn'?t work|failed|(still )?waiting (on|for) your|need your (call|pick|ok|go))\b/i
const PROOF = /(https?:\/\/\S+|\.(mp4|mov|webm|gif|png|jpe?g|html|rrd|mcap)\b|```[\s\S]+```|\b(video|screenshot|recording|replay|artifact)\b|\bran\b[^.\n]{0,80}\b(and|→|->)\b|\boutput:)/i

export function isUnprovenDoneClaim(text, { hasFiles = false } = {}) {
    const body = String(text ?? "")
    if (hasFiles || !DONE_CLAIM.test(body) || NOT_DONE.test(body)) {
        return false
    }
    return !PROOF.test(body)
}

export function doneClaimBlockText(minutesSinceJeff) {
    return [
        `This reads as the "it's done" message of a ${minutesSinceJeff}-minute run. Jeff goes straight to using it, and his top repeated complaints are "show me it working" and "it's done but doesn't do what I asked".`,
        "Before sending, check it against his original request in full (every state and case he'd hit, not just the ones you tested). Then the message must include:",
        "1. what he can do right now, in his words (e.g. \"undock it from the dock with the blueprint's RPC\")",
        "2. the exact command, in a ``` block",
        "3. proof that you ran it the way he will: attach a video or screenshot, link an artifact, or paste the command's output",
        "If something isn't done or wasn't tested that way, say so plainly instead. This check fires once per turn.",
    ].join("\n")
}
