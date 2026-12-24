# Security

Report a vulnerability privately, never in a public issue, through the advisory form:

https://github.com/vitaliyhayda/claude-transplant/security/advisories/new

Expect a reply within a week.

Local CLI moves use no network or Keychain unless they must recover pending cloud work. The `accounts` command and menubar panel may read Claude Desktop's cookie database and its Safe Storage key from macOS Keychain to fetch identity and organization memberships from `https://claude.ai`. The lookup saves email, organization names and memberships in the tool's `logins.json`, without reading session history or archiving Remote Control copies.

Source cloud checks, enabled by `--cloud` and the menubar's Move, use the same login to read private Remote Control metadata and history, then archive a source copy only after local verification. Pending cloud work and Undo can also use that login to archive or restore copies. Cookies are decrypted only in memory, sent only to `https://claude.ai`, and never printed or persisted by claude-transplant. Local transcripts are not uploaded. Cloud reconciliation fails closed on authentication, organization, status, history, or response-shape changes.

For new menu bar and `--cloud` transfers, automatic checks and `phone-names` use the same login for the signed-in destination. Only the latest receipt qualifies, after verification and without held sessions, stopped local work or recovery in progress. Local-only moves and old receipts stay off. Listings with 100 sessions fail closed without writes.

Phone name restoration can send a matching Desktop title to claude.ai. Titles can contain private information. Hostname and loopback patterns can also match a deliberately chosen name, unless the server explicitly marks it as not generated. All final checks precede the durable write marker. The local receipt stores each attempted bridge and its old remote title in `phoneNames.attempted[].previousTitle` for manual recovery, without logging the title. A simultaneous phone edit can race the last check. Uncertain writes, including failed readback, are never retried. Undo does not restore remote titles.

Automatic checks handle at most one link per poll, with three checks per unchanged link per app run, at least five minutes apart. Missing links and failures count toward that cap. Manual CLI batches remain available. `phone-names --dry-run` only reads metadata and leaves receipts unchanged. No chat messages or transcript contents are sent by this feature.

The menubar asks `https://registry.npmjs.org` for the latest version at launch and every 6 hours, and the request carries no account or machine details.
