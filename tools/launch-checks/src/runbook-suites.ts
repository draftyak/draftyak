export interface StepSuites {
	readonly step: number;
	/** Clauses that suites prove against fakes: test titles, as their files write them, by file. */
	readonly proved: readonly {
		readonly clause: string;
		readonly tests: Readonly<Record<string, readonly string[]>>;
	}[];
	/** Clauses that no suite proves yet, with the backlog item that brings the missing part. */
	readonly open: readonly { readonly clause: string; readonly item: string }[];
	/** Clauses that the runbook itself calls postponed: no suite is due, and the step doesn't wait. */
	readonly postponed?: readonly string[];
}

/** The owner's installed walkthrough: no fake can prove what waits for it. */
export const ownerItem = "M11.14";

const withdrawnDraft = {
	"apps/hub/test/m4-scheduling/cancel.test.ts": [
		"withdraws a %s item, ends its approval and unlocks its draft",
	],
	"apps/hub/test/m4-scheduling/cancel-claim-race.test.ts": [
		"claims nothing of an item for %s when the cancellation comes first",
	],
};
const readOnlyAccount = {
	"apps/hub/test/outbox/propose-account-fence.test.ts": [
		"refuses a %s account before exposing native proposal DATA",
		"refuses a stored proposal after its account becomes %s",
	],
	"apps/hub/test/outbox/claim.test.ts": ["stores nothing if, while it waits, %s"],
};
const revokedDevice = {
	"apps/hub/test/m4-confirmation/revocation.test.ts": [
		"closes its connections and sends every message it approved back for approval",
	],
	"apps/hub/test/m4-pairing/unknown-peers.heavy.test.ts": [
		"lets an unknown or revoked certificate reach the pairing paths only, window or not",
	],
};
const restoredAuthority = {
	"apps/hub/test/recovery/authority-reset.test.ts": [
		"resets epoch, bootstrap and PIN while preserving identity and device history",
	],
	"apps/hub/test/authz/restore-bootstrap.heavy.test.ts": [
		"bootstraps an existing restored owner once through its installed PIN without inserting another PIN",
	],
	"apps/hub/test/recovery/native-restore-install.heavy.test.ts": [
		"opens from the recovery code alone, with the hub's identity and no device's rights",
	],
};
const restoredItem = {
	"apps/hub/test/recovery/authority-reset.test.ts": [
		"reduces genuine archived proposals in the same held-image authority reset",
	],
};
const nothingToSend = {
	"apps/hub/test/recovery/native-restore-install.heavy.test.ts": [
		"holds nothing approved, claimable or connected from the archive",
	],
};

/**
 * What the suites on this branch prove of each retained step in docs/runbook.md. A clause quotes
 * what the step tells the owner to do or to expect, without markup, and all clauses together leave
 * none of that text out. A tested part isn't enough: a clause stays open while the app doesn't show
 * its window, or while no claim for a send asks the tested check. Rust tests aren't named: a
 * workspace package runs those of the key store, but none runs those of pairing and transport that a
 * clause would need.
 */
