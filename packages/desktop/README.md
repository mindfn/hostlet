# @hostlet/desktop

The Hostlet desktop shell (Electron). It is not part of the `hostlet` npm package and adds nothing to it.

- **No TCP port.** The shell starts the host with `HOSTLET_LISTEN` on a socket in its own `0700` directory
  (`<userData>/run/host.sock`) on macOS, or on a named pipe with a random name (`\\.\pipe\hostlet-<random>`) on
  Windows; no browser can reach it. Each start the shell also gives the host a new key (`HOSTLET_LISTEN_KEY`) that every
  request over the socket has to carry: Node cannot close a named pipe to other machines or set its access, so on Windows
  the key is what keeps everyone else out. Members reach the host's tools through the stdio bridge
  `bin/hostlet-mcp.js`, which the host hands out on its own.
- **The console** is `hostlet://app/`, forwarded by the shell to the socket (server-sent events included). A request
  to a custom scheme carries no `Origin`, so the shell sets it from Electron's `request.initiatorOrigin` (the origin that
  issued it, not controlled by the page); the host keeps
  taking changes only from `hostlet://app`, and a page of any other origin in a preview frame cannot change it.
- **Image paste.** When a single pasted file is unreadable, a trusted paste into the focused console composer
  allows one short-lived request for the clipboard image. The shell returns PNG or JPEG bytes. On macOS it can
  convert a TIFF accompanying a file URL to PNG with AppKit, passing the image through pipes.
