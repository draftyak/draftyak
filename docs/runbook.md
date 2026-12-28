# Owner release runbook

**Status: draft. No fake or installed walkthrough has been recorded.**

This is the owner's procedure for the retained steps in the
[M11 roadmap](roadmap/m11.md). Three kinds of result stay separate:

- The document check shows only that this runbook is complete and consistent.
- A fake walkthrough exercises the procedure against fakes on one operating
  system.
- The installed walkthrough is the owner's own run of the signed release
  candidate on Windows 11 x64, Apple-silicon macOS and Ubuntu 24.04 x64, with
  real test accounts and a second machine.

None of them stands in for another.
[Runbook readiness](launch/runbook-readiness.md) lists what each step still
waits for and who supplies it.

## Setup and result handling

Allow about 3 to 4.5 hours per target for setup and the retained steps,
including the 20-minute stopped-hub interval in step 4. Use actual durations in
the gate record. Pause for vendor or platform problems and record the
incomplete step with its remaining interval.

Before starting:

1. Select the exact signed M10 release candidate for each target. Verify the
   installer identity and artifact-integrity results. Use an isolated
   owner-designated installation with a synthetic profile and the documented
   autostart, shutdown and cleanup controls.
2. Check the applicable retained milestone gates and green CI on the
   candidate's commit. Use the delivered M3, M4, M5, M6, M7 and M10 product and
   platform procedures for this candidate.
3. Prepare owner-controlled Gmail and Slack test accounts, a second test
   sender, the supported local model, the owner's approved key setup and a
   second machine. Use synthetic conversations. Enter secrets through the
   approved native surfaces and keep recovery material in the owner's private
   custody. Use content-free results in the gate record.
4. Reserve a fresh, uninitialized target on the second machine for step 12.
   Use a separate send-capable synthetic account for steps 9 and 12. Step 6
   leaves Gmail read-only and step 7 uninstalls the Slack app. Use the
   documented native reconnection flow if the dedicated account needs it.
5. Agree on the stop and cleanup contact. Keep the documented native
   disconnect, revoke, cancel, Quit and uninstall instructions available.

Run each command from the repository root once its inputs exist.

| Command | Availability | Use |
|---|---|---|
| `pnpm --filter @draftyak/launch-checks --fail-if-no-match run runbook -- --document-only` | Available | Check this document. A pass means that nothing is missing from it, not that a step was walked. |
| `pnpm --filter @draftyak/launch-checks --fail-if-no-match run runbook:fake -- --report <file>` | Available | Run the suites that are tied to the steps and write a report of fake walkthroughs. A step isn't walked while one of its clauses has no suite. |
| `pnpm --filter @draftyak/launch-checks --fail-if-no-match run runbook -- --results <file>` | Available | Check a report of fake walkthroughs against the checked-out commit and list every step that is still open. |
| `pnpm demo` | Unavailable until M3.12 | Walk steps 3 and 4 against fake upstreams. |
| `pnpm verify:m11` | Unavailable until M11.15 | Run the automated candidate gates. |

Before each check, record the exact candidate, target, prerequisite versions
and synthetic test identifier in the private checklist. Record the actual
PASS or FAIL, BLOCKED with its missing input, or pending real-machine
observation. Use POSTPONED for the five out-of-scope steps and record only
optional availability or status for step 8. Keep actual timing and
content-free evidence in the gate record; this document never records a result.

If a safety observation fails, stop the affected scenario and dependent
checks. Cancel pending synthetic sends through the documented native surface,
revoke the test device or session or disconnect the account as applicable, and
Quit the test hub. Preserve safe identifiers and fixed error codes for the
owning milestone. Reconcile uncertain delivery before another attempt.

## 1. Install and first-run recovery/PIN setup

**Prerequisites:** the M4 native first run and the candidate's M10 installer.
**Estimate:** 10-15 minutes, after setup.

1. Install the selected candidate through its documented installer and open it.
2. Record every signing or first-run warning that this target shows on the way,
   or that it shows none. Follow only the documented way past a warning.
3. Choose **This computer is my hub**.
4. Store the shown recovery code privately and set the approval PIN through the
   native surface. Do not paste either into a browser, terminal, log or report.

**Expected:** first run completes with the hub on this computer and the PIN
set. From here on the hub keeps its identity: it never changes it or pairs
again without saying so. The recovery material is under the owner's control and
nothing in the walkthrough captures it.
**On failure:** stop before connecting an account, report the fixed failure and
return the isolated installation to its documented initial state.
**Cleanup:** retain the test hub for the next steps and keep recovery material
outside reports. Do not overwrite an existing everyday installation.

