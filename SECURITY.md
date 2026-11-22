# Security Policy

LINE.js is a **local-only** web client for LINE, built on the unofficial `@evex/linejs` library. It
handles account credentials, end-to-end-encryption key material and private messages, so the bar for
security reports and for security-relevant changes is deliberately strict.

This document states what is protected, how the protections are enforced, what is explicitly **not**
protected, and how to report a problem. Where a protection is enforced in code, the file is named so
the claim can be checked.

## 1. Supported versions

| Version | Supported |
|---|---|
| Latest published release (`vX.Y.Z` tag on GitHub) | Yes |
| `main` | Best effort; may contain unreleased work |
| Anything older than the latest release | **No.** Update with `npm run update` |

Fixes are released as a new patch (or minor) version only. Backports to older versions are not made.

## 2. Reporting a vulnerability

**Do not open a public issue, pull request or discussion for a suspected vulnerability.**

Use GitHub private vulnerability reporting for this repository:
**Security tab → "Report a vulnerability"** (<https://github.com/JS-PACKAGE/LINE.js/security/advisories/new>).

> **Status (2026-10-08, verified):** private vulnerability reporting is currently **disabled** on
> <https://github.com/JS-PACKAGE/LINE.js>, so the button above is not available yet. It is enabled by
> the repository owner under
> *Settings → Code security and analysis → Private vulnerability reporting*. Until then, open a public
> issue that says only "security report, no details" and asks the owner for a private contact channel —
> an owner reply gives you a channel, and the discussion then continues privately. Do not paste
> vulnerability details in a public issue.

A useful report contains:

- The affected version (`package.json` version or release tag) and Node.js version.
- The impact in one or two sentences, and which rule in section 4 it breaks, if any.
- Minimal reproduction steps or a proof of concept.
- Whether the issue needs a local process, a malicious web page, a malicious LINE message/sender, or a
  network position.

**Never include real credentials.** Do not attach `session.json`, `config.yaml`, auth tokens, QR URLs,
PIN codes, E2EE keys, or real message contents. Redact them. If a reproduction needs account state,
describe it instead of sending it.

### Response targets

These are targets, not guarantees; this is a volunteer-maintained project.

| Stage | Target |
|---|---|
| Acknowledge receipt (once the report has actually reached the maintainers) | 3 days |
| Initial assessment (accepted / declined, severity) | 7 days |
| Fix or mitigation for Critical / High | 14 days |
| Fix or mitigation for Medium / Low | 60 days |
| Public disclosure | After a fix is released, or at most 90 days after the report, whichever comes first |

Severity follows CVSS v3.1 base scoring, adjusted for the local-only deployment model. Reporters are
credited in the advisory unless they ask not to be.

### Good-faith research

Research that follows these rules will not be pursued by the maintainers:

- Test **only against your own LINE secondary account** and your own machine. Never against other
  people's accounts, chats or contacts.
- Do not send messages, read receipts or friend/group actions to real contacts while testing. Reporting
  your own read position changes state visible to the other party.
- Do not attempt to attack LINE's servers or infrastructure. LINE.js is a client; server-side issues
  belong to LINE Corporation.
- Do not exfiltrate, retain or disclose data you encounter; stop and report as soon as impact is shown.

## 3. Scope

### In scope

- Anything that lets a party other than the user read or send LINE data, or obtain `session.json`
  contents, QR URLs, PINs or tokens, through LINE.js code.
- Bypasses of the Host/Origin/cookie checks, the bot API's token and scope checks, CSP, rate limits,
  size limits or input validation described in section 4.
- A malicious LINE message, sticker, avatar or media object that causes code execution, script
  injection, out-of-bounds file access, memory exhaustion, or a crash of the local process.
- Credential or key material appearing in logs, error messages, WebSocket frames, or shared state.
- The update mechanism (section 5) running, downloading or trusting anything it should not.
- Dependency vulnerabilities with a high or critical advisory that are reachable in this project.

### Out of scope

- Vulnerabilities in `@evex/linejs`, LINE's servers or apps. Report those upstream. (A LINE.js-side
  mitigation of an upstream bug is welcome as a report only if LINE.js's own behavior is wrong.)
- Account restriction or ban risk from using an unofficial client. This is a known, documented risk
  (section 6); use a secondary account.
- An attacker who already runs arbitrary code as the same OS user, has root, or has physical access
  (see section 6).
- Deliberately editing the code or `config.yaml` to weaken a control. In particular, `server.host` is
  whatever `config.yaml` says (see section 4): choosing a non-loopback address, or listing chats in
  `api.chats`, is the user's decision and is not a vulnerability by itself. Modifying the program to
  remove a check is not a vulnerability either.
- Missing hardening headers or best-practice findings without a demonstrated exploit path.
- Denial of service that requires the already-trusted local browser tab.
- Findings from automated scanners without a working proof of concept.

## 4. Security architecture and where it is enforced

These are hard rules for the project. A change that weakens any of them needs explicit maintainer
approval, and a regression against any of them is treated as a vulnerability.

### Network exposure

| Rule | Enforcement |
|---|---|
| The listen address is whatever `server.host` in `config.yaml` says (hostname, IPv4 or IPv6; malformed values fail startup with `CONFIG_INVALID`). The shipped default and template are `127.0.0.1` and must never be `0.0.0.0`. Starting on any non-loopback address prints a warning, because the page has no password: whoever can reach the address can operate the signed-in account. | `src/config.ts`, `src/main.ts` |
| Every HTTP request is rejected when `Sec-Fetch-Site: cross-site`. The `Host` header is **not** pinned, on any bind (owner's decision, so the service works behind a reverse proxy, LAN name or tunnel); the cost is that DNS rebinding is not defended, since a page on an attacker domain resolving to the listen address is same-origin with itself. Keep the service on `127.0.0.1` unless the network is trusted. | `src/http/server.ts` |
| A WebSocket upgrade must pass **all** of: path `/ws`, an `http`/`https` `Origin` whose host equals the `Host` header (the scheme is not pinned so a TLS-terminating reverse proxy or custom domain works), and the per-process browser cookie. | `src/http/server.ts` (`authorizeUpgrade`), `src/ws/hub.ts` |
| The browser cookie is a 256-bit random per-process token, `HttpOnly; SameSite=Strict`, compared in constant time. It is issued only with the page. | `src/http/server.ts` |
| `POST /media/upload` additionally requires same-origin `Origin` and the cookie, so another website cannot queue media for sending. | `src/http/server.ts` |
| A strict CSP (`default-src 'none'`, `script-src 'self'`, `frame-ancestors 'none'`, no inline script) and `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store` are sent on every response. The one exception is the public build output under `/assets/` (content-hashed file names, no account data), which is `public, max-age=31536000, immutable`. | `src/http/server.ts` |
| There is no HTTP login endpoint. Login runs only over the WebSocket. The CLI (`npm run cli`) is a client of that same WebSocket; it never reads or writes `session.json` itself. | `src/ws/hub.ts`, `src/cli.ts` |

### Bot API (`/api/ws`, off by default)

| Rule | Enforcement |
|---|---|
| The endpoint exists only when `api.enabled` is `true`, and `api.chats` must then list at least one valid chat id (an empty list is a startup error, never "everything"). | `src/config.ts` |
| An upgrade needs **no `Origin` header** (every browser WebSocket sends one, so no web page can use this endpoint even if the token leaks into it) and `Authorization: Bearer <token>`; the `Host` header is not checked. Failures all look the same (403); more than 4 concurrent bots get 429. | `src/http/server.ts` (`authorizeApiUpgrade`), `src/ws/hub.ts` |
| The token is 256 bits of randomness with a `linejs_` prefix. By the maintainer's decision (2026-10) it is stored **in clear** as `api.token` in `config.yaml` (git-ignored; the service sets the file to mode `0600` and rewrites only that key via temporary file and rename), and a hand-written value of 16–512 visible ASCII characters is accepted too; the former hash file `api-token.json` is deleted at startup. Anyone who can read `config.yaml` can therefore act as the bot. It is compared in constant time and sent over the socket only to the connection that asked for it. It is never logged or broadcast. | `src/http/apiToken.ts`, `src/ws/hub.ts`, `src/cli.ts` |
| Regenerating or revoking the token closes every bot connection immediately. Only ordinary `/ws` connections (the web page, or the local CLI, which obtains the page cookie the same way) can create or revoke it; a bot cannot. | `src/ws/hub.ts` |
| A bot may send only `message:send` (text, or a file the bot itself uploaded through `POST /api/media/upload`), `history:fetch`, `profile:get` (this account's own profile, the same one `auth:ready` carries; no LINE request), `chat:admins:get`, `chat:membership:get`, `chat:member:remove`, `chat:message:delete`, `chat:admin-token:get`, `chat:admin-token:consume` and `ping`; everything else, including login, logout, read receipts and stickers, is `UNKNOWN_TYPE` or `INVALID_REQUEST`. It can reach only the chats in `api.chats` (anything else is `UNKNOWN_CHAT`), receives only live messages (no replay, no read positions) and never receives media bytes. | `src/ws/hub.ts`, `src/ws/requests.ts` |
| Bot uploads (`POST /api/media/upload`) use the same authentication as `/api/ws`: `api.enabled`, no `Origin`, and a valid Bearer token compared in constant time; bytes travel only over HTTP. Content is typed from the bytes, never from the name or `Content-Type` (which only selects the size budget): PNG/JPEG/GIF images, MP4/MOV videos, M4A voice messages (refused unless `moov/mvhd` gives a length), and MP3, PDF (`%PDF-` plus a version digit) or well-formed UTF-8 text without control characters other than tab, line feed, form feed and carriage return, sent as file attachments. Attachment names come from percent-encoded `X-File-Name`, with control characters, `/` and `\` replaced, at most 255 characters, and the extension forced to match the content. Files are capped by `limits.uploadFileMaxBytes` (default 50 MiB, at most 200 MiB); all bots share one `limits.uploadsPerMinute` budget separate from the page's. Upload ids are bound to the bot owner: pages cannot send bot uploads, bots cannot send page uploads, and each id is sent once and expires after 10 minutes. | `src/http/server.ts`, `src/media/service.ts`, `src/ws/hub.ts` |
| Sending is limited per connection (`limits.sendsPerSecond`, at most 5/s) and across all bots (`api.sendsPerMinute`, at most 120/min). | `src/ws/hub.ts`, `src/limit.ts` |
| `hello.capabilities` advertises `chat:admins`, `chat:admin-token`, `chat:members`, `chat:member-joined`, `chat:member-updated`, `chat:message-delete`, `chat:note-posted` and `media:upload` only on the bot endpoint. `chat:admins:get` is restricted to known, allowed OpenChat rooms while signed in; other chat kinds are unsupported. For a community's main chat (`SQUARE_DEFAULT` in the latest chat list) the adapter asks `searchSquareMembers` for joined administrators/co-administrators and re-checks every result's community, role and membership state; other chats, an unloaded chat list, or a failed or malformed search enumerate all chat members instead. It returns administrators/co-administrators plus the authenticated account's `ownMemberId` from `getSquareChat.squareChatMember`, only to the requester. Both own and administrator IDs must match `/^p[A-Za-z0-9]{10,64}$/`; invalid data or incomplete pagination fails closed, never returning partial results. Old-session results and failures are discarded. Queries share the per-connection 10/s budget with history/profile; browser `/ws` rejects them. The old `chat:admins` request is not accepted. | `src/ws/hub.ts`, `src/line/provider.ts` |
| Member removal (pages and bots; by owner decision it covers OpenChat rooms and ordinary groups). `chat:membership:get` answers only with this account's own standing in a group or OpenChat chat (its member id and, in OpenChat, whether it is an administrator/co-administrator from `getSquareMember`); other chat kinds are `MEMBERSHIP_UNSUPPORTED`. `chat:member:remove { chatId, memberId, block? }` is accepted only while signed in for a known group (member ids `u…`, through `deleteOtherFromChat`; `block` is `MEMBER_REMOVE_UNSUPPORTED`) or OpenChat chat (member ids `p…`, through `updateSquareMember` attribute 5 with `KICK_OUT`, or `BANNED` when `block` is set). The adapter never targets the account itself and, for OpenChat, first confirms through `getSquareMember` that the target belongs to the same community as the chat, so a bot cannot reach other communities through an allowed chat. The server does not decide permissions: LINE does, and a refusal is the generic `MEMBER_REMOVE_FAILED`. Bots are limited to `api.chats`; removal shares the per-connection send budget (5/s), membership lookups the 10/s history budget. The web page shows "踢出"/"踢出並封鎖" only in groups or in OpenChat rooms where the account manages the community, behind a confirmation. Success is logged as chat id, member id and `block` only. Whether `BANNED` matches LINE's "kick and block" is inferred from the protocol enum and other clients, not yet confirmed with a real account. | `src/ws/hub.ts`, `src/line/provider.ts`, `web/main.ts` |
| Deleting someone else's message (pages and bots; by owner decision, OpenChat administrators/co-administrators only). `chat:message:delete { chatId, messageId }` is accepted only while signed in, for a known OpenChat chat (other kinds are `MESSAGE_DELETE_UNSUPPORTED`; bots only within `api.chats`), and only for a message this server has shown that is not taken back, not a chat event and not this account's own (those are taken back instead). The adapter calls `SquareService.destroyMessage`; the server does not decide permissions and a refusal by LINE is the generic `MESSAGE_DELETE_FAILED`. Success answers `chat:message:deleted` to the requester and shows the message as taken back to pages and allowed bots. It shares the per-connection send budget (5/s). The page offers it only where this account is an administrator or co-administrator, and asks for confirmation. Only `chat=… message=…` is logged. Not yet confirmed with a real account. | `src/ws/hub.ts`, `src/line/provider.ts`, `web/main.ts` |
| A successful administrator query permits that bot connection to mention returned administrators who have not spoken, only in that same chat. This grant never populates the shared message cache or authorizes other sockets/pages. A new query immediately revokes the previous grant, even if rate-limited or later failing; superseded queries cannot reauthorize old members. Disconnect, logout and account changes invalidate grants and pending results. Ordinary mention permissions for senders of displayed messages are unchanged. | `src/ws/hub.ts` |
| Within one account session, administrator queries for the same chat share only in-flight retrieval. Completion or failure removes the entry; completed role lists are not cached. Every request still passes its own chat authorization and rate limit, and grants remain connection-local and latest-query-only. Account changes and teardown invalidate old work; late cleanup cannot remove a replacement query. | `src/line/provider.ts`, `src/ws/hub.ts` |
| Per-chat administrator tokens are 256-bit random secrets prefixed `chatadm_`, held only in memory for the signed-in account. By owner decision, pages and authenticated bots can retrieve plaintext, and every connected bot is **pushed** the current token of each known chat in `api.chats` on connect, login, chat-list refresh and after each redemption; bots never receive tokens for other chats. Page plaintext goes only to the requesting tab; nothing is replayed to pages, logged or stored in the browser. Retrieval and bot-only redemption share the per-connection 10/s history/profile budget. Redemption validates format, compares in constant time, and replaces the token synchronously before acknowledging, so concurrent requests have one winner. Pages receive only a secret-free invalidation. Logout, account changes, shutdown and chat removal revoke tokens. Success grants no LINE role, API credential or mention privilege, and does not prove WEB use because API clients can read plaintext. | `src/ws/hub.ts`, `web/main.ts` |
| OpenChat member joins (`NOTIFIED_JOIN_SQUARE_CHAT`, which LINE reports only in each chat's own `fetchSquareChatEvents` stream) are read only for OpenChat chats in `api.chats`, each read by linejs' own `SquareChat.listen()` once a second (owner decision; a failed start begins again with a new chat object after a pause doubling up to 60 seconds); joins from before sign-in are skipped. They are pushed as `chat:member-joined { chatId, member: { userId, displayName, pictureId?, pictureUrl? } }` to every bot connection, only for chats in `api.chats` and only while signed in; pages never receive it and nothing is replayed. Off-shape payloads (chat id not `m…`, member id not matching `/^p[A-Za-z0-9]{10,64}$/`, non-string name or picture hash) are dropped. A join grants no extra mention permission. By owner decision the service log records the chat and member IDs, the display name (JSON-quoted, so it stays on one line) and the public picture URL on `obs.line-scdn.net`. | `src/line/provider.ts`, `src/ws/hub.ts`, `src/main.ts` |
| OpenChat member profile events (`NOTIFIED_UPDATE_SQUARE_MEMBER_PROFILE`, read from the same per-chat streams as joins, only after catching up) are compared with a per-chat member cache read once at start (`getMembers()`, every page) and pushed as `chat:member-updated` only when the display name or picture hash changed, with `changes` naming which: bots only, only for chats in `api.chats`, only while signed in, never replayed. Members not in the cache only fill it; events whose revision is not newer than the cache (LINE replays old ones), events changing neither field, malformed members and members who are no longer joined are dropped with id-only diagnostics; read failures are logged once per streak with the chat id and an error class only, and picture URLs follow the join rules. | `src/line/provider.ts`, `src/ws/hub.ts` |
| Join avatar URLs use only a validated photo hash or, if unavailable, the validated member ID at the fixed `https://obs.line-scdn.net/r/g2/member/` path. No arbitrary URL, credentials, extra member request, or image bytes are included in the join notification; `pictureId` may be absent even when `pictureUrl` is available. | `src/line/provider.ts` |
| Note (記事本) post notifications (`POSTNOTIFICATION` with `serviceType` `GB` for groups or `SN` for OpenChat) become a `note` card only when the `postEndUrl` is exactly a group note link (`homeId=c…`) or an OpenChat note link (`squareMid=s…`) with a safe `postId`; anything else stays a placeholder. Only live, newly stored messages in `api.chats` chats, while signed in and at least one bot is connected, trigger a fetch of the full text through LINE's note API (linejs `base.timeline.getPost`, which issues a LINE Timeline channel token on first use). The adapter reads only notes it has itself seen announced (at most 100 remembered) and only from that chat's own home: a group note's `homeId` must equal the group, an OpenChat note's `squareMid` must equal the chat's community per `getSquareChat`, so a crafted notification cannot read another group's or community's notes. The answer must name the requested `postId` and carry string text of at most 20,000 characters; there is a 15 s deadline and a 20 fetches/min cap across all chats. Results go only to bot connections as `chat:note-posted`, never to pages, never replayed, discarded after an account change; failures are reported to bots as the generic `NOTE_FETCH_FAILED`. Note text is never logged or stored. For troubleshooting the log records, per possible note message, its content type, `serviceType`, `locKey`, `postEndUrl` (chat and post ids), metadata field names and excerpt length; skip reasons; pushed text length; and failure reasons limited to this service's own codes plus LINE's status code and a short (80-character, JSON-quoted) status message — other errors only by their error class name. Unhandled LINE operations and OpenChat events are logged by type only, never their parameters. | `src/line/notes.ts`, `src/line/provider.ts`, `src/ws/hub.ts` |
| OpenChat notes produce no chat message; LINE only pushes `NOTIFIED_UPDATE_SQUARE_NOTE_STATUS` (community id, note count, newest creation time) on the account-wide OpenChat stream. Such a status is acted on only when the community id is well-formed, its newest creation time is later than sign-in or the last one handled (so deletions and repeats do nothing), and a watched chat (an OpenChat chat in `api.chats`, watched only while the API is enabled) belongs to that community per `getSquareChat`. The service then reads that community's note list (`base.timeline.listPost`) and the full text of at most 5 new posts (`base.timeline.getPost`), one check per community at a time, each post reported once, with the same 15 s deadline, `postId` check and 20,000-character limit. The result is pushed as `chat:note-posted` only to bots, only for those chats, only while signed in; failures are the generic `NOTE_FETCH_FAILED` and their internal reason stays in the local log. | `src/line/provider.ts`, `src/line/notes.ts`, `src/ws/hub.ts` |

### Secrets and credentials

| Rule | Enforcement |
|---|---|
| The QR URL and PIN are sent **only** to the connection that sent `auth:start`, once. They are never broadcast, replayed on reconnect, logged, or written to disk. `auth:state` carries no secret. | `src/ws/hub.ts`, `src/line/login.ts` |
| `session.json` is created with mode `0600` using `O_EXCL \| O_NOFOLLOW`, re-tightened to `0600` if it exists, must be a regular file owned by the current user, and is rejected if it is a symlink or corrupt (it is never overwritten in that case). | `src/line/session.ts` |
| Session writes are serialized and atomic (temporary file `0600`, fsync, rename). A write failure is surfaced and is not silently swallowed. | `src/line/session.ts` |
| `session.json` and `config.yaml` are git-ignored. The process runs with `umask 077`. | `.gitignore`, `src/main.ts` |
| Logs never contain credentials, tokens, QR URLs, PINs, key material, or package error objects. Operation failures and process-level exceptions are logged only as fixed codes locally, never upstream error names or messages; clients only ever receive a generic message. | `src/ws/hub.ts`, `src/main.ts`, project rule |
| On logout or auth failure, the message cache, media cache and read state are cleared from memory. | `src/ws/hub.ts` |
| Decrypt or parse failures **fail closed**: a placeholder is shown; content is never guessed. | project rule |

### Input, limits and abuse resistance

| Rule | Enforcement |
|---|---|
| WebSocket frames are capped (`maxPayload`, at most 256 KiB). Every socket has an `error` handler, so an oversized frame cannot crash the process. | `src/ws/hub.ts`, `src/config.ts` |
| Browser snapshot replay is paced by completed sends. Deferred increments and socket buffering share the 8 MiB backpressure budget; a stalled replay send is terminated after 30 seconds. Logout, account changes, disconnect and shutdown invalidate queued work; bots still receive no replay. | `src/ws/hub.ts` |
| Per connection: `message:send` is limited (at most 5 per second); history and sticker requests are limited; uploads are limited per minute and by size. | `src/ws/hub.ts`, `src/http/server.ts`, `src/limit.ts` |
| Inputs are validated: `chatId` format, text length (at most 8000), history `limit` (at most 100), positive-integer sticker ids, reply and mention targets that this server has already shown. | `src/ws/requests.ts`, `src/ws/hub.ts` |
| Taking a message back (`message:unsend`) is page-only and shares the send rate limit. The server sends it to LINE only for a message it has shown that this account sent (its own mid, or in OpenChat the member id its own sends came back with); bots cannot. | `src/ws/hub.ts`, `src/ws/requests.ts` |
| Reacting (`message:react`) is page-only and shares the send rate limit. Only LINE's six predefined reactions are accepted, and only for a message the server has shown that was not taken back; bots cannot. | `src/ws/hub.ts`, `src/ws/requests.ts` |
| Uploaded media types are decided from the bytes, never from the client-supplied type or file name. | `src/media/service.ts` |
| Outbound JSON response limits are enforced during UTF-8 decoding, before parsing: release metadata 1,048,576 UTF-16 code units, sticker package metadata 1,000,000. Oversized streams are cancelled; existing declared-length checks remain in place. | `src/response.ts`, `src/update/checker.ts`, `src/line/provider.ts` |
| Binary data never travels over the WebSocket; it is served over HTTP. | design rule |

### Media and content

| Rule | Enforcement |
|---|---|
| Received media can only be requested for message ids this server has itself seen (`msg-<id>`), so the browser cannot use the logged-in session to probe arbitrary LINE objects. The chat list's last-message previews do not count as seen: they never make media fetchable. | `src/line/provider.ts`, `src/media/service.ts` |
| Media types are determined from content bytes; SVG and HTML are never served as received media. | `src/media/service.ts` |
| Received files (`file-<id>`, same seen-message rule and size limit) are never sniffed or shown inline: always `application/octet-stream` with `Content-Disposition: attachment`, `no-store`, and no longer served once taken back. | `src/line/provider.ts`, `src/http/server.ts` |
| Download size is capped (`limits.downloadMaxBytes`, default 50 MiB, at most 100 MiB) and the media cache is a bounded LRU. | `src/line/provider.ts`, `src/media/service.ts` |
| Media fetching allows at most 4 actual upstream jobs and 64 FIFO waiters globally, coalescing identical IDs. Overflow returns the existing not-found response. Forgotten/cleared work resolves without bytes; stale results cannot repopulate cache or reach waiters. Running work retains its concurrency slot until the upstream settles. | `src/media/service.ts` |
| Message media is served `private, no-store`; it must not linger in the browser cache. | `src/http/server.ts` |
| A message its sender took back keeps only sender and time in the cache (history pages and list previews included); its media is dropped from the media cache, queued work is cancelled, and results of an in-progress download are discarded rather than delivered to waiting requests or cached. It is no longer fetched from LINE. | `src/model/store.ts`, `src/ws/hub.ts`, `src/line/provider.ts`, `src/media/service.ts` |
| Avatar, sticker, sticker-pack icon and LINE emoji fetches use fixed LINE CDN origins with a timeout and `redirect: "error"`; emoji ids must be a 24-hex product id and a short number before they reach a URL. CDN bodies are limited to 2 MiB during streaming: declared oversized responses and streams that exceed the limit are cancelled rather than fully buffered. | `src/line/provider.ts`, `src/line/emoji.ts`, `src/media/service.ts` |
| Messages are never written to disk. At most 500 are kept per channel in memory, de-duplicated by message id. | `src/model/store.ts` |
| The frontend retains at most 500 messages per chat and 10,000 overall, with visible retention/search-scope notices. Historical windows remain navigable; reading an older window does not acknowledge unseen newer messages. Logout clears retained messages and virtual search rows. | `web/main.ts`, `web/retention.ts`, `web/searchWindow.ts` |

### PWA

The service worker caches only public static files (`/`, `/assets/*`, `/icons/*`, manifest, favicon).
`/media/*`, `/ws` and every non-GET request never pass through it, so private content cannot remain in
Cache Storage after logout (`web/public/sw.js`).

### Supply chain

- `@evex/linejs` and `@evex/linejs-types` are pinned to **3.5.0**. The upgrade from 3.4.2 was explicitly
  authorized by the user; future upgrades still require explicit maintainer approval. All direct
  dependencies are pinned to exact versions, and `package-lock.json` is committed.
- `thrift` remains forced to **0.23.0** through `overrides` after this upgrade (see [CVE-2026-41636](https://github.com/advisories/GHSA-r67j-r569-jrwp)).
  The override must not be removed while the upstream dependency is affected.
- This upgrade has not been verified with a real LINE account or passed a real LINE Gate. Earlier
  real-account observations for 3.4.2 do not establish compatibility of 3.5.0.
- `npm audit` must report no high or critical advisories before a release.
- New dependencies require justification; trivial functionality is written locally.

## 5. Update mechanism

The update mechanism is designed so that **LINE.js never downloads or executes new code on its own**.

- **Notification only.** On start and every 24 hours, the service makes one anonymous `GET` to the
  GitHub Releases API for this repository. No credentials, cookies, LINE data, or identifiers are sent
  beyond what any HTTPS request discloses (your IP address and a fixed `User-Agent`).
- **Strictly parsed.** Only `X.Y.Z` / `vX.Y.Z` tags count; pre-releases and drafts are ignored. The
  release URL is shown only if it points to this repository's `/releases/`. Release notes are untrusted
  and are never forwarded. Redirects are refused and the response size is capped.
- **Opt-out.** Set `update.check: false` in `config.yaml` to disable all outbound update checks.
- **Updating is a deliberate local command.** `npm run update` fast-forwards to the newest release tag
  only: it aborts if tracked files are modified or local commits exist that the tag does not contain. It
  then runs `npm ci` and `npm run build`. `--check` changes nothing; `--verify` additionally requires
  `git verify-tag` to pass. There is no web-triggered update, because that would turn any bug in the web
  layer into remote code execution.
- **Limit of the trust model.** The update trusts the `origin` git remote and GitHub's TLS. Tags are
  only cryptographically verified when `--verify` is used and the maintainers have signed the tag. Anyone
  who needs stronger assurance should review the diff between tags before updating.

## 6. Known limitations and accepted risks

Be aware of these. They are not bugs, and reports that only restate them will be closed.

1. **Unofficial API.** LINE.js uses a reverse-engineered client library. LINE may restrict or ban an
   account that uses it. Use a **secondary account** (LINE.js defaults to the `ANDROIDSECONDARY` device
   type).
2. **Local processes are not isolated from each other.** The browser cookie and Origin checks stop
   *other websites*. They cannot stop another process running as the same OS user, which can read
   `session.json` directly or fetch `/` to obtain the cookie (the bundled CLI does exactly that, by
   design). Treat the machine's user account as the trust boundary. The same applies to the bot API
   token: anyone who holds it can send messages as the account in the listed chats, read and redeem
   those chats' administrator tokens.
3. **Secrets at rest.** `session.json` holds credentials and E2EE key material in plaintext, protected
   only by file permissions (`0600`). Full-disk encryption and a locked screen are the user's
   responsibility.
4. **Read receipts change real account state.** When enabled (`chat.sendReadReceipts`, default `true`),
   opening a chat marks it read for the other party. Set it to `false` to stay unseen.
5. **Memory.** Cached messages and media live in process memory, are not zeroed on exit, and could
   appear in core dumps or swap.
6. **No transport encryption and no page password.** The page and WebSocket use plain `http://` and
   `ws://`, and the page has no login of its own. This is acceptable only on the loopback interface
   (the default). If you set `server.host` to another address, or put the service behind a reverse
   proxy, port forward, tunnel or container port mapping, anyone who can reach it can read your
   messages and operate the account, and traffic is readable on the network. That is your decision and
   your responsibility; the service only prints a warning.
7. **Bot automation.** A bot speaks as your real account. LINE may treat frequent or machine-like
   sending as abuse and restrict the account. Keep `api.sendsPerMinute` low and use a secondary
   account.
8. **Browser-side state.** The web page keeps the conversation in the page's memory; a browser
   extension or a compromised browser profile can read it. Desktop notifications are off by default;
   when turned on, sender names and message previews appear in the operating system's notification
   center, outside the page.

## 7. Hardening checklist for users

- Keep `server.host` at `127.0.0.1` unless you fully control the network; never expose the port to the
  internet.
- Leave `api.enabled` off unless you run a bot. If you do, list only the chats it needs in
  `api.chats`, keep the token out of git and shell history, regenerate it if it may have leaked
  (`npm run cli -- token`; `npm run cli -- token --revoke` revokes it without issuing a new one), and keep `api.sendsPerMinute` low.
- Use a secondary LINE account and review LINE's "logged-in devices" list periodically; remove the
  device if you stop using LINE.js.
- Keep `session.json` out of backups you do not control, and out of git. If it may have leaked, log out
  from the web page and remove the device from your phone's LINE settings.
- Run `npm run update -- --check` regularly (or leave `update.check` on) and stay on the latest release.
- Run `npm audit` after installing.
- Do not run untrusted browser extensions in the profile you use for LINE.js.

## 8. Coordinated disclosure

Please give the maintainers a reasonable chance to fix an issue before publishing details. After a fix
is released, the advisory will describe the affected versions, the impact, the fixed version, and any
workaround. If you believe a report is not being handled within the targets in section 2, you may
disclose after 90 days from your report.
