# Security Policy & Control Boundaries

Hostlet is designed around a simple rule: **`Host + let`** — a thin, local-first microkernel where plugins and agent CLIs can extend workflows, **but only within explicit boundaries permitted by the host and its owner**.

## Threat Model & Deployment Boundaries

1. **Local console and paired devices**
   - Hostlet is a single-owner application. It binds to `127.0.0.1:4170` by default. The private desktop socket and direct loopback requests with a loopback Host and no forwarding headers are local. Processes running on the computer share this trust boundary.
   - Use the [phone setup guide](README.md#access-from-a-phone) on a trusted network. Keep the raw port off the public internet. The remote public surface consists of the static console shell and the code exchange at `POST /api/pair`. Private files, events, plugin routes and APIs require a paired session. A paired browser can act as the owner, including approving changes and revoking other devices. Member bearer tokens, starting a pairing and local-page actions such as terminal access remain local-only.
   - Only one code is active at a time, bound to the selected origin. It expires after five minutes, five incorrect attempts or first use. The QR link carries the code in the fragment. Keep it private. The host stores a SHA-256 digest of the random session token in `devices.json`. A host-only, HttpOnly, SameSite=Strict cookie expires after 90 days of inactivity and has Secure set on configured HTTPS origins. Revoke lost devices under **Settings → Devices**. This also closes their event streams. Revocation cannot remove data already delivered to a browser.
   - Plain HTTP requires a trusted encrypted transport to keep the pairing code and session private. Cookies are shared across ports on a hostname. Use a dedicated hostname, a trusted proxy, HTTPS and access controls on the proxy. Disable proxy caching and buffering of event streams. Never send the link, cookie or code to a third-party QR service.
2. **Origin and proxy requirements**
   - State-changing requests under `/api/` require an allowed Origin. A remote browser must use the exact origin registered for its Host, including scheme and non-default port. `HOSTLET_ORIGINS` accepts comma-separated HTTPS origins without paths, credentials, wildcards, query strings or fragments. It neither creates a tunnel nor configures TLS.
   - Preserve the external Host, pass forwarding headers and protect the backend hop. The server uses forwarding headers only to disqualify local access. A tunnel that rewrites Host to the loopback address and discards all forwarding headers can make a remote connection indistinguishable from a local one. Never deploy that configuration. Check that an unpaired browser gets HTTP 401 at `/api/devices` before pairing.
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