## 2. Connect Gmail with the BYO client

**Prerequisites:** M5's actual connection flow and current compliance
decisions.
**Estimate:** 10-20 minutes.

1. Begin the Gmail BYO-client flow for the owner-controlled test account.
2. Confirm that the DraftYak disclosure appears **before** Google consent.
3. Complete consent through the approved flow. Inspect the granted scope display
   for `gmail.modify` and confirm the documented backfill bound.

**Expected:** the disclosure, scopes and bounded backfill agree with the
release's documented behavior.
**On failure:** do not accept broader scopes or bypass the disclosure. Stop and
return the issue to M5 and compliance.
**Cleanup:** keep the synthetic account connected until its send tests finish.
Step 6 exercises disconnect and read-only cleanup.

## 3. Draft, edit, approve, undo and send

**Prerequisites:** the M3, M4 and M5 pipeline, native approval and supported
providers.
**Estimate:** 10-15 minutes.

1. Send a synthetic test mail from the second address to the connected account.
2. Produce a draft with a local model, then with the owner's Anthropic-key
   setup. Edit one draft through the normal surface.
3. Approve with the PIN, then use Undo once within the displayed undo window.
4. Approve again. Observe the reply at the test recipient and verify the correct
   thread and headers using the documented owner inspection surface.
5. Freshly approve another synthetic draft, then edit it within the undo
   window and before it is claimed for sending. Confirm that the edit clears
   approval and that this draft does not send.

**Expected:** Undo prevents its pending send, the later approval produces the
intended reply, and an edit clears approval. No browser or agent action
substitutes for the PIN.
**On failure:** cancel remaining test items and stop send-dependent checks.
Reconcile any uncertain delivery before another attempt.
**Cleanup:** leave no approved draft pending except the next explicit case.

## 4. Scheduled send, reply hold, missed window and cancellation

**Prerequisites:** M2 scheduling, the M4 native and tray surfaces and M5 Gmail.
Use four separate synthetic drafts.
**Estimate:** 35-45 minutes.

1. Schedule a Gmail reply **3 minutes ahead**. Accept the one-time **This
   computer must be awake with DraftYak running at send time** acknowledgement.
   Check that the approval window shows the local time, zone, UTC offset,
   relative time, lateness deadline and availability line. Observe one reply
   within its window with a claim-time `Date` and **Accepted by Gmail**.
2. Schedule a reply **5 minutes ahead** with **Hold if someone replies first**.
   Reply from the second address before the send. Observe NEEDS_REAPPROVAL with
   its reason and no send.
3. Schedule a reply **3 minutes ahead**, choose tray **Quit**, and inspect the
   dialog's scheduled-item list. Quit anyway. Restart **20 minutes later**.
   Observe **Missed** and confirm that nothing was sent late.
4. Schedule one more reply. Cancel it from the installed desktop **Scheduled**
   view or with the documented bundled CLI command for this candidate. Verify
   that the reply never sends and its draft becomes editable again. If neither
   cancellation path is available, record the installed observation as pending.

**Expected:** all four independent observations hold, and no early, late or
duplicate delivery occurs.
**On failure:** stop scheduling checks, cancel remaining test items through the
native surface and return safe timing and state facts to M2, M4 or M5. Do not
use an injected clock for these real-owner intervals.
**Cleanup:** confirm the scheduled list contains no leftover test item and the
test app is running before continuing.

## 5. Calendar context and revoked secret address

**POSTPONED.** Resume under the M7b calendar consent and revocation gates.

## 6. Disconnect, purge and read-only

**Prerequisites:** the M2 and M5 account policy and native disconnect flow.
**Estimate:** 5-10 minutes.

1. Schedule a synthetic item, then disconnect Gmail. Check the list of affected
   items, their cancellation and completion of the documented purge.
2. Reconnect read-only. Confirm that no send path and no **Schedule** option are
   available.

**Expected:** disconnect cancels the pending item and the purge completes.
Read-only mode can neither send nor schedule.
**On failure:** leave the account disconnected and stop account-dependent
checks.
**Cleanup:** keep the read-only account only if needed. Steps 9 and 12 use the
separately prepared send-capable test account and must not silently reuse this
one in a looser mode.

## 7. Slack DM, threaded send, scheduling and uninstall

**Prerequisites:** M6's approved manifest and connection flow and current Slack
policy decisions.
**Estimate:** 15-20 minutes.

