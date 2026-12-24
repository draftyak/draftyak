# Release artifact guard

This tool inspects staged release files without changing them, building, publishing, downloading or signing anything. With an explicit `nodeSource`, it independently authenticates official Node bytes and probes an authenticated copy in a private temporary directory. Staged candidates are never executed directly.

```text
node tools/release-guard/src/cli.ts --manifest <release.json> --root <staged-root> --repo <repository-root> --scope artifacts
node tools/release-guard/src/cli.ts --manifest <release.json> --root <staged-root> --repo <repository-root> --scope desktop
node tools/release-guard/src/cli.ts --manifest <release.json> --root <staged-root> --repo <repository-root> --scope full --json
```

The root `guard:release` script forwards the same arguments. A leading `--` is accepted. No arguments prints usage and exits 2; missing or malformed inputs never count as a successful release. Exit 0 means the selected scope passed, 1 means findings, and 2 means a CLI or input-read error. `--help` exits 0 without running checks.

`artifacts` checks supplied files. It does **not** claim release readiness. The default `full` scope also requires the entire publish set and release inputs, and reports the unfinished product inspectors below as failures. Full scope cannot pass until those inspectors are implemented. No manifest switch or asserted security boolean suppresses them.

## Desktop scope

`desktop` judges a release that ships only installers. One manifest covers one target, because the Node probe and the schedule comparison run only on the matching host; run it once on each system. The staged root holds the tree that ships, with the installer, notices and SBOM beside it: the output of `tools/bundle-hub`, the five plugin archives, and the `release.manifest.json` and `release.signature` that `tools/native-app-release` makes for them. The manifest lists every shipped file except itself and the signature. `inventory.json` describes the same files, except itself.

| Target | Installer | Native build |
| --- | --- | --- |
| `win`/`x64` | `.exe` | `native/prebuilds/win32-x64.node` |
| `darwin`/`arm64` | `.dmg` | `native/prebuilds/darwin-arm64.node` |
| `linux`/`x64` | `.deb` | `native/prebuilds/linux-x64.node` |

It requires:

- an empty `npm` list. The plugin archives ship inside the installer and do not belong there;
- exactly one nonempty installer of the target's type, outside `hub/`, `cli/` and `native/`. Any other `.exe`, `.dmg` or `.deb` counts as a second installer, except the recorded Node;
- exactly one Node record, for the same target, authenticated and compared as in full scope;
- a root `bundle.json` with the release version and the same target, and no `desktop-snapshot` profile;
- the release version in `apps/cli`, `apps/hub`, `apps/app` and the Tauri configuration, and notices with their SBOM.

`src/checks/pilot-surfaces.ts` compares the tree with its signed release:

- the release must be signed for the version, platform and architecture that the guard judges, and must start `hub/hub.mjs` in the recorded Node;
- every file it lists must be staged with that size and digest;
- a staged file it does not list is refused. Only the installer, the notices and the SBOM may lie beside the tree, at the paths the guard's own manifest names. The hub refuses an installed tree with any other file;
- `inventory.json` must describe every other signed file exactly, and nothing else.

`src/signed-release.ts` reads the release manifest by the rules of the hub's admission code, in both of its formats. A test gives the same manifests to the hub. The guard loads no code from the tools that make a release.

The plugin archives that the release names are the only archives allowed, and the files packed in them are judged like staged ones. A packed program is refused too, by its name or by its first bytes.

Each of the five first-party plugins is staged twice: as a folder in `hub/plugins`, and as the signed archive the hub installs it from. The archives may lie in `hub/plugins` as well. That folder holds nothing else except the hub's own registry migrations. Both copies need a `package.json` that names `@draftyak/<id>` and a `draftyak.plugin.json` that is valid and within the hub's install policy: the plugin's own kind and network profile, no template send and no secret URL. An archive must also match its signed integrity, version and entry file, and its manifest must use the unscoped id.

The check also refuses what the pilot postponed: tool plugins, other runtimes, Python files, ical.js, MCP bundles, passive views, mobile packages, other installer types and updater files. Shared libraries and every native build except the target's are refused as well. The target's build and its `native/` package must meet the same rules as in the npm archive of `draftyak`: the reviewed package and version, a nonempty build and entry file, no install script and N-API 10.

