# Hub

`@draftyak/hub` is the private workspace package of the hub that runs on the
owner's computer.

## Control channel

While the hub runs, the `draftyak` command line on the same computer can reach it
through its control channel, for when the desktop app can't be used. The hub opens the
channel by itself: `openNativeDeviceApi` calls `openHubControl(session, { version })` as
soon as the session is open, if its start configuration names a `version`, as the
desktop app's hub does.

When the hub stops, the channel is the first to go: it takes no more requests and
removes its key file at once. A request that is still running may finish before the
session closes, with up to 15 seconds for its work and 2 for its answer. The desktop
app's hub doesn't wait that long: it ends ten seconds after the order to stop, whatever
is still running.

A hub whose channel can't open runs on without it. It logs one warning,
`control.open_failed`, with a fixed code and no path; the desktop app's hub writes that
code to stderr as `hub: <code>`. `CONTROL_PATH_TOO_LONG` means that the data
folder's path is too long for a socket, which can have about 100 bytes;
`CONTROL_PLACE_TAKEN` means that a channel of this folder still answers, or that
something other than a dead hub's socket or key is in the way. On Windows it can also
mean, after a hub that didn't stop cleanly, that another account of the computer holds
the old pipe's name. The channel then can't open again by itself: delete
`run/control.key` in the data folder and start the hub again.

- It listens on a named pipe with a random name on Windows, and on the socket
  `run/control` (mode 0600) in the data folder on macOS and Linux. It is no HTTP
  route, and the hub opens no network listener for it. On Windows an account that
  may open the pipe can also reach it through file sharing; there too nothing counts
  without the secret in the key file.
- Each opening writes a new 32-byte secret to `run/control.key`, which only the
  owner can read, and removes it at the end. Both sides prove with fresh values
  that they know it before a request counts; the secret itself is never sent. Node
  can't set an access list on Windows, so there the file is as private as the data
  folder.
- One connection is served at a time and carries one request of at most 16 KiB. At
  most eight are open. A step may take 2 seconds and the work 15. Each wrong proof
  in a row makes the next connection wait longer.
- It offers `status`, cancelling a message, listing, showing, confirming and revoking
  devices, and the recovery with its one pairing window. The hub's services decide every
  right: a device confirmed here can read and draft, and only a completed recovery gives
  the right to approve.
- There is a channel only while the hub is unlocked and runs. Before and after that
  `draftyak status` finds no hub.
- Answers are ids, states, times, digits, device names, public keys and fixed codes;
  never a message, an e-mail address or a subject. The code for a recovery's pairing
  window is in the answer that opens it and nowhere else: in no log, audit entry or error.
  The audit log names `cli` as the actor of what was done this way.