export const runbookSuites: readonly StepSuites[] = [
	{
		step: 1,
		proved: [
			{
				clause: "From here on the hub keeps its identity: it never changes it",
				tests: {
					"apps/hub/test/lifecycle/session.test.ts": [
						"creates the hub on a first run and reopens it with the same key",
						"refuses another key without writing, deleting or creating an identity",
					],
					"apps/hub/test/lifecycle/session-adversarial.test.ts": [
						"refuses an incomplete identity record instead of creating another identity",
					],
				},
			},
			{
				clause: "or pairs again without saying so",
				tests: {
					"apps/hub/test/m4-confirmation/confirmation.test.ts": [
						"keeps bootstrap done, and a claim from before it can no longer be confirmed",
					],
				},
			},
		],
		open: [
			{
				clause: "Install the selected candidate through its documented installer and open it",
				item: "M10.5",
			},
			{
				clause:
					"Record every signing or first-run warning that this target shows on the way, or that it shows none. Follow only the documented way past a warning",
				item: ownerItem,
			},
			{ clause: "Choose This computer is my hub", item: "M4.10" },
			{
				clause:
					"Store the shown recovery code privately and set the approval PIN through the native surface",
				item: "M4.10",
			},
			{
				clause: "Do not paste either into a browser, terminal, log or report",
				item: ownerItem,
			},
			{
				clause: "first run completes with the hub on this computer and the PIN set",
				item: "M4.10",
			},
			{
				clause:
					"The recovery material is under the owner's control and nothing in the walkthrough captures it",
				item: ownerItem,
			},
		],
	},
	{
		step: 2,
		proved: [],
		open: [
			{
				clause: "Begin the Gmail BYO-client flow for the owner-controlled test account",
				item: "M5.20",
			},
			{
				clause: "Confirm that the DraftYak disclosure appears before Google consent",
				item: "M5.20",
			},
			{ clause: "Complete consent through the approved flow", item: "M5.18" },
			{ clause: "Inspect the granted scope display for gmail.modify", item: "M5.20" },
			{ clause: "confirm the documented backfill bound", item: "M5.5" },
			{ clause: "the disclosure, scopes", item: "M5.20" },
			{
				clause: "bounded backfill agree with the release's documented behavior",
				item: "M5.5",
			},
		],
	},
	{
		step: 3,
		proved: [
			{
				clause: "verify the correct thread and headers",
				tests: {
					"plugins/channel-gmail/test/approved-reply.test.ts": [
						"reaches Gmail byte for byte in its thread",
					],
				},
			},
			{
				clause: "Undo prevents its pending send",
				tests: withdrawnDraft,
			},
			{
				clause: "No browser or agent action substitutes for the PIN",
				tests: {
					"apps/hub/test/identity/challenges.test.ts": [
						"requires a new challenge after a real wrong PIN and counts exactly one attempt",
						"refuses missing PINs and hostile envelopes without invoking accessors",
					],
					"apps/hub/test/m4-device-routes/absence.test.ts": [
						"has no browser login, consent, agent, tool, host, mobile, MCP or issuer route",
						"refuses postponed routes and kinds with fixed codes",
					],
				},
			},
		],
		open: [
			{
				clause: "Send a synthetic test mail from the second address to the connected account",
				item: "M5.6",
			},
			{ clause: "Produce a draft with a local model", item: "M3.12" },
			{ clause: "with the owner's Anthropic-key setup", item: "M7.4" },
			{ clause: "Edit one draft through the normal surface", item: "M3.12" },
			{ clause: "Approve with the PIN", item: "M4.13" },
			{ clause: "use Undo once within the displayed undo window", item: "M4.15" },
			{ clause: "Approve again", item: "M4.13" },
			{ clause: "Observe the reply at the test recipient", item: "M5.15" },
			{ clause: "using the documented owner inspection surface", item: "M5.22" },
			{
				clause:
					"Freshly approve another synthetic draft, then edit it within the undo window and before it is claimed for sending. Confirm that the edit clears approval and that this draft does not send",
				item: "M4.15",
			},
			{ clause: "the later approval produces the intended reply", item: "M5.15" },
			{ clause: "an edit clears approval", item: "M4.15" },
		],
	},
	{
		step: 4,
		proved: [
			{
				clause: "with a claim-time Date",
				tests: {
					"apps/hub/test/outbox/claim.test.ts": [
						"stores the approved message, rendered with this claim's own stamp",
					],
					"apps/hub/test/outbox/renderers/gmail-rfc5322.test.ts": [
						"matches the independently pinned ASCII MIME and entire outer-wire hash",
					],
				},
			},
			{
				clause: "no send",
				tests: {
					"apps/hub/test/outbox/claim.test.ts": [
						"holds back a scheduled item that waits for it (%s)",
					],
				},
			},
			{
				clause: "confirm that nothing was sent late",
				tests: {
					"apps/hub/test/m4-scheduling/missed-window.test.ts": [
						"needs a new approval after the hub was %s",
						"is claimable only while the window is open",
					],
				},
			},
			{
				clause: "Verify that the reply never sends and its draft becomes editable again",
				tests: withdrawnDraft,
			},
			{
				clause: "no early, late or duplicate delivery occurs",
				tests: {
					"apps/hub/test/outbox/claim-state.test.ts": [
						"claims from the first to the last millisecond of the window and undoes a later error",
					],
					"apps/hub/test/outbox/claim.test.ts": ["lets one of two simultaneous claims win"],
					"apps/hub/test/outbox/settle.heavy.test.ts": [
						"a hub killed at '$stage' agrees with itself after the restart and sends nothing twice",
					],
				},
			},
		],
		open: [
			{ clause: "Schedule a Gmail reply 3 minutes ahead", item: "M4.15" },
			{
				clause:
					"Accept the one-time This computer must be awake with DraftYak running at send time acknowledgement",
				item: "M4.15",
			},
			{
				clause:
					"Check that the approval window shows the local time, zone, UTC offset, relative time, lateness deadline and availability line",
				item: "M4.12",
			},
			{ clause: "Observe one reply within its window", item: "M5.16" },
			{ clause: "Accepted by Gmail", item: "M5.15" },
			{
				clause: "Schedule a reply 5 minutes ahead with Hold if someone replies first",
				item: "M4.15",
			},
			{ clause: "Reply from the second address before the send", item: "M5.16" },
			{ clause: "Observe NEEDS_REAPPROVAL with its reason", item: "M5.16" },
			{
				clause:
					"Schedule a reply 3 minutes ahead, choose tray Quit, and inspect the dialog's scheduled-item list. Quit anyway",
				item: "M4.16",
			},
			{ clause: "Restart 20 minutes later. Observe Missed", item: "M2.7" },
			{
				clause:
					"Schedule one more reply. Cancel it from the installed desktop Scheduled view or with the documented bundled CLI command for this candidate",
				item: "M4.15",
			},
			{
				clause:
					"If neither cancellation path is available, record the installed observation as pending",
				item: ownerItem,
			},
			{ clause: "all four independent observations hold", item: "M5.16" },
		],
	},
	{
		step: 6,
		proved: [
			{
				clause: "Confirm that no send path",
				tests: {
					...readOnlyAccount,
					"plugins/channel-gmail/test/broker-profile.test.ts": [
						"leave a read-only account the plugin's reads under %s",
					],
				},
			},
			{ clause: "Read-only mode can neither send nor schedule", tests: readOnlyAccount },
		],
		open: [
			{ clause: "Schedule a synthetic item, then disconnect Gmail", item: "M5.14" },
			{
				clause:
					"Check the list of affected items, their cancellation and completion of the documented purge",
				item: "M5.14",
			},
			{ clause: "Reconnect read-only", item: "M5.20" },
			{ clause: "no Schedule option are available", item: "M4.15" },
			{
				clause: "disconnect cancels the pending item and the purge completes",
				item: "M5.14",
			},
		],
	},
	{
		step: 7,
		proved: [],
		open: [
			{
				clause:
					"Create the Slack app from the supplied manifest link through the documented owner flow",
				item: "M6.9",
			},
			{ clause: "A second test user sends a DM", item: "M6.8" },
			{
				clause:
					"Draft and approve a threaded reply. Verify it posts as the owner in the correct thread",
				item: "M6.8",
			},
			{
				clause: "Schedule a message 5 minutes ahead and observe exactly one post inside its window",
				item: "M6.8",
			},
			{
				clause:
					"Schedule another message in a test channel. Have the second user rename that channel before the send is due. Observe NEEDS_REAPPROVAL and no post",
				item: "M6.8",
			},
			{ clause: "Uninstall the app and verify the documented purge completes", item: "M6.8" },
			{
				clause: "the DM arrives and the approved reply posts once, as the owner, in its thread",
				item: "M6.8",
			},
			{ clause: "The scheduled message posts once, inside its window", item: "M6.8" },
			{
				clause: "The message for the renamed channel moves to NEEDS_REAPPROVAL and never posts",
				item: "M6.8",
			},
			{
				clause: "Uninstalling cancels what is still queued and purges the stored Slack data",
				item: "M6.8",
			},
			{
				clause:
					"The M6 fakes cover the other changed facts: an archived or newly shared channel, member growth and a new reply",
				item: "M6.8",
			},
		],
	},
	{
		step: 9,
		proved: [
			{
				clause: "pair over the local network",
				tests: {
					"apps/hub/test/m4-pairing/advertised.heavy.test.ts": [
						"pairs a device through the advertised address and not through the hub's own",
					],
				},
			},
			{
				clause:
					"Try to open the hub and approve another synthetic draft from it, and verify that both are refused",
				tests: revokedDevice,
			},
			{
				clause:
					"The second device can approve only after the first machine confirms it with the PIN",
				tests: {
					"apps/hub/test/m4-confirmation/confirmation.test.ts": [
						"gives a claimed device nothing until an approver signs and enters the PIN",
						"refuses a missing or wrong PIN and never takes that statement again",
					],
				},
			},
			{
				clause: "After revocation the hub refuses every request from that device",
				tests: revokedDevice,
			},
			{
				clause: "The M1b and M4 suites cover a wrong key and a replayed proof",
				tests: {
					"apps/hub/test/identity/pairing-windows.test.ts": [
						"refuses an invalid claim authenticator and rejects replay after a genuine exchange",
					],
					"apps/hub/test/m4-pairing/connection-binding.heavy.test.ts": [
						"refuses the owner's desktop when its certificate has another key",
						"accepts a claim only over this connection, for its certificate and this window's secret",
					],
					"apps/hub/test/m4-pairing/windows.heavy.test.ts": [
						"admits one claim, takes its reveal on that connection only, and replays nothing",
					],
				},
			},
		],
		open: [
			{
				clause:
					"On the second machine, choose Connect to a hub, paste the pairing code from the first machine",
				item: "M4.11",
			},
			{ clause: "Compare the code shown on both machines", item: "M4.11" },
			{ clause: "confirm the device from the first machine with the PIN", item: "M4.13" },
			{
				clause: "Approve a synthetic send from the confirmed device and observe its result",
				item: "M4.13",
			},
			{ clause: "Revoke that device from the first machine", item: "M4.14" },
			{
				clause: "pairing completes only when both machines show the same code",
				item: "M4.11",
			},
			{ clause: "its approved message arrives once", item: "M5.15" },
		],
	},
	{
		step: 12,
		proved: [
			{
				clause:
					"Confirm bootstrap reopens once, the restore epoch changes and old devices need confirmation again",
				tests: restoredAuthority,
			},
			{ clause: "Observe the restored item in NEEDS_REAPPROVAL", tests: restoredItem },
			{ clause: "Confirm that the restored item never sends", tests: nothingToSend },
			{
				clause: "bootstrap reopens once and the restore epoch changes",
				tests: restoredAuthority,
			},
			{
				clause:
					"Devices paired with the first hub need confirmation again, and approvals use the new PIN",
				tests: restoredAuthority,
			},
			{ clause: "The restored item is NEEDS_REAPPROVAL", tests: restoredItem },
			{ clause: "never sends from the restored hub", tests: nothingToSend },
			{
				clause: "The item cancelled on the first machine does not send there either",
				tests: {
					"apps/hub/test/m4-scheduling/cancel-claim-race.test.ts": [
						"claims nothing of an item for %s when the cancellation comes first",
					],
				},
			},
		],
		open: [
			{ clause: "Schedule a synthetic item on the first machine", item: "M4.15" },
			{
				clause: "Choose Back up now, approve with the PIN, and save through the native dialog",
				item: "M10.7",
			},
			{ clause: "cancel the item on the first machine", item: "M4.15" },
			{
				clause:
					"Use the second machine's uninitialized target and the documented restore surface with the recovery code",
				item: "M10.7",
			},
			{
				clause:
					"Keep the code and backup private; do not pass the code in an argument, environment variable, browser field or report",
				item: ownerItem,
			},
			{ clause: "Set the required new PIN through the native flow", item: "M10.7" },
			{
				clause: "with the warning that the previous hub may still send it",
				item: "M10.7",
			},
			{ clause: "Repeat with two machines per target OS", item: "M2.21" },
			{ clause: "once across a pair of different target OSes", item: ownerItem },
			{ clause: "warns that the previous hub may still send it", item: "M10.7" },
		],
		postponed: ["MCP grant and token revocation and tool and SMS state are postponed"],
	},
];
