# Security

Report a vulnerability privately, never in a public issue, through the advisory form:

https://github.com/vitaliyhayda/claude-transplant/security/advisories/new

Expect a reply within a week.

Local CLI moves use no network or Keychain unless they must recover pending cloud work. The `accounts` command and menubar panel may read Claude Desktop's cookie database and its Safe Storage key from macOS Keychain to fetch identity and organization memberships from `https://claude.ai`. The lookup saves email, organization names and memberships in the tool's `logins.json`, without reading session history or archiving Remote Control copies.

Source cloud checks, enabled by `--cloud` and the menubar's Move, use the same login to read private Remote Control metadata and history, then archive a source copy only after local verification. Pending cloud work and Undo can also use that login to archive or restore copies. Cookies are decrypted only in memory, sent only to `https://claude.ai`, and never printed or persisted by claude-transplant. Local transcripts are not uploaded. Cloud reconciliation fails closed on authentication, organization, status, history, or response-shape changes.

The menubar asks `https://registry.npmjs.org` for the latest version at launch and every 6 hours, and the request carries no account or machine details.