Apart from that it reads file names, plugin manifests and `package.json` files. It cannot see code compiled into the hub or packed inside the installer. It holds no release key, so it checks only that a signature is there. The hub refuses more when it installs an archive, such as install scripts and dependencies.

The unfinished inspectors below, except the Docker one, are reported as failures here too, so this scope cannot pass yet. When it does, a pass is still not approval to publish.

## Manifest contract

Keep the release manifest outside the staged root. Paths inside it use forward slashes and are relative to that root; npm workspace paths are relative to `--repo`. The manifest is version 1 and rejects unknown top-level fields.

```json
{
  "schemaVersion": 1,
  "version": "0.1.0",
  "artifacts": [
    {
      "path": "hub/hub.mjs",
      "sha256": "<64 lowercase hexadecimal characters>",
      "bytes": 123
    }
  ],
  "npm": [],
  "node": {
    "path": "node/node.exe",
    "sha256": "<64 lowercase hexadecimal characters>",
    "bytes": 123,
    "version": "26.12.0"
  },
  "nodeSource": {
    "root": "<absolute-node-cache-version-directory>",
    "platform": "win",
    "arch": "x64"
  },
  "notices": {
    "path": "THIRD_PARTY_NOTICES",
    "sbom": "bom.cdx.json"
  }
}
```

This illustrates the fields, not a complete inventory. Replace sample digests and lengths with measured values and include **every** staged file in `artifacts`, including metadata, notices, inventories and tarballs. Records have exactly `path`, `sha256` and `bytes`, sorted by path using ASCII comparison. Sizes are nonnegative safe integers. Empty inventories, duplicate or case-colliding paths, absolute paths, traversal, Windows alternate streams, reserved device names and trailing-dot/space aliases are refused. A directory tree must contain exactly the inventoried files. Empty directories are not inventoried.

All inspected files must be regular files with one hard link. Symlinks, junctions, parent links and special files fail. Individual files and expanded tar archives are capped at 256 MiB. UNC/network shares, URI inputs, device paths and environment-file paths are rejected before filesystem lookup. The same rule applies to the manifest, repository, staging root and Node source. `nodeSource.root` is an absolute local path; no URL or download fallback is accepted.

Run against owner-controlled, quiescent directories. The guard is not an OS sandbox and does not prevent a same-user process changing paths between inspection, opening, hashing and execution. Authenticated Node bytes are copied into a fresh private directory, checked again and executed there, with no staged neighboring DLLs and a clean environment. This reduces substitution and loader exposure; it does not close the same-user TOCTOU boundary. Temporary directories and their ancestors must also be local and link-free.

`tools/bundle-hub` writes `inventory.json` with `{ "schemaVersion": 1, "files": [...] }` covering the staged tree except `inventory.json` itself. To prepare `artifacts`, use those records and add the measured record for `inventory.json`, then sort. The guard checks actual files and never trusts an inventory merely because it was supplied by a build tool.

## Inspections implemented

- **npm:** Each `npm` entry is `{ "path": "draftyak-0.1.0.tgz", "workspace": "apps/cli" }`. The guard decompresses the actual archive, validates ustar headers, checks entry paths and types, and reads `package/package.json`. It compares the name and version to the allowed source workspace. Private packages, unknown names, duplicated publications, mismatched workspaces and unlisted `.tgz` files fail; desktop scope judges `.tgz` files by the signed release instead. Link, device, PAX and GNU-extension entries fail rather than being partially understood. A finding about a packed file names it by its path in the archive. Package-root and bundled-dependency `binding.gyp` and all install lifecycle hooks (`preinstall`, `install`, `postinstall`, `prepublish`, `preprepare`, `prepare`, `postprepare`) are refused. No archive is extracted or executed.
- **Versions:** Existing CLI, hub and app package versions must equal `version`. The Tauri configuration version is checked where present. Desktop and full scope require all of them. Docker image version inspection remains a full-scope failure.
- **Node:** The Node record must refer to an inventoried file and declare the repository's `tools/fetch-node/versions.json` bundled pin. A matching manifest hash alone always leaves a runtime failure. Optional `nodeSource` supplies the local cache version directory and exact `platform` (`win`, `linux`, `darwin`) and `arch` (`x64`, `arm64`). The guard verifies `SHASUMS256.txt.sig` against the repository's official Node keys using the existing `fetch-node` verifier, derives the archive checksum from those authenticated sums, checks the local archive and reads its Node binary. The staged candidate must match those authenticated bytes, its digest and its length. Only then does a byte-identical authenticated copy run with fixed `--disable-sigusr1` arguments in a private empty directory and a clean environment. The probe checks its actual version, Temporal and the retained flag, with a 10-second timeout. Cross-target runtime probes require a matching host. No externally asserted signer, verification boolean or probe-result JSON is accepted as proof.
- **Python:** Postponed, with no manifest field. A `runtime` field, a Python workspace, a wheel or a `runtime-python` path is refused, and so is an npm archive that contains or depends on the Python runtime.
- **Notices:** `notices.sbom` must contain a nonempty CycloneDX component list with unique `bom-ref`, name, version and license metadata. `THIRD_PARTY_NOTICES` must contain one exact line `Component: <bom-ref>` for each component and no unmatched component markers. This checks declared coverage and detects gaps between these two files. It does not establish that the SBOM contains every bundled dependency, that license text is legally sufficient, or that MPL source/tag and byte-preservation requirements hold.

