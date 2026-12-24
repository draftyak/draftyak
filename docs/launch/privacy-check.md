# Privacy destination check

The addresses that DraftYak contacts in this release, what makes it do so, and
the row of [PRIVACY.md](../../PRIVACY.md) that discloses each. The `privacy`
check holds recorded connection attempts against this table. Its commands and
the format of a capture are in the
[launch-checks README](../../tools/launch-checks/README.md#privacy-destinations).

**No recorded attempt has been held against this table yet.** A row says what
the release may do, not what was seen. No product code makes a capture yet: the
recorder's hooks in the hub's plugin supervisor and broker (M2.16 and M2.17) are
still missing. The recorder watches single components so far, so even a complete
check is component evidence only, not release evidence.

## What a pass means

Every recorded address is in this table, for its trigger and its caller, and
every address in the table was tried. That does not show that PRIVACY.md
discloses an address, because it names groups of hosts, not single ones. **A
person has to check each address here against its row there.** The check keeps a
list of the addresses under each row too, so a new one needs an edit in
`tools/launch-checks/src/privacy.ts` as well as here. It compares nothing with
the Security Center.

## Reading the table

- **Trigger** is one thing that the owner or the app does. Each needs a capture
  of its own, so an address that is fine for one trigger stays refused for
  another.
- **Caller** is `hub`, or the bundled plugin that the hub connects for. A capture
  has to watch the hub and every plugin that belongs to the PRIVACY.md row, also
  one that should contact nothing.
- **Host, port and transport** are one exact address. `*.slack.com` stands for
  the socket address that Slack hands out. DraftYak accepts `slack.com` or a name
  below it there, but only a name below it counts for this row. A row that says
  `open` waits for its address and keeps the check from passing.
- **PRIVACY family** is the first cell of a row in PRIVACY.md. If any part of
  that row changes, the check fails until its triggers have been looked at again.

What the less obvious triggers mean:

- `gmail-user-action` opens a message whose text is not cached, archives or
  labels one, or marks it as read. `slack-user-action` only opens one, because
  archiving and read marks stay in the hub. `gmail-draft-read` fetches a message
  that a draft needs.
- A `preflight` runs about 15 minutes before a scheduled send. A `claim-check`
  is the last look at the conversation, right before a send leaves.
- The hub itself makes the request of a `send`. Its plugin has to be watched too,
  so an attempt of the plugin's own fails. An `uncertain-send` looks for a message
  whose send ended without a clear answer.
- At `slack-connect`, the hub and the plugin each ask Slack whom the token belongs
  to.
- A `probe` lists the models of a provider or local server, or tests one.
- An `auto-draft` starts by itself, where the owner has turned that on.

## Destinations

| Trigger | Caller | Host | Port | Transport | PRIVACY family |
|---|---|---|---|---|---|
| gmail-connect | hub | open | open | open | Account provider's authorization and token hosts |
| gmail-refresh | hub | open | open | open | Account provider's authorization and token hosts |
| gmail-preflight | hub | open | open | open | Account provider's authorization and token hosts |
| gmail-disconnect | hub | open | open | open | Account provider's authorization and token hosts |
| slack-disconnect | hub | slack.com | 443 | tcp | Account provider's authorization and token hosts |
| gmail-first-sync | channel-gmail | gmail.googleapis.com | 443 | tcp | Gmail account's provider hosts |
| gmail-later-sync | channel-gmail | gmail.googleapis.com | 443 | tcp | Gmail account's provider hosts |
| gmail-user-action | channel-gmail | gmail.googleapis.com | 443 | tcp | Gmail account's provider hosts |
| gmail-draft-read | channel-gmail | gmail.googleapis.com | 443 | tcp | Gmail account's provider hosts |
| gmail-preflight | channel-gmail | gmail.googleapis.com | 443 | tcp | Gmail account's provider hosts |
| gmail-claim-check | hub | gmail.googleapis.com | 443 | tcp | Gmail account's provider hosts |
| gmail-send | hub | gmail.googleapis.com | 443 | tcp | Gmail account's provider hosts |
| gmail-uncertain-send | channel-gmail | gmail.googleapis.com | 443 | tcp | Gmail account's provider hosts |
| slack-connect | hub | slack.com | 443 | tcp | Slack account's API and Socket Mode hosts |
| slack-connect | channel-slack | slack.com | 443 | tcp | Slack account's API and Socket Mode hosts |
| slack-first-sync | channel-slack | slack.com | 443 | tcp | Slack account's API and Socket Mode hosts |
| slack-later-sync | channel-slack | slack.com | 443 | tcp | Slack account's API and Socket Mode hosts |
| slack-later-sync | channel-slack | *.slack.com | 443 | tcp | Slack account's API and Socket Mode hosts |
| slack-user-action | channel-slack | slack.com | 443 | tcp | Slack account's API and Socket Mode hosts |
| slack-preflight | hub | slack.com | 443 | tcp | Slack account's API and Socket Mode hosts |
| slack-preflight | channel-slack | slack.com | 443 | tcp | Slack account's API and Socket Mode hosts |
| slack-claim-check | hub | slack.com | 443 | tcp | Slack account's API and Socket Mode hosts |
| slack-send | hub | slack.com | 443 | tcp | Slack account's API and Socket Mode hosts |
| slack-uncertain-send | channel-slack | slack.com | 443 | tcp | Slack account's API and Socket Mode hosts |
| anthropic-probe | ai-messages-api | api.anthropic.com | 443 | tcp | Chosen AI provider or local model host |
| anthropic-draft | ai-messages-api | api.anthropic.com | 443 | tcp | Chosen AI provider or local model host |
| openai-probe | ai-responses-api | api.openai.com | 443 | tcp | Chosen AI provider or local model host |
| openai-draft | ai-responses-api | api.openai.com | 443 | tcp | Chosen AI provider or local model host |
| local-model-draft | ai-chat-completions | 127.0.0.1 | 11434 | tcp | Chosen AI provider or local model host |
| local-model-draft | ai-chat-completions | 127.0.0.1 | 1234 | tcp | Chosen AI provider or local model host |
| local-model-draft | ai-chat-completions | 127.0.0.1 | 8080 | tcp | Chosen AI provider or local model host |
| local-model-draft | ai-chat-completions | 127.0.0.1 | 9931 | tcp | Chosen AI provider or local model host |
| local-model-draft | ai-chat-completions | 127.0.0.1 | 8000 | tcp | Chosen AI provider or local model host |
| auto-draft | ai-chat-completions | 127.0.0.1 | 11434 | tcp | Chosen AI provider or local model host |
| auto-draft | ai-chat-completions | 127.0.0.1 | 1234 | tcp | Chosen AI provider or local model host |
| auto-draft | ai-chat-completions | 127.0.0.1 | 8080 | tcp | Chosen AI provider or local model host |
| auto-draft | ai-chat-completions | 127.0.0.1 | 9931 | tcp | Chosen AI provider or local model host |
| auto-draft | ai-chat-completions | 127.0.0.1 | 8000 | tcp | Chosen AI provider or local model host |
| auto-draft | ai-messages-api | api.anthropic.com | 443 | tcp | Chosen AI provider or local model host |
| auto-draft | ai-responses-api | api.openai.com | 443 | tcp | Chosen AI provider or local model host |
| local-model-probe | ai-chat-completions | 127.0.0.1 | 11434 | tcp | Configured local AI probe address |
| local-model-probe | ai-chat-completions | 127.0.0.1 | 1234 | tcp | Configured local AI probe address |
| local-model-probe | ai-chat-completions | 127.0.0.1 | 8080 | tcp | Configured local AI probe address |
| local-model-probe | ai-chat-completions | 127.0.0.1 | 9931 | tcp | Configured local AI probe address |
| local-model-probe | ai-chat-completions | 127.0.0.1 | 8000 | tcp | Configured local AI probe address |

## Not in the table

- **Google's sign-in and token hosts** are the open rows. The owner settles the
  final list in PRIVACY.md.
- **The link between a paired desktop and its hub** has no row in PRIVACY.md yet,
  which is an open owner item there.
- **An address that the owner enters**, such as a model server on the local
  network, differs per installation. No capture may contain one.
- **`www.googleapis.com`** passes the hub's request rules for Gmail, but nothing
  calls it. An attempt there fails the check.
- **Reads from Slack for a draft** have no trigger, because PRIVACY.md does not
  disclose any.
- **The hub's check after a suspected Slack revocation**, an `auth.test` request
  to `slack.com`, is planned in the [Slack milestone](../roadmap/m6.md). It has no
  trigger, because PRIVACY.md does not name it, so an attempt fails the check.
- **Update checks and postponed features** have no trigger, so any attempt of
  theirs fails.
- **A page that opens in the owner's browser**, such as Slack's app setup, is not
  DraftYak's own connection, so the recorder cannot see it.
