# Hub

`@draftyak/hub` is the private workspace package of the hub that runs on the
owner's computer.

## Control channel

`openHubControl(session, { version })` lets the `draftyak` command line on the
same computer reach an open session, for when the desktop app can't be used. The
start-up process calls it after it has opened the session and closes it before it
closes the session:

```ts
const session = await openHubSession(options);
const control = await openHubControl(session, { version });
// ...
await control.close();
await session.close();
```

`close()` stops new connections at once, lets a running request finish and then
resolves. A failure to open leaves the session as it was and rejects with an error
whose fixed code holds no path: a `HubSessionError` when the session isn't open,
otherwise a `ControlChannelError`. `CONTROL_PATH_TOO_LONG` means that the data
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
- It offers `status`, cancelling a message, showing, confirming and revoking a
  device, and the recovery. The hub's services decide every right: a device
  confirmed here can read and draft, and only a completed recovery gives the right
  to approve.
- Once the session is closed it answers `status` only, but no start-up gets there yet:
  in the order above the channel has closed by then, and `draftyak status` finds no hub.
- Answers are ids, states, times, digits, device names, public keys and fixed codes;
  never a message, an address or a subject. The audit log names `cli` as the actor of
  what was done this way.