- **Built-in browser.** With the host on the shell's socket, Settings → External link browser offers “Built-in browser”.
  Topic links (`localhost` dev servers and external URLs when “Built-in browser” is chosen) open inside the topic's
  workbench `ws.preview` panel as native `WebContentsView` tabs in `persist:browser` (which keeps logins and never
  shares the console's `defaultSession`), with lossless pop-out / dock-back to standalone windows, 17 ms `capturePage()`
  freeze-frame protection when modals/menus open (falling back to a solid placeholder if capture fails), and detached
  DevTools. Non-topic links open in a standalone window (`topicId: null`, invisible to Agents until explicitly moved
  into a topic workbench). Preload IPC under `window.hostletDesktop.browser` is registered exclusively on `mainWindow`
  and verifies `senderFrame === mainWindow.webContents.mainFrame && isHostPage(url) && pathname === '/'`. No response
  header is changed.
  `browser-pool.mjs`, `cdp-bridge.mjs` and `cdp-policy.mjs` also expose a private-socket (`<userData>/run/browser.sock`,
  falling back to a short `0700` tmpdir path when the UTF-8 path reaches 100 bytes) / Windows named-pipe
  (`\\.\pipe\hostlet-browser-<32hex>`) CDP bridge gated by a separate 32-byte per-start key, per-connection `topicId`
  binding, per-call file-root leases, exact per-command/per-event allowlists (never `--remote-debugging-port` and never
  exposing `hostlet://app` or `session.defaultSession` cookies), and keeps ordinary page downloads on OS save
  confirmation rather than auto-writing into topic folders without reliable attribution. The shell passes the bridge
  endpoint and key to the host via `HOSTLET_DESKTOP_BROWSER` and `HOSTLET_DESKTOP_BROWSER_KEY`, which `src/core/entry.ts`
  validates only on a local socket, scrubs from `process.env`, and exposes in-memory as `entry.desktopBrowser` for
  trusted in-process plugins (such as `@hostlet-plugins/browser`).
- **Desktop updates.** Packaged builds (and smoke runs) start a separate private updater socket (`<userData>/run/updater.sock`
  or `\\.\pipe\hostlet-updater-<32hex>`, gated by a separate 32-byte key via `HOSTLET_DESKTOP_UPDATER[_KEY]`, scrubbed
  from `process.env` into `entry.desktopUpdater`). The host (`ops` plugin) downloads and SHA-256 verifies GitHub Releases
  assets using the host's own proxy/network stack into `<userData>/updater/incoming/`, then requests `/apply` only after
  explicit local-console confirmation bound to a single-use `taskId`. The shell moves the package into an exclusive
  `<userData>/updater/jobs/<taskId>/` directory before re-hashing, writes a fixed out-of-app recovery guide at
  `<userData>/updater/RECOVERY.txt`, runs a dedicated no-force-kill upgrade shutdown, spawns a detached OS helper outside
  the app bundle/program directory (`hdiutil` + `ditto` + two-step rename or read-only `open-dmg` fallback on macOS;
  system PowerShell + NSIS `/S` on Windows), and settles the task once after the new version confirms `host.started` on
  the original data and topics directories.
- Closing the window keeps the host running in the tray; Quit stops it.
- The tray and a small startup window appear immediately while the login shell and host are prepared, so a slow shell does not look like a frozen app.
- **The terminal's environment.** Opened from Finder or the Dock, an app gets launchd's bare environment (PATH
  `/usr/bin:/bin:/usr/sbin:/sbin`). On macOS and Linux the shell reads the environment of the user's login shell
  (`$SHELL -i -l`, so `.zprofile` and `.zshrc` both count) and starts the host with it, so the host finds and starts the
  members' clients with the PATH, proxy and keys a terminal has. `HOSTLET_*` variables stay the app's own. If the shell
  gives nothing within 10 seconds, the host gets the app's own environment.
- **The same home as the command line** (`~/.hostlet`), unless `HOSTLET_HOME` is set. One host uses a home at a time: if
  one in a terminal has it, the app says so and closes; quit that one first. An app that already keeps its data in
  `<userData>/home` (the default up to v0.1.0-alpha.8, `~/Library/Application Support/Hostlet/home` on macOS) stays
  there, and Settings → Storage can move it. A run from source keeps to
  `~/Library/Application Support/@hostlet/desktop/home`.
  On Windows the first install asks for the data folder (default `%USERPROFILE%\.hostlet`; a silent first install takes
  `/DATADIR=<path>`) and records it in `HKCU\Software\Hostlet\DataDir`. A non-empty folder is allowed when it has no
  Hostlet-managed top-level names; the first host start records its other entries as user files so later moves keep
  them in place. The folder stays apart from the program folder (fixed, per user). Reinstalls and upgrades keep the recorded one without asking. The
  shell passes the folder as `--home`, so Settings → Storage can move it later; an environment `HOSTLET_HOME` stays fixed.
- **Permissions** are refused unless listed: the console's own pages may notify, use the clipboard and go full screen;
  sites in the built-in browser may only go full screen and write to the clipboard.

## Run from source

```sh
cd packages/desktop
npm install
npm start          # its own home under the app's data directory unless HOSTLET_HOME is set
npm run smoke      # hidden end-to-end check; exit code 0 when everything works
```

On macOS and Linux the smoke check starts the app as Finder does, with only launchd's bare PATH and a stand-in `codex`
that only a throwaway `.zshrc` puts on PATH, and requires the host to find it. `node scripts/smoke.mjs <executable>`
checks a packaged app the same way (CI does, for `Hostlet.app`).
It ends with the tray menu's Restart: the console has to open its restart dialog, and the host to come back.

From source the host runs on the `node` that ran `npm start` (Node 24; `HOSTLET_NODE` overrides it).

For a smoke run that leaves nothing behind, point both places at a temporary directory:
`HOSTLET_DESKTOP_DATA=$tmp HOSTLET_HOME=$tmp/home npm run smoke`.

## Installers

```sh
npm run stage [-- <hostlet.tgz>]   # the hostlet package (packed from the repository when omitted) installed for each
                                   # architecture, and Node 24 for each, checked against nodejs.org's SHASUMS256.txt
npm run dist                       # dist/Hostlet-<version>-arm64.dmg and dist/Hostlet-<version>-x64.dmg
npm run stage:win [-- <hostlet.tgz>]   # the same for Windows x64
npm run dist:win                   # dist/Hostlet-<version>-x64.exe (NSIS, installs for the current user)
```

The Windows uninstaller (which an upgrade also runs) removes only the program's own files, listed at build time in
`resources\program-files.txt`; anything else in the program folder, such as data moved there in Settings, stays.
An install whose uninstaller predates that list (test builds only) deletes its folder whole, so the installer refuses
to upgrade it and changes nothing: move any data out in Settings, uninstall it, then install.
`scripts/installer-check.ps1` (run by CI on Windows) checks upgrade, uninstall and reinstall around such data, and
that a refused install changes nothing.

Windows installs are not code-signed: SmartScreen warns on first run (**More info → Run anyway**). Quitting asks the host
to stop through its keyed private socket and checkpoint SQLite, then waits up to 15 seconds before ending the process
tree as a fallback. Members are stopped by the host's normal shutdown path.
The Windows installer is built and checked on CI's Windows runner (building it on macOS needs electron-builder's
Windows tools from GitHub).

The app carries `hostlet` installed as `npm i -g hostlet` lays it out (`Resources/hostlet`) and its own Node 24
(`Resources/node`); electron-builder's `afterPack` copies both in, as it leaves `node_modules` out of extra resources.
`stage` drops what hostlet never loads (parts of pdf.js and node-pty, type declarations, source maps, debug symbols: see
`dropUnused`) and opens a terminal with what is left of node-pty. Electron keeps only its English and Chinese locales.

`dist` goes past electron-builder's options in two places. The disk images are converted to LZMA. On Windows it changes
the NSIS template in `node_modules`: the unpacked program is moved into the program folder instead of copied, no copy of
the installer is left in `%LOCALAPPDATA%\hostlet-desktop-updater`, and a single process still running from the program
folder is noticed. It stops when an electron-builder update has changed those spots.
CI builds the installers from the same tarball it tests and opens the Apple silicon and the Windows app hidden to check
them end to end; a version tag attaches them to the GitHub Release.

The app is ad-hoc signed, not notarized. The first time it is opened, macOS refuses it: open it once, then go to
**System Settings → Privacy & Security** and choose **Open Anyway** (on macOS 14 and earlier, right-click the app →
**Open**). After that it opens normally.
