# Synthetic runbook

`pnpm demo` walks a step. `pnpm verify:m11` is unavailable until its profile exists.

## 1. Install and first-run recovery/PIN setup

**Prerequisites:** a synthetic installation.
**Estimate:** 1-6 minutes.

1. Prepare the synthetic input.
2. Observe the `Date` of the result.

**Expected:** the synthetic result appears.
**On failure:** stop the test hub.
**Cleanup:** remove the synthetic input.

## 2. Connect Gmail with the BYO client

**Prerequisites:** a synthetic installation.
**Estimate:** 2-7 minutes.

1. Prepare the synthetic input.
2. Observe the `Date` of the result.

**Expected:** the synthetic result appears.
**On failure:** stop the test hub.
**Cleanup:** remove the synthetic input.

## 3. Draft, edit, approve, undo and send

**Prerequisites:** a synthetic installation.
**Estimate:** 3-8 minutes.

1. Prepare the synthetic input.
2. Observe the `Date` of the result.

**Expected:** the synthetic result appears.
**On failure:** stop the test hub.
**Cleanup:** remove the synthetic input.

## 4. Scheduled send, reply hold, missed window and cancellation

**Prerequisites:** a synthetic installation.
**Estimate:** 4-9 minutes.

1. Prepare the synthetic input.
2. Observe the `Date` of the result.

**Expected:** the synthetic result appears.
**On failure:** stop the test hub.
**Cleanup:** remove the synthetic input.

## 5. Calendar context and revoked secret address

**POSTPONED.** Resume under a later milestone.

## 6. Disconnect, purge and read-only

**Prerequisites:** a synthetic installation.
**Estimate:** 6-11 minutes.

1. Prepare the synthetic input.
2. Observe the `Date` of the result.

**Expected:** the synthetic result appears.
**On failure:** stop the test hub.
**Cleanup:** remove the synthetic input.

## 7. Slack DM, threaded send, scheduling and uninstall

**Prerequisites:** a synthetic installation.
**Estimate:** 7-12 minutes.

1. Prepare the synthetic input.
2. Observe the `Date` of the result.

**Expected:** the synthetic result appears.
**On failure:** stop the test hub.
**Cleanup:** remove the synthetic input.

## 8. Optional sign-in status

**OPTIONAL.** Record the supplied status.

## 9. Second-device pairing, confirmation, send and revocation

**Prerequisites:** a synthetic installation.
**Estimate:** 9-14 minutes.

1. Prepare the synthetic input.
2. Observe the `Date` of the result.

**Expected:** the synthetic result appears.
**On failure:** stop the test hub.
**Cleanup:** remove the synthetic input.

## 10. Local agent and client surfaces

**POSTPONED.** Resume under a later milestone.

## 11. Remote clients, kill switch and pending session

**POSTPONED.** Resume under a later milestone.

## 12. Recovery on another uninitialized machine

**Prerequisites:** a synthetic installation.
**Estimate:** 12-17 minutes.

1. Prepare the synthetic input.
2. Observe the `Date` of the result.

**Expected:** the synthetic result appears.
**On failure:** stop the test hub.
**Cleanup:** remove the synthetic input.

## 13. Real-phone SMS

**POSTPONED.** Resume under a later milestone.

## 14. Python plugin

**POSTPONED.** Resume under a later milestone.

## Installed platform observations

### Windows 11 x64

Owner observation pending.

### Apple-silicon macOS

Owner observation pending.

### Ubuntu 24.04 x64

Owner observation pending.

## Matrix

| Step | Required fake/automated prerequisite | Current dry-run status | Real check that fakes cannot establish |
|---|---|---|---|
| 1. Install and first-run recovery/PIN setup | `pnpm demo` | NOT RUN | An installed run |
| 2. Connect Gmail with the BYO client | `pnpm demo` | NOT RUN | An installed run |
| 3. Draft, edit, approve, undo and send | `pnpm demo` | NOT RUN | An installed run |
| 4. Scheduled send, reply hold, missed window and cancellation | `pnpm demo` | NOT RUN | An installed run |
| 5. Calendar context and revoked secret address | - | POSTPONED | - |
| 6. Disconnect, purge and read-only | `pnpm demo` | NOT RUN | An installed run |
| 7. Slack DM, threaded send, scheduling and uninstall | `pnpm demo` | NOT RUN | An installed run |
| 8. Optional sign-in status | - | OPTIONAL | - |
| 9. Second-device pairing, confirmation, send and revocation | `pnpm pair` | NOT RUN | An installed run |
| 10. Local agent and client surfaces | - | POSTPONED | - |
| 11. Remote clients, kill switch and pending session | - | POSTPONED | - |
| 12. Recovery on another uninitialized machine | `pnpm demo` | NOT RUN | An installed run |
| 13. Real-phone SMS | - | POSTPONED | - |
| 14. Python plugin | - | POSTPONED | - |