## Native schedule comparison

`src/schedule.ts` exports `inspectScheduleEquivalence({ repo, root, nativeArtifact, node, nodeSource })`. It builds a small oracle from the reviewed product sources. Desktop and full scope run it for a Node record of the host's own target and accept no claimed result as a waiver. `repo` must be a source directory within this worktree, such as a reviewed committed snapshot under `.cache/product`. `root` contains the staged native application and Node. `nativeArtifact` and `node` use the measured file records above; `node` also declares its exact version. `nodeSource` uses the same independently authenticated official archive cache as the ordinary Node inspector.

The stored manifest is inert `native-oracle/Cargo.toml.template`. The driver measures that filename and materializes its unchanged bytes as `Cargo.toml` only inside the generated private workspace. The repository template is not an untested executable Cargo workspace and receives no CI-policy exemption.

For example, run this JavaScript from the worktree with `node --input-type=module`, supplying the real staging paths:

```js
import { inspectScheduleEquivalence } from "./tools/release-guard/src/schedule.ts";
import { hash, read } from "./tools/release-guard/src/integrity.ts";
const root = "<absolute-staged-root>";
const record = (path) => {
  const bytes = read(root, path);
  return { path, sha256: hash(bytes), bytes: bytes.length };
};
console.log(JSON.stringify(await inspectScheduleEquivalence({
  repo: process.cwd(),
  root,
  nativeArtifact: record("draftyak.exe"),
  node: { ...record("node.exe"), version: "26.12.0" },
  nodeSource: {
    root: "<absolute-node-cache-version-directory>",
    platform: "win", arch: "x64"
  }
}), null, 2));
```

The oracle copies `apps/app/src-tauri/src/schedule.rs` unchanged and compiles its actual `validate` and `view` functions with the actual `draftyak-protocol` source. The inspected app must pin jiff `0.2.38` with `std`, `tzdb-bundle-always` and no default features. Oracle dependency names, versions, sources and checksums must match the product's Rust lockfile. The oracle's own committed lock pins `jiff-tzdb` `0.1.9`. Every time-zone query uses `TimeZoneDatabase::bundled()`. Cargo runs Rust `1.95.0`, `--locked --offline`, one job and a scrubbed compiler environment with local tool-search and cache paths. No missing dependency or toolchain is downloaded. Oracle build and probe files remain within a fresh private `tools/release-guard/.cache/schedule-*` directory, removed on success or failure; Cargo's ordinary internal hard links are copied into a single-link executable before probing.

The comparison covers New York, London and Lord Howe from 2026-01-01 through 2027-12-31: 12 transitions, 72 wall-time cases and 96 instant/deadline cases. It compares `compatible`, `earlier`, `later` and `reject` answers, gap/fold classification, rendered wall times and numeric offsets, including Lord Howe's 30-minute shifts. It also checks the native schedule validation and approval/warning result for each of the four permitted lateness windows, plus every parse-valid M1 snapshot schedule. Those M1 hash vectors include four semantically inconsistent scheduled instants, which both implementations must refuse. Snapshot parse-error vectors are excluded from this schedule-only comparison. Different answers fail; different tzdata version strings alone produce a warning.

