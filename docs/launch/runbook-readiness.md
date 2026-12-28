# Runbook readiness

What each step of the [owner runbook](../runbook.md) still waits for on this
branch, and who supplies it. **No step has been walked yet**, neither against
fakes nor on an installed release candidate, and a sound document is not a
walked step.

A backlog item in parentheses supplies the input before it. The table names the
items behind a step's prerequisites and matrix row, not everything that those
items need in turn. Remove an input when it reaches this branch; an item can
merge elsewhere long before that. A cell with nothing left says `-`. "Owner"
marks what only the owner can supply.

## Retained steps

The runbook's `runbook:fake` command runs the suites that are tied to a step.
`tools/launch-checks/src/runbook-suites.ts` says which clause of the step each of
them proves, and which backlog item brings a suite for the rest. While a clause
is open, the step isn't walked and the checker accepts no fake pass for it from
that command.

Every installed walkthrough waits for the signed release candidate, which is the
installers (M10.5) after the release dry run (M10.8), and for the owner's
Windows 11 x64, Apple-silicon macOS and Ubuntu 24.04 x64 machines. The last
column adds what a step needs beyond that.

| Step | Missing for the fake walkthrough | Also missing for the installed walkthrough |
|---|---|---|
| 1. Install and first-run recovery/PIN setup | First run, recovery code and PIN setup (M4.10); installers (M10.5) | Owner: a private place for the recovery material |
| 2. Connect Gmail with the BYO client | Google OAuth flow (M5.18); connection wizard with its disclosure (M5.20); first sync with its backfill bound (M5.5) | Owner: a Gmail test account and its OAuth client |
| 3. Draft, edit, approve, undo and send | Demo (M3.12); approval window and PIN approval (M4.12, M4.13); Undo and editing after an approval in the app (M4.15); Gmail sync, send and owner inspection (M5.5, M5.6, M5.15, M5.22); drafts with an Anthropic key (M7.4) | Owner: a Gmail test account, a second sender, a local model and an Anthropic key |
| 4. Scheduled send, reply hold, missed window and cancellation | Demo (M3.12); scheduler with its missed-window sweep in the running hub (M2.7); approval window (M4.12); scheduling controls (M4.15); tray and guarded Quit (M4.16); Gmail send and scheduled Gmail checks (M5.15, M5.16) | Owner: a Gmail test account and a second sender |
| 6. Disconnect, purge and read-only | Disconnect with its purge and revocation (M5.14); read-only reconnection (M5.20); scheduling controls (M4.15) | Owner: a Gmail test account |
| 7. Slack DM, threaded send, scheduling and uninstall | Slack on the fake workspace (M6.8) and its owner procedure (M6.9) | Owner: a Slack test workspace with a second user |
| 9. Second-device pairing, confirmation, send and revocation | Pairing screens (M4.11); PIN approval (M4.13); revocation in the app (M4.14); Gmail send (M5.15) | Owner: a second machine on the same network and a separate send-capable Gmail test account |
| 12. Recovery on another uninitialized machine | Two-machine model of a restore (M2.21); scheduling and cancellation in the app (M4.15); desktop backup and restore (M10.7) | Owner: a second, uninitialized machine per target, one pair of different systems and the separate send-capable Gmail test account |

## Steps outside this release

These steps are recorded, neither passed nor failed, and never block the
release.

| Step | Status | Resumes with |
|---|---|---|
| 5. Calendar context and revoked secret address | Postponed | M7b |
| 8. Optional sign-in status | Optional | Status from its maintainer |
| 10. Local agent and client surfaces | Postponed | M8 and M8b |
| 11. Remote clients, kill switch and pending session | Postponed | M8, M8b and M9 |
| 13. Real-phone SMS | Postponed | M6b |
| 14. Python plugin | Postponed | M2c |
