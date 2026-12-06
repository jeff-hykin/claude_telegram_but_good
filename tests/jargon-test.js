import { assertEquals } from "jsr:@std/assert@1"
import { findJargon, shouldBlockForJargon } from "../lib/pure/jargon.js"
import { isUnprovenDoneClaim } from "../lib/pure/done-claims.js"
import { isMissingPrLink } from "../lib/pure/pr-link.js"

Deno.test("jargon: identifiers and unknown acronyms are found, commands/paths/branches are not", () => {
    const text = "Fixed: p_world now uses frobeniusDiff in the EKF.\n```\ndimos run unitree_go2\n```\nSee #5523 jeff/feat/sim_go2 and lib/pure/jargon.js"
    const found = findJargon(text)
    assertEquals(found.terms.sort(), ["EKF", "frobeniusDiff", "p_world"])
    assertEquals(shouldBlockForJargon(found), true)
})

Deno.test("jargon: plain message passes", () => {
    const found = findJargon("The map no longer drifts. I ran it on the office recording and the walls line up. PR is green.")
    assertEquals(found.terms, [])
    assertEquals(shouldBlockForJargon(found), false)
})

Deno.test("jargon: a learned glossary term blocks on its own", () => {
    const found = findJargon("Switched to a feature-split crate.", { glossary: { "feature-split crate": "one crate per optional feature" } })
    assertEquals(found.glossaryHits.length, 1)
    assertEquals(shouldBlockForJargon(found), true)
})

Deno.test("jargon: known words that look like code names (macOS, kHz) are not flagged", () => {
    const found = findJargon("Built on macOS, the loop runs at 1 kHz on ARM.", { knownAcronyms: ["ARM", "kHz", "macOS"] })
    assertEquals(found.terms, [])
})

Deno.test("done claims: bare 'fixed and live' is unproven; proof or an honest not-done passes", () => {
    assertEquals(isUnprovenDoneClaim("✅ Fixed and live on the dog. Undock works now."), true)
    assertEquals(isUnprovenDoneClaim("✅ Fixed. Video: /tmp/undock.mp4"), false)
    assertEquals(isUnprovenDoneClaim("Fixed.\n```\ndimos run m20\n```\noutput: undocked in 4 s"), false)
    assertEquals(isUnprovenDoneClaim("Not done yet: the startup check still fails."), false)
    assertEquals(isUnprovenDoneClaim("Fixed and live.", { hasFiles: true }), false)
    assertEquals(isUnprovenDoneClaim("Check-in: still waiting on your pick for the fix (a/b/c). The charge-enable works live."), false)
    assertEquals(isUnprovenDoneClaim("Need your call on one solver design question. The cutoff change is complete offline."), false)
})

Deno.test("pr-link: a push or PR without its GitHub link is caught", () => {
    assertEquals(isMissingPrLink("Pushed 7f3ac36 to jeff/beta/sim2."), true)
    assertEquals(isMissingPrLink("Updated #5523 jeff/feat/sim_go2 with the rename."), true)
    assertEquals(isMissingPrLink("Pushed: https://github.com/dimensionalOS/dimos/pull/5523 (jeff/feat/sim_go2)"), false)
    assertEquals(isMissingPrLink("Committed locally, not pushed yet: waiting on your go."), false)
    assertEquals(isMissingPrLink("The office scene renders at 45 fps now."), false)
    assertEquals(isMissingPrLink("Running the sim tests on the tip now. Nothing gets pushed unless they pass."), false)
    assertEquals(isMissingPrLink("It will be pushed once you say go."), false)
    assertEquals(isMissingPrLink("The first two PRs are done locally and all 81 sim2 tests pass. Nothing is pushed yet."), false)
    assertEquals(isMissingPrLink("Nothing has been pushed; #5593 is unchanged."), false)
    assertEquals(isMissingPrLink("👍 I'll send links as each branch is pushed."), false)
    assertEquals(isMissingPrLink("A rigid body is a part that moves (a box that can be pushed)."), false)
    assertEquals(isMissingPrLink("I'll report when it's pushed up the stack."), false)
    assertEquals(isMissingPrLink("Once the dimos side is pushed, I'll send you all the PR links."), false)
    assertEquals(isMissingPrLink("Links when both are pushed."), false)
    assertEquals(isMissingPrLink("GNC's rounds have pushed and pulled it."), false)
    assertEquals(isMissingPrLink("Pushed to beta (3698242). All 56 tests pass."), true)
    assertEquals(isMissingPrLink("Found a lead in zenoh's issues: eclipse-zenoh/zenoh #2788 (plus #2787)."), false)
    assertEquals(isMissingPrLink("Typo: the commit is 611d601, on jeff/fix/net_consumer_keys. Neither is pushed."), false)
    assertEquals(isMissingPrLink("The WIP is uncommitted on main and `jeff/feat/p2p_go` is deleted (it was never pushed)."), false)
    assertEquals(isMissingPrLink("main has one older commit that has never been pushed."), false)
    assertEquals(isMissingPrLink("If a branch got pushed already, I'll delete it once main has the fixes."), false)
    assertEquals(isMissingPrLink("Open PRs: #4613 jeff/feat/r1pro_nav_arms."), true)
    assertEquals(isMissingPrLink("Updated PR #5524 with the fix."), true)
    assertEquals(isMissingPrLink("A PR link is coming once it builds and tests pass."), true)
    assertEquals(isMissingPrLink("Once the tests pass I'll open the PR."), true)
    assertEquals(isMissingPrLink("Draft PR: https://github.com/dimensionalOS/dimos/pull/5670 (CI runs once tests are pushed)."), false)
})