Requests and responses are bounded to 1 MiB; there are at most 256 wall times, 256 instants and 512 schedules. Compilation has a 180-second timeout and a 1 MiB output limit, with at most 8 KiB of compiler diagnostics retained on failure. Each engine request has a 15-second timeout. Product sources and the app candidate are measured before and after the comparison. Compile-time source, protocol, oracle and lock digests must match every native response. The result records these identities, engine/tzdata versions, counts and warnings. The authenticated Node runs in the clean private directory described above, with `--disable-sigusr1`; the app candidate is never executed.

A measured native application digest alone cannot prove that its machine code contains the compared sources, features and bundled database. Verified application/source binding and installed-binary schedule behavior remain full-release acceptance gates.

Current-base native compilation and product acceptance remain separate gates.

The repeatable heavy test requires an already reviewed source snapshot, cached official Node and a real single-link staged native candidate:

```powershell
$env:DRAFTYAK_SCHEDULE_NATIVE_ARTIFACT = "<absolute-staged-native-artifact>"
$env:DRAFTYAK_STRICT_SKIPS = "1"
pnpm --filter @draftyak/release-guard exec vitest run --mode heavy test/schedule.heavy.test.ts
```

`DRAFTYAK_SCHEDULE_SOURCE_REPO` can select another reviewed source directory within this worktree; the default is `.cache/product`. Missing prerequisites skip only when strict skips are disabled. The test does not download, install, sign or execute the native application.

## Notices and SBOM

`notices:generate` writes the two files that the notices check reads: `THIRD_PARTY_NOTICES` and `bom.cdx.json`, in CycloneDX 1.6. Its code is in `src/sbom/` and shares nothing with the guard, so the check stays independent.

```text
node tools/release-guard/src/notices-cli.ts --stage <staged-root> --out <directory> [--input <shipped.json>] [--repo <repository-root>]
```

Run it on the target's own system, after `pnpm install` and `cargo fetch --locked`. `--stage` is the output of `tools/bundle-hub`. The generator works offline and never replaces a file. Exit 0 means both files were written, 1 means something ships that it can't list, and 2 means a usage or input error.

It lists:

- **npm packages:** every version that the workspace folders in the input need in production, by `pnpm-lock.yaml`. It follows workspace links, leaves development dependencies out and takes optional packages that fit the target. Bundlers may drop some of them.
- **Rust crates:** what `cargo metadata --locked --offline` finds for the program and its target, without build and development dependencies. Cargo also counts features that only tests turn on, so a listed crate may not be linked.
- **Fixed parts:** Node, with the staged `LICENSE.node`, and the SQLite code inside `better-sqlite3-multiple-ciphers`.

`src/sbom/desktop.json` is the default input and names what the desktop release ships. A named part that is absent is an error, so it fails until `apps/app` is in the repository.

Each component has its exact version, a package URL, its license, a link to its source and the license texts of its installed copy. The run fails unless:

- the declared license is on the list in `src/sbom/licenses.ts`, which holds licenses that only ask for their text to be included;
- a file at the component's root whose name begins with `LICENSE`, `LICENCE`, `UNLICENSE` or `COPYING` is that license. A notice or third-party file doesn't count, because it may quote someone else's. Key phrases decide this, so a shortened or changed text can pass;
- none of its texts, copied code's included, has a phrase of a license that asks for more: a GNU public license, the Mozilla, Eclipse or Academic Free License, the CDDL, the Commons Clause, the BSD advertising clause or "shall be used for Good, not Evil". A text of another license is printed, but not named.

Its texts are the files with a word such as "license", "notice", "copying", "third party" or "GPL" in their name, for example `index.js.LICENSE.txt`, and the files in a folder called `licenses`. Source and data files are left out, so a license that only a README, a source header or a JSON file names isn't seen.

`src/sbom/overrides.json` holds the reviewed exceptions. Each names one exact version, which it accepts with all its texts, and the SHA-256 of a reviewed text with LF line endings. A new Node version always needs one, because Node's license file names the GPL for build scripts of ICU. A text that the package doesn't ship is kept in `src/sbom/vendor/`. Take it from the exact upstream version and say where in `reason`. The list of licenses is no approval to use a dependency: for crates, `crates/deny.toml` still decides that.

