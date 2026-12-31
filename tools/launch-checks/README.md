# Launch metadata checks

This private package checks the repository's current contribution metadata. It
does not require a product SDK, generated API reference or documentation site.

From the repository root:

```sh
pnpm --filter @draftyak/launch-checks --fail-if-no-match typecheck
pnpm --filter @draftyak/launch-checks --fail-if-no-match test
pnpm --filter @draftyak/launch-checks --fail-if-no-match metadata
```

The metadata command checks all six issue forms, their defined labels, the issue
chooser, PR review checkboxes, contributor guidance and effective CODEOWNERS
coverage. Field types must be supported scalar strings. Required form fields must
be interactive; Markdown cannot replace an input or the required bug-report
privacy acknowledgement. Undefined or duplicate
labels, ambiguous YAML and a later ownership override that removes the required
owner fail the check. Required PR checkboxes must be top-level Markdown task-list
items with an ASCII space or tab after the closing marker, outside code fences,
indented code and HTML comments. Fence contents stay literal, including comment
markers. This bounded policy conservatively refuses
HTML-style tags and declaration/processing prefixes outside fences/comments;
put literal examples in a fence. This includes CDATA and incomplete openers.
Comment openers outside fences must begin a line with at most three spaces;
embedded or indented-code openers are refused instead of parsing inline Markdown.
Backtick fence information containing another backtick is refused. Closing fences
allow only ASCII spaces/tabs after their delimiters.

The CLI accepts one repository-root argument, optionally after `--`:

```sh
node tools/launch-checks/src/metadata-cli.ts .
```

It reads only the named metadata inputs and Git's tracked-path names. Inputs must
be regular files under an unlinked worktree root, with no linked path components,
and each must be smaller than 3 MiB. YAML aliases, non-string keys, duplicate keys,
unknown tags, multiple documents, parse warnings and invalid syntax are refused. Success exits
0, structural problems exit 1, and invalid invocation or unreadable/unsafe inputs
exit 2. Diagnostics identify rules and repository-relative names, without echoing
file contents or filesystem exception details. It never changes repository
settings, creates public issues or contacts a service.

Ownership follows the last matching CODEOWNERS rule for the supported rooted
paths and glob stars. Unsupported syntax fails explicitly. Representative direct
and nested paths check declared security boundaries; all actual tracked security
paths are also checked, including conditional bounded-files, lookup-core and hub
listeners paths when present. These conditional checks do not claim that their
implementations have arrived. The grammar is a deliberately limited repository
policy, not a validator for every possible CODEOWNERS feature or account's review
permissions.

A passing metadata audit does not prove working product setup, an SDK/channel
walkthrough, launch readiness, legal approval or owner acceptance. The initial
desktop pilot bundles first-party plugins; the plugin-author kit and third-party
installation are postponed. M11.2b reconciles actual retained M1.25 contributor/setup
additions after they reach this branch. The canonical plugin-author/channel
walkthrough belongs to postponed documentation and requires real future
implementations. Later documentation and launch commands are introduced with
their own implementations.

## Static community audit

`pnpm --filter @draftyak/launch-checks --fail-if-no-match community` reuses the
metadata audit and checks the named community documents, approved Apache-2.0
text, required sections/disclosures and current installer claims. Explicit
postponed-feature references remain allowed. The CLI takes one repository root,
optionally after `--`: `node tools/launch-checks/src/community-cli.ts .`.

Inputs and file link targets must be regular files below the same unlinked
repository root, each smaller than 3 MiB. Direct tracked directory targets are
checked for existence without traversal; they cannot supply fragments.
It checks at most 256 direct
links; it neither recursively crawls target links nor fetches external URLs.
The bounded Markdown subset supports inline links, full reference and defined
shortcut links with single-line target definitions, and ATX-heading fragments
with duplicate suffixes.
Encoded root escapes, linked paths, reserved paths, ambiguous schemes, malformed
links and unsupported HTML links refuse. Missing files/sections/targets/fragments
are structural problems. File contents and filesystem errors are not echoed.
Exit codes follow metadata: 0 success, 1 structural problems, 2 invalid invocation
or unreadable/unsafe inputs. Fenced examples/comments cannot supply disclosures.

This is a static document audit, not rendered-document conformance, a policy
interpretation, installer validation or runtime/legal/platform/accessibility
acceptance. Unresolved actual destinations and owner decisions remain separate.
The base snapshot without a root README is a real failing input. Adding the
partial project overview does not by itself satisfy the required quickstarts,
sections, tray, reopen or autostart guidance; those documentation obligations
remain open. The audit creates no placeholders or evidence-result format.

## Documentation site

`docs` checks the [documentation site](../../apps/docs/README.md) after it was
built. It never opens another site:

