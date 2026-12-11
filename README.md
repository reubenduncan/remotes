# remotes

A two-pane terminal file explorer for copying files and folders between disks and rclone remotes. Browse both locations side by side, review copies before starting, and manage remotes from the same interface.

## Install

On Linux or macOS, install v1.1.0 from the raw GitHub script. The same command works in Git Bash on Windows.

```sh
curl -fsSl https://raw.githubusercontent.com/reubenduncan/remotes/v1.1.0/install.sh | sh
remotes
remotes ~/photos backup:photos
```

The installer checks the archive's SHA-256 digest before extracting it. It installs under `$XDG_DATA_HOME/remotes` (or `~/.local/share/remotes`) and puts a launcher in `~/.local/bin`. Add that directory to your `PATH` if needed. Use `REMOTES_INSTALL_ROOT` and `REMOTES_BIN_DIR` to choose other directories.

You can also download a portable archive from [the v1.1.0 release](https://github.com/reubenduncan/remotes/releases/tag/v1.1.0). Builds are available for x64 and ARM64 on Linux (glibc), macOS, and Windows. Each archive includes Node.js and rclone.

- On Linux or macOS, extract the `.tar.gz` and run `./remotes/remotes` from a terminal.
- On Windows, extract the `.zip` and run `.\remotes\remotes.cmd` from PowerShell or Command Prompt.

The left pane starts in the current directory. The right pane starts at the first rclone remote or at your home directory. Browse under **Local filesystem** to reach mounted drives, or press **G** to enter their mount paths.

Remotes uses the existing rclone configuration. You can point it at another file with `RCLONE_CONFIG` or select the rclone executable with `REMOTES_RCLONE`. An encrypted configuration requires `RCLONE_CONFIG_PASS` or rclone's password-command environment setting so the background worker can open it.

Run the installer above once if you already have v1.0.0. It sets up the managed launcher for future updates from Settings.

## Controls

| Key | Action |
| --- | --- |
| Tab | Switch focus between the sidebar and active pane |
| 1 / 2 | Focus the left or right pane |
| ↑ / ↓ | Select a row. Up from the top row selects the breadcrumb |
| ← / → | Switch file panes, or collapse and expand a location in the sidebar |
| Enter | Open the selection, or edit the selected breadcrumb |
| Space | Review a copy of the selected file or folder into the other pane |
| Backspace | Go up one directory in the active pane |
| G | Edit the active pane's path in the breadcrumb |
| R | Refresh the explorer |
| M | Open Settings for remotes and updates |
| J | Open transfers and logs over the explorer |
| Q | Quit |

The path editor starts with the current directory. Use **←**, **→**, **Home**, and **End** to move the cursor, **Ctrl+D** to delete the character ahead, and **Ctrl+U** to clear the path. Press **Enter** to navigate or **Esc** to cancel.

Each pane shows free and total storage with a bar for the percentage used, plus the directory's item count. In the sidebar, use **↑**, **↓**, and **Enter** to open Transfers or Settings.

Settings, Transfers, and Sync open in centered popups with their controls at the bottom of the window. They use the terminal's default background and dim the explorer behind them. The sidebar adapts to the terminal palette. If your terminal cannot report its theme, set `REMOTES_THEME=light` or `REMOTES_THEME=dark` before starting the app.

Press **Space** with a file or folder selected. The review shows the exact destination inside the other pane's open directory. A selected folder is copied under its existing name. **Enter** starts a copy that skips existing destination files. Choose **O** and type **OVERWRITE** to authorise updates. Rclone skips newer destination files using the backend's timestamp precision. Different-sized files with timestamps inside that precision can be treated as updates. Both modes keep source and destination-only files.

## Settings

Open Settings with **M**. Use **↑** and **↓** in the sidebar to select a remote and preview its form in the right panel. Press **Enter** or **Tab** to focus the form. Select **Add remote** or press **A** from the sidebar to set up another remote.

Use **↑** and **↓** to move through the form and **Enter** to edit a field. Press **A** inside the form to show advanced options. Existing values are filled in and credentials are masked. In a field with choices, use **↑** and **↓** to fill in the highlighted value, or type a custom value when the provider allows one. Press **Enter** to apply the field to the draft, or **Esc** to go back.

Press **Ctrl+S** in the form to continue. If rclone needs more information, it shows the next question in the right panel. This includes choices fetched after sign-in, such as OneDrive drives. Use **PgUp** and **PgDn** to scroll help on these questions. Select **Save** to apply the changes. Press **Esc** from the form or follow-up question to discard the draft and return to the left column.

For OAuth providers, the wizard shows the browser prompt or lets you paste the authorization result from a browser-capable machine. SSH sessions default to the second option. **D** asks you to type the remote's name before removing it. **T** tests the selected remote with a read-only root listing.

### Updates

Remotes checks GitHub for stable releases in the background, at most once a day on startup. Select **Updates** in the Settings sidebar or press **U** to see the available version and release notes. Press **R** to check immediately.

On a managed install, focus the Updates panel with **Enter** or **Tab**, then press **Enter** to download the signed package. Remotes verifies it and checks that the new version starts before switching the launcher. Reopen Remotes to use the update. Detached transfers keep their original binaries and can finish while you update. After an in-app update, run `remotes --rollback` from your terminal to switch to the previous managed version.

Portable archives and source checkouts show the release link for manual installation.

## Background transfers

Each transfer runs detached from the terminal. Jobs wait for a per-user lock so copies from separate remotes sessions run one at a time. The sidebar shows the running job's byte progress once rclone reports a total. Reopen the app on the same host and press **J** to see pending, running, and completed jobs.

To stop a transfer started in v1.1.0 or later, select it in the Transfers popup, press **C**, and confirm with **Enter**. You can also cancel from the transfer's log view. Files already copied stay at the destination.

Records and logs use `$XDG_STATE_HOME/remotes` when set. The defaults are `~/.local/state/remotes` on Linux, `~/Library/Application Support/remotes` on macOS, and `%LOCALAPPDATA%\remotes` on Windows. Linux installations upgraded from the previous app name keep access to existing transfer history.

The worker needs credentials and mounted storage that remain available after logout. Reboots and host policies that terminate all SSH session processes can interrupt jobs. Remotes serializes its own writes. Independent writers can still race with a copy to the same target.

## Run from source

Install Node.js 20 or later and rclone 1.60 or later. On Linux, install `flock` from util-linux if needed.

```sh
npm ci
npm start
npm start -- ~/photos backup:photos
npm run check
npm test
```

On macOS and Windows, build the lock helper with Go 1.22 or later and set `REMOTES_LOCK_HELPER` to its absolute path before launching Remotes.

```sh
# macOS
go build -o ./remotes-lock ./cmd/remotes-lock
REMOTES_LOCK_HELPER="$PWD/remotes-lock" npm start
```

```powershell
# Windows
go build -o .\remotes-lock.exe ./cmd/remotes-lock
$env:REMOTES_LOCK_HELPER = (Resolve-Path .\remotes-lock.exe).Path
npm start
```

## Build a release

Install Node.js, npm, curl, Go 1.22 or later, Python 3.11 or later, and OpenSSL 3.0 or later. Use the existing Ed25519 release signing key and keep a secure backup outside the repository. Installed launchers trust the public key from the first managed release, so every new release must use the same signing key.

```sh
key="${XDG_CONFIG_HOME:-$HOME/.config}/remotes-release/release-ed25519.pem"
python3 scripts/package-release.py --signing-key "$key" --output-dir dist/v1.1.0
```

The packager embeds the public key in the managed launcher, verifies the bundled runtime downloads against pinned SHA-256 digests, and writes six archives, `SHA256SUMS`, and `SHA256SUMS.sig` to the output directory. Adjust that directory to match the version being packaged.

Run `go test ./...` for the launcher and `npm test` for the app. Publish the release tag and attach all eight files to its GitHub release. The tag provides the raw installer script and the release provides the downloads.