The files hold no time, random number or local path, so the same inputs give the same bytes. They don't list the Rust standard library, the small helpers that bundlers add or the code that installer builders add.

## Exact npm publish set

Full scope requires all 18 names below, with these source paths. There are no prefix or plugin-name wildcards. An additional first-party package needs an explicit plan and allowlist update.

| npm name | Workspace |
| --- | --- |
| `draftyak` | `apps/cli` |
| `create-draftyak-plugin` | `packages/create-plugin` |
| `@draftyak/protocol` | `packages/protocol` |
| `@draftyak/sdk` | `packages/sdk` |
| `@draftyak/plugin-testkit` | `packages/plugin-testkit` |
| `@draftyak/client` | `packages/client` |
| `@draftyak/extensions` | `packages/extensions` |
| `@draftyak/content` | `packages/content` |
| `@draftyak/mime` | `packages/mime` |
| `@draftyak/fakes` | `packages/fakes` |
| `@draftyak/channel-gmail` | `plugins/channel-gmail` |
| `@draftyak/channel-slack` | `plugins/channel-slack` |
| `@draftyak/channel-hello` | `plugins/channel-hello` |
| `@draftyak/ai-messages-api` | `plugins/ai-messages-api` |
| `@draftyak/ai-responses-api` | `plugins/ai-responses-api` |
| `@draftyak/ai-chat-completions` | `plugins/ai-chat-completions` |
| `@draftyak/tool-hello` | `plugins/tool-hello` |
| `@draftyak/tool-calendar-ics` | `plugins/tool-calendar-ics` |

In particular, the hub, desktop/mobile client application, MCP Apps, Python packages, private commercial fakes, tools and spike packages are not npm publications. `@draftyak/fakes` is explicitly public in the approved plan; `@draftyak/fake-commercial` is not.

## Release prerequisites still missing

These checks deliberately fail in full scope, and all but the Docker one in desktop scope. Product artifacts and real inspectors must replace them; adding a manifest value such as `mockStoreAbsent: true` is not evidence.

- Inspect native build features to rule out e2e auto-confirm, mock stores and conformance profiles, then run a negative test showing compiled refusal of `key_class=dev`.
- Inspect the built Docker image, including its Node/Temporal, launch argv and version. A host Node probe does not test a container.
- Bind the separately compiled native schedule comparison to the actual application build and verify installed-binary behavior. The comparison API above implements the bounded ADR 0015 jiff/Temporal oracle checks; a detached result does not establish this application binding.
- Establish dependency completeness across bundles and locks, preserved license comments and exact MPL source links.
- Bind the compiled hub to its sources, and inspect the contents and native targets of every final installer and image.

Installer/upgrade behavior, native key-store functionality, device pairing, Docker read-only smoke tests, provenance, attestations and owner publishing approval also belong to the release pipeline. This tool neither simulates those behaviors nor grants publishing permission.

## Validation

```text
pnpm --filter @draftyak/release-guard typecheck
pnpm --filter @draftyak/release-guard test
pnpm --filter @draftyak/release-guard build
pnpm --filter @draftyak/release-guard test:heavy
```

Unit tests use synthetic files and tarballs and check traversal and aliases, links, mismatched inventories, private and disallowed packages, lifecycle hooks, version drift and incomplete notices. A fake Node candidate with matching self-declared hashes still fails without independent trust. Failure-order tests verify that bad sources, signatures, archives and candidates cannot reach the probe, and that missing Temporal fails after authentication. Test-only programmatic signature/probe seams are not exposed by JSON or the CLI.

`sbom.heavy.test.ts` generates the notices of this repository's real packages and crates. It needs the cached Node and Cargo, and first downloads the crates of `crates/Cargo.lock` that are missing.

The Node heavy test runs the production signature and probe path only when the host's official Node 26.12.0 is already cached. It defaults to the standard local fetch-node cache; `DRAFTYAK_TEST_NODE_CACHE` can specify another local version directory. It never downloads missing files and skips when the cache is absent. Passing it verifies the cached official Node, not a real product bundle, native addon or installer.
