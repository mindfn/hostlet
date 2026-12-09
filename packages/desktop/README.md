# @hostlet/desktop

The Hostlet desktop shell (Electron). It is not part of the `hostlet` npm package and adds nothing to it.

- **No TCP port.** The shell starts the host with `HOSTLET_LISTEN` on a socket in its own `0700` directory
  (`<userData>/run/host.sock`); no browser can reach it. Members reach the host's tools through the stdio bridge
  `bin/hostlet-mcp.js`, which the host hands out on its own.
- **The console** is `hostlet://app/`, forwarded by the shell to the socket (server-sent events included). A request
  to a custom scheme carries no `Origin`, so the shell sets it from Electron's `request.initiatorOrigin` (the origin that
  issued it, not controlled by the page); the host keeps
  taking changes only from `hostlet://app`, and a page of any other origin in a preview frame cannot change it.
- **Built-in browser.** With the host on the shell's socket, Settings → External link browser offers “Built-in browser”.
  Links then open in a window of the shell: a toolbar and the page in its own persistent session (`persist:browser`),
  which keeps logins and never shares the console's. No response header is changed.
- Closing the window keeps the host running in the tray; Quit stops it.
- **Its own home when run from source.** A host started from a terminal may already serve `~/.hostlet`, and two hosts
  on one home are not yet refused by the host; a packaged app waits for that (one host per home) before using `~/.hostlet`.
- **Permissions** are refused unless listed: the console's own pages may notify, use the clipboard and go full screen;
  sites in the built-in browser may only go full screen and write to the clipboard.

## Run from source

```sh
cd packages/desktop
npm install
npm start          # its own home under the app's data directory unless HOSTLET_HOME is set
npm run smoke      # hidden end-to-end check; exit code 0 when everything works
```

From source the host runs on the `node` that ran `npm start` (Node 24; `HOSTLET_NODE` overrides it). A packaged app
will carry its own Node 24 next to `hostlet` in its resources. Windows is not supported yet: the host refuses a named
pipe until its access is limited to this machine and user.

For a smoke run that leaves nothing behind, point both places at a temporary directory:
`HOSTLET_DESKTOP_DATA=$tmp HOSTLET_HOME=$tmp/home npm run smoke`.
