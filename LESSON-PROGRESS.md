# Lesson progress (teacher's bookmark, not graded)

- Step: 16 (`step-16-security-hardening`), instruction 5 (input validation, background authority at run time + service identities, untrusted data). Instruction 4 committed as `b8e6528`.
- Piece 1 done (not committed yet): `src/input-primitives.ts` + tightened all 32 tool schemas and server-side guards (business dates 1900–2100, 5-year span, positive bigint IDs, strict UUIDs, control-char rejection, webhook URL + 50-subscription cap, bounded CSV header echo, `batchNumber` ≤ 20). `test/input-validation.test.ts` added; `npm run typecheck` and `npm test` pass (21 files / 247 tests).
- Piece 2 next: background authority at run time (import per-row check, event delivery per-event check, workflow starter/approver re-checks, `tasks/update` + `approveReportForTenant` checks), explicit least-scope service identities for person-less jobs, and mid-run removal/demotion tests. Ask learner first: rollback uncommitted batch vs partial commit on authority loss.
- Piece 3 next: untrusted-data marking in tool results (`UNTRUSTED_DATA_NOTICE` + `_meta`), widget escaping test, outsider-text prompt-injection write-proof test, `monthly-sales-review` skill guidance.
- Prompts 6 (secrets, limits, audit) and 7 (prove it: per-risk tests, full `SECURITY.md` update, deploy, manual Claude + ChatGPT checks/screenshots) come after instruction 5.
- Reminder: learner commits/tags/pushes in GitHub Desktop (exclude `.generated/`, `.dev.vars`, `README.md`, and pre-existing `step-14-tasks/test/reports.test.ts`). Never commit secrets.
