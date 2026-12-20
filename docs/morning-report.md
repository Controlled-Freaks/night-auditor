# Morning report design (Best Morning Report bonus)

Judged on clarity, usefulness, honesty, fun (research/04-competition.md). Evidence base: research/05-pain.md section 3. Rule: the report is an index to evidence, never a claim without a link.

## Delivery

1. Short message (Slack/Discord webhook or email, under 600 chars): verdict line, 3 numbers, top "Needs you" item, link.
2. One-page static HTML `reports/<night-id>.html`, self-contained (inline CSS, no JS needed), also committed so judges can open it from the repo.
3. Same content as Markdown in a pinned GitHub issue "Night audit <date>" on the fork (one issue per night, updated not duplicated).

## Layout (top to bottom, above the fold first)

1. **Header**: "Night audit for 18 Dec. Books balanced, 2 discrepancies need the manager." Night window, hours worked, cost vs cap, gate status badge.
2. **Needs you** (max 3): each item one line, why it stopped (low confidence, refused, ambiguous: "flaky test or real race?"), one button-like link. If empty, say "Nothing needs you."
3. **Ready to merge** (the bundle PR): one PR link, total diff lines, then per finding a row with evidence badges:
   - Sonar rule + severity, before/after (linked to the analysis)
   - Tests: pass count, new tests added
   - Mutants killed on changed lines (x of y)
   - Reruns of new tests (50/50 green)
   - Verifier verdict + one-line reason
4. **Refused and abandoned**: what was tried, why it was dropped (verifier rejected, gate red twice, over diff cap, budget). This is the honesty section most tools hide.
5. **Did not touch**: scope line ("Only code merged upstream on 17 Dec. 41 files changed upstream, 6 audited, 35 had no new-code findings.").
6. **Sonar deltas table**: new-code issues, coverage on new code, duplication, hotspots, before vs after, link to the exact analysis.
7. **Night timeline**: SVG strip, hours on x-axis, one tick per finding lifecycle, heartbeat dots, a red marker for the crash and a green marker for "resumed from step N". Doubles as the 6h proof and the video's best visual.
8. **Memory**: "Learned tonight": false positives remembered, fix patterns the verifier rejected (so tomorrow skips them).
9. **Replay score** (replay nights only): flagged vs later fixed upstream, precision.
10. **Footer**: cost per finding, model split, audit log link (`runs/<night-id>.jsonl`), one-line revert command (`git revert -m 1 <bundle-merge-sha>`).

## Honesty rules (enforced in code, checked by the reporter)

- Every claim maps to a ledger entry with a diff hunk, test run id or Sonar analysis id. Claims without one are dropped, not softened.
- Claim-vs-diff check: files named in text must appear in the diff (PR descriptions consistent with code get 80% acceptance vs 28%).
- "Nothing worth changing tonight" is a first-class outcome with its own header.
- Uncertainty stated plainly ("verifier could not tell flaky from race, parked").
- No vendor stats, no "improves quality" language.

## Fun

Hotel night-audit voice, one line each, never in the evidence rows:
- Header verdicts: "Books balanced." / "Two discrepancies need the manager." / "Quiet night. Nothing to reconcile."
- Crash line: "Power cut at 03:12. Picked up from step 4 of 6 at 03:13. Nothing charged twice."
- Sign-off: "Night auditor off shift 06:30. Coffee is on you."

## Checks before submit

- Renders on mobile width and in GitHub's Markdown.
- Under one screen to "Ready to merge".
- Every link resolves (script checks HTTP 200 on all links).
