# WSL Containers Extension

This Podman Desktop extension exposes Microsoft's WSL Containers (WSLC) runtime through a Docker-compatible container
provider on Windows.

## Prerequisites

- Windows 10 or 11. Windows Server 2025 has community validation; Windows Server 2022 is not supported.
- WSL 2.9.3 or newer. Check the installed version:

  ```powershell
  wsl --version
  ```

  If it is older, update it from an elevated PowerShell terminal, then open a new terminal:

  ```powershell
  wsl --update
  ```

- WSLC available: `wslc version` succeeds.

## Architecture

The extension launches the standalone `wslc-bridge.exe` for the host architecture. The bridge owns the Windows named
pipe `\\.\pipe\wslc_engine`; Podman Desktop registers that path directly as the `WSL Containers` Docker connection.
There is no TCP listener, extension-side socket server, Docker context, or Linux relay.

The Podman Desktop provider uses the raw Windows pipe path. For a Docker CLI client, the equivalent endpoint is
`npipe:////./pipe/wslc_engine` (for example, `$env:DOCKER_HOST = 'npipe:////./pipe/wslc_engine'`).

The bridge serves Docker API reads from the Docker daemon in the WSLC guest, and calls `wslc.exe` for operations
that need WSLC policy, the Windows port relay or Windows binds. Container list and inspect responses include the
Windows host-port mappings. It implements a subset of the Docker Engine API; unimplemented routes return HTTP 501.
See the [bridge README](https://github.com/redhat-developer/wslc-bridge#implemented-api) for the implemented routes.

## Bridge binaries and local builds

The bridge is built and released independently by
[`wslc-bridge`](https://github.com/redhat-developer/wslc-bridge); the extension never compiles Go.
`pnpm build` bundles the extension, then downloads both Windows executables of the bridge release pinned in
`bridge-versions.json`, and the extension picks one at runtime:

```text
dist/bin/win32-x64/wslc-bridge.exe   (Node x64)
dist/bin/win32-arm64/wslc-bridge.exe (Node ARM64)
```

`bridge-versions.json` holds one release tag for both platforms. It currently points to `next`, a rolling
pre-release rebuilt from the bridge's `main` branch; switch it to a versioned tag once one is published.

For local extension development from PowerShell:

```powershell
pnpm install --frozen-lockfile
pnpm build
```

The `Containerfile` runs `pnpm build` as well, so an image build always includes the pinned bridge.

### Releasing a new bridge version

1. Run the `release` workflow in [`wslc-bridge`](https://github.com/redhat-developer/wslc-bridge) with the new version. It runs
   vet and tests, cross-builds both Windows executables, and attaches
   `wslc-bridge-windows-{amd64,arm64}.exe` to the release.
2. Set `version` in `bridge-versions.json` to the new tag.
3. Release the extension; the image build downloads the new bridge.

To build and diagnose the standalone executable directly, see the sibling bridge project's README. On Windows, the
extension starts the bridge, waits for its JSON readiness record and a Docker API `_ping`, pings it every 30 seconds,
restarts it after a failed ping or an unexpected exit, gives up after 3 consecutive failed startups, and stops it by
closing its stdin when the extension deactivates.

## Testing on Windows without a Docker CLI

After building the extension, open Podman Desktop and enable **Settings → Preferences → Extensions → Development
mode**. In **Extensions → Local extensions**, add this extension folder. Podman Desktop will start the bridge and
register the `WSL Containers` provider; you do not need `docker.exe` or `podman.exe` to use the UI.

## Limitations

Private-registry credentials, image imports, Compose, Docker-in-Docker, host Docker socket mounts, privileged mode,
restart policies, `host.docker.internal` and `--add-host` are not supported. Exec is non-interactive only. See the
[bridge limitations](https://github.com/redhat-developer/wslc-bridge#limitations) for details. ARM64 executables are
cross-built; validate them on ARM64 Windows hardware before claiming runtime support.

## Development checks

Prerequisites: Node.js 24 from [`.nvmrc`](.nvmrc) and the pinned pnpm version from [`package.json`](package.json).
Every workflow installs Node with `node-version-file: .nvmrc`, so bumping `.nvmrc` is enough for CI. The `Containerfile`
base image (`ubi10/nodejs-24`) and `package.json` `engines.node` are not derived from it and must be updated by hand in
the same change.

```bash
nvm use
corepack enable
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint:check
pnpm format:check
pnpm test
pnpm build
```

`pnpm format:fix` and `pnpm lint:fix` rewrite files in place. `pnpm watch` rebuilds on change.
