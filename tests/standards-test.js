import { assertEquals } from "jsr:@std/assert@1"
import { checkStandards } from "../lib/pure/standards.js"

const diff = (file, lines) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1,0 +10,${lines.length} @@\n${lines.map((line) => `+${line}`).join("\n")}\n`

Deno.test("standards: constants, timers and multi-line comments are found", () => {
    const findings = checkStandards(diff("dimos/nav/module.py", [
        "_SPARSE_CLOUD_GRACE_S = 2.0",
        "        result = fetch(timeout=0.2)",
        "        time.sleep(0.05)",
        "    # first line of a comment",
        "    # second line of a comment",
        "    x = compute(a, b)",
    ]))
    assertEquals(findings.map((finding) => finding.rule), ["constants", "constants", "timers", "comments"])
    assertEquals(findings[0].line, 10)
})

Deno.test("standards: one-line comments, plain code and tests pass", () => {
    assertEquals(checkStandards(diff("dimos/nav/module.py", ["    # one line is fine", "    total = len(items) + 1"])), [])
    assertEquals(checkStandards(diff("dimos/nav/test_module.py", ["TIMEOUT_S = 5", "time.sleep(1)"])), [])
    assertEquals(checkStandards(diff("README.md", ["# Title", "# Another"])), [])
})

Deno.test("standards: rust const and multi-line doc comment", () => {
    const findings = checkStandards(diff("src/pacer.rs", ["/// Paces frames.", "/// Keeps latency low.", "const BACKSTOP_MS: u64 = 1000;"]))
    assertEquals(findings.map((finding) => finding.rule), ["comments", "constants"])
})

Deno.test("standards: docs that describe a change are found, plain docs and changelogs pass", () => {
    const findings = checkStandards(diff("docs/usage/data.md", [
        "Datasets used to be archives in `data/.lfs/`.",
        "The sideways speed limit is now 0.15 m/s, down from 0.20 m/s.",
        "The old G1 simulation paths have been removed.",
        "Datasets live in the bucket, named by hash.",
        "Each point marks where the camera was, not where the object is now.",
    ]))
    assertEquals(findings.map((finding) => [finding.rule, finding.line]), [["docs", 10], ["docs", 11], ["docs", 12]])
    assertEquals(checkStandards(diff("CHANGELOG.md", ["- `foo` has been removed."])), [])
})