```sh
pnpm --filter @draftyak/docs --fail-if-no-match run build
pnpm --filter @draftyak/launch-checks --fail-if-no-match run docs
pnpm --filter @draftyak/launch-checks --fail-if-no-match run docs -- --release
```

It reads the HTML and CSS in `apps/docs/dist` the way a browser does and refuses:

- a link whose page, file or fragment is missing, or differs in letter case;
- a script, style, font, image or frame that is missing or comes from another
  server;
- a base URL, an unusual scheme, credentials in a URL, a malformed or ambiguous
  address and a path that leaves the site.

The HTTP and mail links of a page are only counted. Requests that a script makes
while it runs are not checked. A folder that contains a link or special file, no
pages, or an HTML or CSS file over 10 MiB is refused as a whole.

The user pages in `apps/docs/src/required-pages.ts` that the site doesn't have
are listed each time. They fail the check only with `--release`.

Exit code 0 means no problem, 1 means problems or, with `--release`, a missing
page, and 2 means wrong arguments or a site that can't be read.

## Privacy destinations

`privacy` holds recorded connection attempts against the
[table of declared destinations](../../docs/launch/privacy-check.md), and that
table against the five destinations that [PRIVACY.md](../../PRIVACY.md)
discloses for this release:

```sh
pnpm --filter @draftyak/launch-checks --fail-if-no-match run privacy -- --document-only
pnpm --filter @draftyak/launch-checks --fail-if-no-match run privacy
pnpm --filter @draftyak/launch-checks --fail-if-no-match run privacy -- --captures captures.json
```

`--document-only` checks the table alone. Every trigger needs a row under each
destination that discloses it, with a known caller and either `open` or an
address that `src/privacy.ts` lists for that destination, so a new address needs
an edit there and in the table. A new, changed or removed row in PRIVACY.md fails
until the triggers, plugins and addresses in `src/privacy.ts` have been held
against it again. Fences and HTML in PRIVACY.md fail too, because they can hide a
row. A pass says nothing about traffic.

Without options, every trigger is listed as having no capture. `--captures` reads
one capture per trigger:

```json
{
  "version": 1,
  "commit": "0123456789abcdef0123456789abcdef01234567",
  "captures": [
    {
      "trigger": "gmail-send",
      "observers": [
        { "id": "outbox", "caller": { "kind": "hub", "instanceId": "hub" } },
        { "id": "gmail", "caller": { "kind": "plugin", "instanceId": "channel-gmail" } }
      ],
      "result": "what the recorder's finish() returned"
    }
  ]
}
```

- `commit` is the full ID of the checked-out commit, with no tracked file
  changed since.
- `observers` lists everything that watched the run. An `instanceId` is a caller
  from the table: `hub`, or a plugin's name with the kind `plugin`. The file does
  not decide who has to be there. `src/privacy.ts` does: the hub, and the plugins
  that it names for the trigger's row of PRIVACY.md, also those that should contact
  nothing. Where several observers watch one caller, list them all, because the
  check cannot tell that one is missing.
