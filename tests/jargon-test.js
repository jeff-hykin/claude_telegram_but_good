import { assertEquals } from "jsr:@std/assert@1"
import { findJargon, shouldBlockForJargon } from "../lib/pure/jargon.js"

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