1. Create the Slack app from the supplied manifest link through the documented
   owner flow. A second test user sends a DM.
2. Draft and approve a threaded reply. Verify it posts as the owner in the
   correct thread.
3. Schedule a message **5 minutes ahead** and observe exactly one post inside
   its window.
4. Schedule another message in a test channel. Have the second user rename that
   channel before the send is due. Observe NEEDS_REAPPROVAL and no post.
5. Uninstall the app and verify the documented purge completes.

**Expected:** the DM arrives and the approved reply posts once, as the owner,
in its thread. The scheduled message posts once, inside its window. The message
for the renamed channel moves to NEEDS_REAPPROVAL and never posts. Uninstalling
cancels what is still queued and purges the stored Slack data. The M6 fakes
cover the other changed facts: an archived or newly shared channel, member
growth and a new reply.
**On failure:** cancel remaining test items, disconnect the app and stop Slack
checks. Do not bypass a changed-channel hold.
**Cleanup:** remove only the synthetic app and test material through the owner's
documented Slack flow and confirm no queued test message remains.

## 8. Optional sign-in status

**OPTIONAL.** Record availability or status supplied separately by the
maintainer. An unavailable or unrun optional check leaves the retained checks
eligible.

## 9. Second-device pairing, confirmation, send and revocation

**Prerequisites:** the merged M1b and M4 pairing format, transport and native
controls with the commit-reveal comparison code, plus the dedicated
send-capable synthetic account prepared before this step.
**Estimate:** 10-15 minutes.

1. On the second machine, choose **Connect to a hub**, paste the pairing code
   from the first machine and pair over the local network.
2. Compare the code shown on both machines, then confirm the device from the
   first machine with the PIN.
3. Approve a synthetic send from the confirmed device and observe its result.
4. Revoke that device from the first machine. Try to open the hub and approve
   another synthetic draft from it, and verify that both are refused.

**Expected:** pairing completes only when both machines show the same code. The
second device can approve only after the first machine confirms it with the PIN,
and its approved message arrives once. After revocation the hub refuses every
request from that device. The M1b and M4 suites cover a wrong key and a replayed
proof.
**On failure:** do not accept a mismatched code or skip confirmation. Revoke the
incomplete test device and stop second-device tests.
**Cleanup:** leave the second device revoked unless a later explicit case
requires a new pairing. Never treat a prior confirmation as confirmation of a
restored hub.

## 10. Local agent and client surfaces

**POSTPONED.** Resume under the M8 and M8b local-client and passive-view gates.

## 11. Remote clients, kill switch and pending session

**POSTPONED.** Resume under the M8, M8b and M9 remote-client and consent gates.

## 12. Recovery on another uninitialized machine

**Prerequisites:** M2 recovery semantics, the actual M10.7 backup and restore
surfaces, an approved backup of synthetic state and the prepared second machine.
**Estimate:** 15-25 minutes.

1. Schedule a synthetic item on the first machine. Choose **Back up now**,
   approve with the PIN, and save through the native dialog. Then cancel
   the item on the first machine.
2. Use the second machine's uninitialized target and the documented restore
   surface with the recovery code. Keep the code and backup private; do not
   pass the code in an argument, environment variable, browser field or report.
3. Confirm bootstrap reopens **once**, the restore epoch changes and old
   devices need confirmation again. Set the required new PIN through the
   native flow.
4. Observe the restored item in NEEDS_REAPPROVAL with the warning that the
   previous hub may still send it. Confirm that the restored item never sends.

Repeat with two machines per target OS and once across a pair of different
target OSes. MCP grant and token revocation and tool and SMS state are
postponed.

**Expected:** bootstrap reopens once and the restore epoch changes. Devices
paired with the first hub need confirmation again, and approvals use the new
PIN. The restored item is NEEDS_REAPPROVAL, warns that the previous hub may
still send it and never sends from the restored hub. The item cancelled on the
first machine does not send there either.
**On failure:** do not restore over an initialized or live hub or reapprove an
uncertain send. Stop the target and follow M10.7's safe retry and rollback
instructions. Keep the source's cancellation intact.
**Cleanup:** revoke test devices and sessions on the restored hub, cancel its
synthetic requests and retire only the designated temporary target through the
documented owner process.

## 13. Real-phone SMS

**POSTPONED.** Resume under the M6b real-phone gates.

## 14. Python plugin

**POSTPONED.** Resume under the M2c scaffold, runtime and plugin gates.

