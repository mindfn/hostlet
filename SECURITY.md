# Security Policy & Control Boundaries

Hostlet is designed around a simple rule: **`Host + let`** — a thin, local-first microkernel where plugins and agent CLIs can extend workflows, **but only within explicit boundaries permitted by the host and its owner**.

## Threat Model & Deployment Boundaries

1. **Loopback-only by default (No built-in login)**
   - Hostlet binds to `127.0.0.1` (`4170` by default) and intentionally does not ship a multi-user authentication layer.
   - **Do not expose Hostlet directly to a LAN or the public internet.** If you need remote access, tunnel through a trusted private transport (such as SSH port forwarding or a private VPN you control) and treat anyone who can reach the port as the local machine owner.
2. **Origin enforcement on state-changing HTTP APIs**
   - Every non-GET request to `/api/` must carry the host's own `Origin` header (`http://127.0.0.1:<port>`), mitigating cross-site request forgery from other browser tabs.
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
