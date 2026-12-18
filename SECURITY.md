# Security Policy & Control Boundaries

Hostlet is designed around a simple rule: **`Host + let`** — a thin, local-first microkernel where plugins and agent CLIs can extend workflows, **but only within explicit boundaries permitted by the host and its owner**.

## Threat Model & Deployment Boundaries

1. **Local console and paired devices**
   - Hostlet is a single-owner application. It binds to `127.0.0.1:4170` by default. The private desktop socket and direct loopback requests with a loopback Host and no forwarding headers are local. Processes running on the computer share this trust boundary.
   - Follow the [phone setup guide](README.md#access-from-a-phone). The optional gateway serves the public pairing form, the minimal PWA shell and `POST /api/pair`. It dispatches authenticated requests with full owner permissions, including terminal access, client login, pairing, revocation and approvals. Remote member bearer tokens are rejected.
   - A single origin-bound code expires after five minutes, five errors, use or replacement. The QR link opens `/pair`. Enter the code separately and keep it private. If configured, the gateway requires a passphrase for pairing. It stores only a salted scrypt digest in `data/remote-access/access-key.json` with owner-only permissions. Changing the passphrase or port cancels any pending pairing code. Existing browser sessions remain valid. Moving the built-in gateway to the external plugin keeps this digest. Only legacy host-managed settings require setting the passphrase again. In the plugin’s `remote-access` directory, run `node scripts/drop-remote-access-key.ts /absolute/hostlet-home` to preview removing the obsolete key. Pass `--apply` once the old host has stopped.
   - The host stores device metadata and a SHA-256 digest of each random token in `data/remote-access/devices.json`. The host-only cookie is Secure, HttpOnly and SameSite=Strict, with a sliding 90-day lifetime. Revoke devices under **Settings → Remote access**. Revocation closes their event streams and blocks new requests. Data already delivered remains on the device.
2. **Gateway and transport boundaries**
   - Keep both ports private. Forward a dedicated HTTPS hostname to the plugin’s loopback gateway only. Preserve Host and disable proxy caching and buffering of event streams. Cookies are shared across ports on a hostname. Check that an unpaired client receives HTTP 401 on `/api/devices`.
   - The gateway checks Host against the active channel and requires the exact HTTPS Origin for writes. Native clients can present their paired device credential in `X-Hostlet-Device` and must also supply `X-Hostlet-Access-Key` when configured. A key alone grants no access.
   - The core accepts only local transports and rejects forwarded TCP requests. Never proxy to that listener, especially with a rewritten loopback Host and stripped forwarding headers. Only trusted in-process plugins may call `entry.dispatch` after authenticating their requests.
3. **Single declarative operation boundary (`entry.op`)**
   - Host capabilities are declared once with explicit JSON Schema validation and permission tiers.
   - High-impact host operations (such as plugin installation, configuration changes, host restarts, or repository release gates) surface structured approval cards for explicit human confirmation—or require cross-family verification where configured.
4. **Local secret & credential isolation**
   - Credentials managed by Hostlet live in `~/.hostlet/secrets/`.
   - Adapter subprocesses receive scoped environment variables only at the execution boundary; error reporting and logs are designed to avoid leaking raw API keys.
   - Agent CLIs run locally with the privileges of your OS user account—only attach project directories (`refs`) and enable external plugins you trust.
5. **External plugins & Skills**
   - External plugins execute local Node.js code inside the host process (or child processes they spawn). Review plugin source code before installing from a directory or archive.

## Reporting a Vulnerability

Please **do not** open a public GitHub Issue for security vulnerabilities.

- Use **GitHub Security Advisories** (`Security → Advisories → Report a vulnerability`) on [mindfn/hostlet](https://github.com/mindfn/hostlet) to report privately.
- Include a clear description of the boundary violation, reproduction steps, affected version/commit, and any suggested fix.
- We will acknowledge reports promptly and coordinate disclosure after a fix is verified.
