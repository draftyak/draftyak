# M7 Sign in with ChatGPT owner check

This check signs a real ChatGPT account in to DraftYak, drafts on its plan, lets
the sign-in outlive its first access token, disconnects and signs in again. It is
step 8 of the launch checks. It needs a real ChatGPT plan, so it never runs in CI.
What it says about ChatGPT's pages and timings comes from
[ADR 0009](../adr/0009-s07-siwc-sign-in-with-chatgpt.md).

The check is **BLOCKED** until every line of the readiness section holds. Don't
replace a missing part with a hand-made token, an approval in the browser or a
build that skips the PIN.

Allow about 25 minutes at the computer with the setup, a pause of a little over
two hours between two drafts, and 10 minutes more for a hub with no browser.
These are planning estimates; record the actual times.

## Setup

1. **The plan.** Use the ChatGPT account whose plan DraftYak may draw on, on
   ChatGPT Plus or Pro. Read the
   [Sign in with ChatGPT Terms](https://openai.com/policies/sign-in-with-chatgpt-terms/)
   once before the first sign-in.
2. **Room in the plan.** Open <https://chatgpt.com/settings/usage>. Every app that
   uses the plan draws on the same limits. If one is used up, every draft is
   refused: wait for the reset, or turn on "Allow other apps to use credits after
   reaching your usage limit" if DraftYak may spend credits. DraftYak never changes
   that setting.
3. **DraftYak.** Install the build being tested on the computer whose browser you
   will use. Set its PIN and unlock it. In the AI routing screen, add an AI
   instance that signs in with ChatGPT.
4. **A made-up conversation.** Drafting sends the conversation's text to OpenAI, so
   use one that holds nothing personal.
5. **Port 1455.** The sign-in's answer comes back to `127.0.0.1:1455` on the hub's
   computer. Close any other sign-in that uses the port, such as Codex's. The port
   is free when the command for your system prints nothing:

   ```powershell
   Get-NetTCPConnection -LocalPort 1455 -State Listen -ErrorAction SilentlyContinue
   ```

   ```sh
   lsof -nP -iTCP:1455 -sTCP:LISTEN
   ```

Never paste the sign-in address into a chat, a ticket or a report. It belongs to
one sign-in and can hold your account's address.

## Readiness

If one of these doesn't hold, record **BLOCKED** with its name and stop.

- The automated checks passed at the commit being tested, those of the sign-in
  packages included.
- The routing screen shows "Continue with ChatGPT" for the new instance.
- The drafting screen can ask for a suggestion in the made-up conversation.
- For a hub with no browser: `draftyak help` lists `siwc-sign-in` and
  `siwc-disconnect`.

Before the owner runs this check, the implementer goes through it once with the
test servers and corrects every step whose screen or command differs. When this
page was written, the routing and drafting screens, the app's sign-in and
disconnect and the two commands weren't built yet.

## The check

| Step and estimated time | Action | What you see | If it fails |
|---|---|---|---|
| 1. Start, 1 minute | In the routing screen, choose "Continue with ChatGPT". Read the approval window and enter your PIN. | The window names the instance, says that this is a first sign-in, and shows the hosts `auth.openai.com` and `api.openai.com`. After the PIN, your browser opens at `auth.openai.com`. | If the browser opens at any other host, close it, don't sign in, and stop the check. For a line about port 1455, see the table below. |
| 2. Sign in, 1-4 minutes | Choose the account, keep the name "DraftYak", read the access page and choose "Continue". | Three pages: "Use ChatGPT to sign in to DraftYak"; "Connect your DraftYak to ChatGPT"; and "Connect DraftYak to ChatGPT", which lists your identity and "Allow DraftYak to consume usage from your ChatGPT Plan's limits." Then "DraftYak received the sign-in. You can close this tab." | If the access page lists anything else, such as chat history or files, close it and stop the check. On "Oops, an error occurred!", choose "Try again" once. |
| 3. The result, 1 minute | Go back to DraftYak. Then open the Security Center's list of destinations. | "Signed in with ChatGPT. ChatGPT plan usage is on." The routing screen shows your account's address and a "Disconnect" control. The list has `auth.openai.com` and `api.openai.com` for the instance. | Record what is missing or different. |
| 4. A draft, 2 minutes | Ask for a suggestion in the made-up conversation. | A suggestion within about 15 seconds, the label "Using ChatGPT plan" and a "Manage usage" link. No message goes out. | For a refusal, see the table below. If a message went out, stop the check. |
| 5. The usage page, 1 minute | Choose "Manage usage". | DraftYak shows the host `chatgpt.com`, then the browser opens <https://chatgpt.com/settings/usage>. | Stop the check if another address opens. |
| 6. The pause, over 2 hours | Leave DraftYak running, and don't draft with this instance for at least 2 hours and 10 minutes. | The routing screen still shows the account as signed in. | Record the time and what changed. |
| 7. A draft after the pause, 2 minutes | Ask for a suggestion again. | A suggestion, with no new sign-in. The first access token ended an hour after the sign-in, so this draft ran on a renewed one. | If DraftYak asks you to sign in again, record how long the pause was. Sign in, then repeat steps 6 and 7 with a pause of 65 minutes. |
| 8. Disconnect, 1 minute | Choose "Disconnect" and enter your PIN. | "Disconnected. OpenAI confirmed the revocation." The button "Continue with ChatGPT" is back. | If OpenAI didn't confirm it, do what the notice says, and record it. |
| 9. Sign in again, 2 minutes | Choose "Continue with ChatGPT" and the same account. Then open ChatGPT's Settings > Security and login > Sign in with ChatGPT. | Signed in again, with plan usage on. ChatGPT lists one DraftYak entry, not two. | If you removed DraftYak in ChatGPT after step 8, ChatGPT may no longer accept its registration. Sign in once more. |
| 10. After a removal, 2-7 minutes | Choose "Disconnect" and enter your PIN. In the same ChatGPT settings, remove DraftYak. Then choose "Continue with ChatGPT" and the same account. | ADR 0009 doesn't say yet where ChatGPT refuses a registration that was removed. Write down which it is: DraftYak says "ChatGPT no longer accepts DraftYak's registration. Sign in again to register anew."; ChatGPT's own page refuses it, and DraftYak's sign-in closes after 5 minutes; or the sign-in works. | After DraftYak's line, sign in once more: ChatGPT asks for the name again. After a refusal on ChatGPT's page, try once more. If it comes again, record it, then remove the AI instance in the routing screen and add it again. |
| 11. The end, 1 minute | Keep the sign-in, or disconnect and remove DraftYak in the same ChatGPT settings. | DraftYak and ChatGPT show the same: signed in, or neither. | Record the difference. |

## A hub with no browser

Use this for a hub that runs as a service on a computer without a browser, while
the app can't sign in for such a hub: the routing screen then shows a command
instead of the button. You need an SSH login on the hub's computer as the user
that runs DraftYak's commands, and port 1455 free on both computers. Allow about
10 minutes.

1. On your own computer, open an SSH session that carries port 1455 to the hub. It
   ends at once if your computer already uses the port:

   ```sh
   ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:1455:127.0.0.1:1455 <user>@<hub>
   ```

2. In that session, start the sign-in and enter your PIN:

   ```sh
   draftyak siwc-sign-in <instance id>
   ```

   It prints "Open this address in a browser on this computer to sign in with
   ChatGPT:", the address, and "The sign-in closes in 5 minutes."
3. Open the address in the browser on your own computer, where the SSH session
   runs, and sign in as in step 2 of the check. The last page, on
   `127.0.0.1:1455`, reads "DraftYak received the sign-in. You can close this tab.",
   and the session prints "Signed in with ChatGPT. ChatGPT plan usage is on."
4. Close the SSH session. Drafting and renewing don't need it.
5. Do steps 3 to 7 of the check. To disconnect, run
   `draftyak siwc-disconnect <instance id>` on the hub's computer and enter your
   PIN. It prints the same line as step 8.

If the last page doesn't load, the SSH session has ended. The sign-in closes after
five minutes and keeps nothing: open the session again and start over.

## When something goes wrong

| What you see | What to do |
|---|---|
| "Another program is using port 1455 on this computer, so the sign-in can't start. Close it and try again." | On macOS and Linux the port check in the setup names the program. On Windows, `Get-Process -Id (Get-NetTCPConnection -LocalPort 1455 -State Listen).OwningProcess` does. Close it, then start again. |
| The routing screen says to sign in from the DraftYak app on the hub's computer. | You are on another computer. Do the check on the one that runs the hub. |
| "The sign-in closed after 5 minutes. Nothing changed." or "The sign-in was cancelled. Nothing changed." | Start again. |
| "ChatGPT gave no access, so the sign-in was declined. Sign in again to use ChatGPT." | Start again and choose "Continue" on the access page. |
| "Signed in with ChatGPT. ChatGPT plan usage is off." | Choose "Turn on ChatGPT plan usage" or "Use an OpenAI API key instead". Until then, this instance doesn't draft. |
| "ChatGPT no longer accepts DraftYak's registration. Sign in again to register anew." | Sign in again. ChatGPT asks for the name again. |
| "The sign-in failed. Nothing was kept." | Check that you chose the account this instance used before, then try once more. After a second failure, record the time and stop the check. |
| A draft refused because the plan's limit is used up | Choose "Manage usage". Wait for the reset, or allow credits (setup, item 2). |
| A draft that needs a new sign-in | Choose "Continue with ChatGPT". Record how long ago you signed in and last drafted. |
| "Disconnected on this computer, but OpenAI didn't confirm the revocation." and where to remove DraftYak | In ChatGPT, open Settings > Security and login > Sign in with ChatGPT and remove DraftYak. |
| "The disconnect didn't run. Nothing changed. Try again." | Try again. The instance is still signed in. |
| The instance is signed out after a restore from a backup. | A backup holds no ChatGPT sign-in, so this is expected. Sign in again. |
| Anything else | Do what the line says, and record it. |

## Record the result

1. Record the commit, the date, the operating system, the plan (Plus or Pro) and,
   for each step, its result and time. For step 7, record how long the pause was.
   For step 10, record where the refusal showed, in ADR 0009 too.
2. Record the wording of any ChatGPT page that differs from step 2.
3. Leave out your name, your address, the sign-in address, screenshots that show
   them, and the text of messages and drafts.
4. Record the owner's decision: accept, ask for changes, or defer a step by name. A
   step that was blocked, skipped or failed can't be recorded as accepted.