## Installed platform observations

Bind each result to the exact signed installer and its verified installed
resource inventory. On every target, observe native key use, tray and reopen,
Quit and hub drain, supported autostart, sleep, wake and keep-awake, and
scheduled-send behavior. Run the in-place upgrade with the hub running and
verify its safe shutdown, continuity of encrypted and scheduled state, and
recovery on a separate uninitialized machine. After a Quit and after the
upgrade, confirm that the same hub opens without another first-run setup or
pairing.

### Windows 11 x64

Use the selected NSIS installer. Record the Windows Credential Manager
round trip and the applicable installed desktop security results.
**Owner observation pending.**

### Apple-silicon macOS

Use the selected arm64 DMG. Record the Keychain round trip, actual post-update
prompt behavior and translocation checks. Bind origin, CSP, Trusted Types,
XSS and native ACL results to the actual embedded WKWebView.
**Owner observation pending.**

### Ubuntu 24.04 x64

Use the selected deb. Record the native key round trip through a working
Secret Service and the typed refusal and guidance when that service is
unavailable. Bind installed embedded WebKitGTK security observations to the
actual target build. **Owner observation pending.**

## Fake dry-run matrix and remaining owner checks

A fake result belongs in a report bound to its commit, not in this table. Each
row names the commands that a report may cite for its step; a row that names no
available command cannot be reported yet. The last column needs an
installed-candidate observation on each applicable target before release
candidate sign-off.

| Step | Required fake/automated prerequisite | Current dry-run status | Real check that fakes cannot establish |
|---|---|---|---|
| 1. Install and first-run recovery/PIN setup | `pnpm --filter @draftyak/launch-checks --fail-if-no-match run runbook:fake`; M4 first-run tests, M10 isolated installer | NOT RUN | Owner installs the actual candidate, records its signing and first-run warnings and stores recovery material privately |
| 2. Connect Gmail with the BYO client | M5 fake OAuth, disclosure and backfill controls | NOT RUN | Actual Google consent, granted scopes and account behavior |
| 3. Draft, edit, approve, undo and send | `pnpm --filter @draftyak/launch-checks --fail-if-no-match run runbook:fake`; `pnpm demo`, unavailable until M3.12; M4 approval and M5 fake Gmail | NOT RUN | Actual local and provider drafts and delivered thread and headers |
| 4. Scheduled send, reply hold, missed window and cancellation | `pnpm --filter @draftyak/launch-checks --fail-if-no-match run runbook:fake`; `pnpm demo`, unavailable until M3.12; M2 injected-clock scheduler and cancellation checks, M4 tray and M5 fake Gmail | NOT RUN | Real 3-minute and 5-minute windows, Quit and 20-minute restart, and cancellation from the installed Scheduled view or bundled CLI with no send and an editable draft |
| 5. Calendar context and revoked secret address | - | POSTPONED | - |
| 6. Disconnect, purge and read-only | `pnpm --filter @draftyak/launch-checks --fail-if-no-match run runbook:fake`; M2 and M5 fake disconnect, purge and read-only controls | NOT RUN | Vendor disconnect, renewed consent and observed account scope |
| 7. Slack DM, threaded send, scheduling and uninstall | M6 Slack fake schedule, uninstall and changed-fact controls: rename, archive, sharing, member growth and new reply | NOT RUN | Actual Slack app, owner identity, thread delivery and purge |
| 8. Optional sign-in status | - | OPTIONAL | - |
| 9. Second-device pairing, confirmation, send and revocation | `pnpm --filter @draftyak/launch-checks --fail-if-no-match run runbook:fake`; M1b and M4 pairing suites, with wrong key, replayed proof and use after revocation | NOT RUN | Separate machine on the local network, native comparison, confirmation and revocation |
| 10. Local agent and client surfaces | - | POSTPONED | - |
| 11. Remote clients, kill switch and pending session | - | POSTPONED | - |
| 12. Recovery on another uninitialized machine | `pnpm --filter @draftyak/launch-checks --fail-if-no-match run runbook:fake`; M2 two-machine property model, M10 real restore wrapper | NOT RUN | Actual second-machine uninitialized restore and no delivery |
| 13. Real-phone SMS | - | POSTPONED | - |
| 14. Python plugin | - | POSTPONED | - |

Before release candidate sign-off, record the required observations,
content-free failure or cleanup, and actual durations for the retained steps.
Resolve missing retained observations through their owners. M11's other
release gates and separate owner sign-off still apply.