- `result` goes through the [egress recorder's](../egress-recorder/README.md) own
  reader, which has to find these observers complete, each with a clean canary
  scan. A result holds no commit and no time, so the check cannot tell whether it
  comes from this commit.

A trigger passes when its capture watches those callers and holds at least one
attempt, every attempt has a declared caller and address, and every declared
address was attempted. Refused and failed attempts count like any other. An
`open` row never passes.

A pass means that the recorded addresses are in the table. PRIVACY.md names
groups of hosts, not single ones, so a person has to check each address in the
table against its row there. The check compares nothing with the Security Center.
No product code makes a capture yet: the recorder's hooks in the hub's plugin
supervisor and broker (M2.16 and M2.17) are still missing.

The file is strict UTF-8 JSON of at most 4 MiB in a regular file, with no link on
the way to it. A relative path starts in the folder that you call pnpm from.

Exit code 0 means a sound table and, unless `--document-only` is given, that every
trigger passed. Exit code 1 means a problem in the table, PRIVACY.md or a capture,
and 2 means wrong arguments or refused input. Diagnostics name the trigger, the
rule and the table's line, never an address or other text from a capture.

Every output says `component only, not release evidence`: the recorder does not
yet see connections that are opened outside the component under test.

## Release runbook

`runbook` checks the owner's [release runbook](../../docs/runbook.md) and how
much of its fake walkthrough has passed:

```sh
pnpm --filter @draftyak/launch-checks --fail-if-no-match run runbook -- --document-only
pnpm --filter @draftyak/launch-checks --fail-if-no-match run runbook
pnpm --filter @draftyak/launch-checks --fail-if-no-match run runbook -- --results results.json
```

`--document-only` checks the document: the 14 steps in order, the six parts of
each retained step, the postponed and optional marks, the three platform
sections, and a step matrix that agrees with them. A step runs to the next `##`
heading, whatever sub-headings it has. Each `pnpm` command must exist in the
workspace or be called unavailable right behind it. One with `--filter` also
needs `run`; otherwise pnpm's own `issues`, `docs` and other commands win over a
package's script. A pass says nothing about the steps themselves.

Without options, every retained step is listed as open. `--results` reads a
report of fake walkthroughs:

```json
{
  "version": 1,
  "commit": "0123456789abcdef0123456789abcdef01234567",
  "results": [
    {
      "step": 3,
      "target": "linux-x64",
      "platform": "linux-x64",
      "command": "pnpm demo",
      "outcome": "fake-passed"
    }
  ]
}
```

- `commit` is the full ID of the checked-out commit, with no tracked file
  changed since.
- `target` is the release target that the row speaks for and `platform` is where
  the command ran: `win32-x64`, `darwin-arm64` or `linux-x64`. A pass counts only
  when the two are equal.
- `command` is one that the runbook's matrix names for the step, and it exists at
  that commit.
- `outcome` is `fake-passed`, `fake-failed` or `real-machine-pending`.

The report is strict UTF-8 JSON of at most 16 KiB in a regular file, with no link
on the way to it. A relative path starts in the folder that you call pnpm from.
Unknown fields and values, a second row for a step and target, and rows for
postponed or optional steps are refused.

Exit code 0 means a sound document and, unless `--document-only` is given, a fake
pass for every retained step on all three targets. Exit code 1 means document
problems or open steps, and 2 means wrong arguments or refused input. Diagnostics
name the step and the rule, never the report's text.

The checker cannot tell whether a command really ran. Every summary says
`"installedCandidateChecks":"required"`, because no fake result replaces the
owner's walkthrough of the installed release candidate.

## Suites behind the runbook

`runbook:fake` runs the suites that are tied to the retained steps and writes the
report that `runbook -- --results` reads:

```sh
pnpm build
pnpm --filter @draftyak/launch-checks --fail-if-no-match run runbook:fake -- --report ../fake.json
pnpm --filter @draftyak/launch-checks --fail-if-no-match run runbook:fake -- --report ../step-6.json --step 6
```

[`src/runbook-suites.ts`](src/runbook-suites.ts) splits what each step tells the
owner to do and to expect into clauses in the runbook's own words. Prerequisites,
the estimate, failure and cleanup have none. A clause names the tests that prove
it against fakes, or the backlog item that brings such a test. What the runbook
itself calls postponed is listed apart, and no step waits for it.

The command first checks that the clauses leave nothing else of the step out, and
that each named test belongs to a workspace package and runs on all three targets.
It refuses a test that stands behind a condition, and a file with a test that is
switched off, has a tag that leaves out a target or returns early by platform.
It also refuses the suites of a package whose own `vitest.config.ts` chooses
tests. The hub's may, in exactly the lines that share its tests between two CI
jobs: the command gives no suite their variable, `DRAFTYAK_HUB_MAIL_TESTS`, so
they leave nothing out.

It then runs one package at a time through that package's own `test` or
`test:heavy` script, for at most 15 or 45 minutes each. It needs a clean checkout,
a new report file outside it and no `DRAFTYAK_ENV_LIVE`. Without `--slow`, slow
suites are named and left out.

Leave the checkout alone until the command ends. It stops when a package's run
ends in a changed checkout or when another commit was checked out meanwhile, even
if you went back. A file that was changed and restored in between goes unnoticed.

A step is `fake-passed` only when every clause has a suite and every suite ran
and passed. A failed, killed or timed-out suite makes it `fake-failed`. When only
the owner's own clauses (M11.14) are open, it is `real-machine-pending`. Otherwise
it gets no result: a suite was left out, ran no test or skipped one, or a clause
still waits for another item.

Exit code 0 means that every chosen step is walked and 1 that at least one isn't.
Exit code 2 means wrong arguments, refused input or an interrupted run; then
there is no report.

## Threat ledger

`threats` checks the [threat ledger](../../docs/threat-model.md) and the evidence
that is bound to its rows:

```sh
pnpm --filter @draftyak/launch-checks --fail-if-no-match run threats
pnpm --filter @draftyak/launch-checks --fail-if-no-match run threats -- --structure-only
```

The ledger describes the evidence format. It is read from the working tree, and
the tests that it names are read from the checked-out commit. Their recorded
commits must be in the local history, so a shallow clone leaves those rows open.
`--structure-only` checks the document alone and is not a release pass.

Exit code 0 means a sound document with no open row; with `--structure-only`,
open rows are listed but do not count. Exit code 1 means document problems or
open rows, and 2 means wrong arguments or refused input. Each diagnostic gives a
line, a rule and the row's ID, never the document's text.
