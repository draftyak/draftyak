# Desktop installers

This tool builds one installer from `apps/app` and a release stage: NSIS for Windows x64, a DMG for Apple silicon and a DEB for Linux x64, each on the system it is for. It publishes nothing.

## The owner's decisions

- The owner holds the key that signs desktop releases, and signs offline. CI never sees that key, and no command in this repository asks for it.
- The first release candidate is version `0.1.0-rc.1`.

## From a stage to an installer

The hub installs its five bundled plugins only from a release that the owner signed, and only while the folder with the hub's Node holds exactly the files of that release. So the build stops halfway for the signature, and no file of the stage may change after that.

Run everything from the repository root, and give every file and folder as a full path. pnpm runs the two `installers` commands in `tools/installers`, where a relative path means something else.

1. Make the stage with [`tools/bundle-hub`](../bundle-hub/README.md). The archives of the five plugins have to be in it already, for example in `hub/archives/`.
2. Prepare it. The command copies the stage. On macOS it also signs the programs in the copy, which changes their bytes, and records the new ones in `inventory.json`. These signatures need no key.

   ```text
   pnpm --filter @draftyak/installers installers:prepare --stage <stage> --out <release stage>
   ```

3. Ask for the owner's signature. The command makes the hub's own checks of the five plugins and refuses a list that doesn't fit their archives. The new folder gets `release.to-sign`, the exact bytes to sign, and `compare.txt`, which the command prints too.

   ```text
   node tools/native-app-release/src/cli.ts request --stage <release stage> --plugins <plugins.json> --out <request>
   ```

4. The owner compares, then signs on the machine that has the key.

   - `compare.txt` has to name the version and the system that are meant, and to have the digests that step 3 printed. To check them without trusting the build machine, repeat steps 1 to 3 on another one: the same inputs give the same digests. Nobody has tried that on a Mac yet.
   - `release.to-sign` has to be the file that was compared. On the signing machine, this has to print the first digest in `compare.txt`:

     ```text
     openssl dgst -sha256 release.to-sign
     ```

   Any tool that writes the 64 bytes of an Ed25519 signature will do, such as OpenSSL 3:

   ```text
   openssl pkeyutl -sign -rawin -inkey <private key> -in release.to-sign -out release.signature
   ```

5. Add the signature to the stage. The command refuses one that doesn't fit the public key, the request and every file of the stage. `<public.pem>` is the public half of the owner's key as `openssl pkey -pubout` writes it.

   ```text
   node tools/native-app-release/src/cli.ts attach --stage <release stage> --request <request> --signature <release.signature> --public-key <public.pem>
   ```

   If this is cut short, for example by a power cut, delete `release.manifest.json` and `release.signature` from the release stage and run it again.

6. Pack the stage. The command checks the signature and every file again, in the private copy that it gives to the bundler.

   ```text
   pnpm --filter @draftyak/installers installers:build --stage <release stage> --public-key <public.pem> --out <installer>
   ```

`<plugins.json>` lists the five plugins as the release manifest will, one like this for each:

```json
[
  {
    "id": "channel-gmail",
    "archive": "hub/archives/channel-gmail.tgz",
    "package": {
      "name": "@draftyak/channel-gmail",
      "version": "0.1.0",
      "integrity": "sha512-<base64>",
      "entry": "dist/index.mjs"
    }
  }
]
```

## Which file describes what

| File | Describes |
|---|---|
| `inventory.json` | Every file of the stage except itself and the two below. |
| `release.manifest.json` | Every file except itself and its signature, so `inventory.json` too. Also the version, the system and the five plugins. |
| `release.signature` | The manifest: an Ed25519 signature of the text `DraftYak native application release v1`, one zero byte and the manifest. |

The hub decides this, in `apps/hub/src/installer/native-app-files.ts`: any other file beside its Node is refused, and so is a manifest that lists itself or its signature.

## Not there yet

- `apps/app` isn't in this repository, so `installers:build` stops and says so.
- No command packs the five plugins into archives or writes `<plugins.json>`.
- The hub has no release key built in, so no installed app accepts a signed release yet.
- Nothing here has run on a Mac. The tests stand in for `codesign` and the bundler, and CI runs them on Linux and Windows only.
