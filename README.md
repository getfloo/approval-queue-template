# Approval queue template for Floo

An internal approval queue: team members submit requests for discounts, purchases, access or time off, and admins approve or reject them with a comment.

![Approval queue running on Floo, with sample data](docs/screenshot.png)

## What you get

- **Team sign-in with roles.** Invite-only login in front of every page. Members see their own requests; admins see the whole queue and decide.
- **A queue admins can work.** Filter by status and category, open a request, approve or reject it with a comment.
- **An audit trail on every request.** Who submitted it, who decided, when, and why, recorded at the moment of each action.
- **Managed Postgres.** Tables and migrations with Drizzle, applied once per deploy.
- **An agent API.** List, submit and decide requests over a key-authenticated JSON API, described by a generated OpenAPI document, so an agent can work the same queue your team does.

## Run the first request locally

Use Node.js 24 and PostgreSQL 17 with `initdb`, `pg_ctl` and `psql` on `PATH`. In a fresh clone on macOS or Linux, run as a regular user.

```sh
npm ci --ignore-scripts --no-audit --no-fund
scripts/test-postgres
```

The test submits a request through the API handler. A second consumer sees an empty queue and the submitter gets 403 on a decision. Two authorized reviewers race to approve. One gets 200 and one gets 409. The test reruns the migrations, then fails a new migration in a temporary copy and verifies that the new column disappeared and the decision remained.

The test also discards a submission response, rotates the simulated key, retries a source event and restarts Postgres. Look for both results.

```text
PASS: 1 approved request, 1 conflicting decision, failed migration rolled back
PASS: 2 legacy rows, 1 request after retry, separate receipts for 2 consumers
```

The [test](tests/postgres.test.ts) uses a disposable Postgres database on a private Unix socket. It skips the hosted gateway and needs no keys. `floo dev` below uses your app's dev database instead.

## Try a time-off request

The same `scripts/test-postgres` command submits “Friday afternoon off” through
the form action. It denies a member’s approval, hides the request from a second
member and saves the admin’s decision. After a conflicting decision and a
database restart, the requester still sees “Coverage confirmed.”

```text
PASS: 0.5 day approved, hidden from a second member, decision retained after restart
```

The test supplies synthetic session headers and substitutes for Next.js navigation
and cache invalidation. Try the [staff workflow](https://getfloo.com/blog/how-to-build-a-time-off-tracker-with-claude)
in dev to check sign-in. The amount records the length of leave. The template
does not calculate balances or assign shifts.

## Deploy with your agent

Open the [template page](https://getfloo.com/templates/approval-queue) or [create your own repository](https://github.com/getfloo/approval-queue-template/generate). For [Claude Code](https://getfloo.com/docs/guides/agent-setup#allow-floo-commands), [Codex](https://getfloo.com/docs/deploy/codex) or another agent with terminal access, start in a clone of your copy.

```text
Read AGENTS.md and floo.app.toml. Keep the existing routes, access settings and migration command.
Run the local Postgres check in the README. Confirm the target org and app name with me.
Run floo deploy --preflight --json. Report any setup steps and wait for approval before deploying dev.
```

For a [Floo-hosted project](https://getfloo.com/docs/deploy/without-github), keep your project's app name when copying the template files. For your GitHub repository, commit and push any app name change before deploying. Use the [Floo CLI](https://getfloo.com/docs/introduction) from your own clone.

```sh
floo auth login
floo deploy --preflight --json
floo deploy
```

`floo deploy` connects your repository, creates the app named in `floo.app.toml` and deploys it. If Floo has no access to the repository yet, it stops with a link to install the Floo GitHub App; finish that and run `floo deploy` again.

Invite your team. Admins can approve; members can only submit:

```sh
floo apps invite finance@example.com --role admin
floo apps invite rep@example.com --role member
```

## Verify dev

Use a member account to submit a purchase. Have an admin approve it in `/queue`, then reopen the request as the member and check the reviewer, comment and time. For automated submissions, [save a source ID before sending](#retry-a-submission).

If dev still serves the previous revision, check `floo status --json` and open the [failed migration log](https://getfloo.com/docs/guides/deploy-migration-failed) for the failed deploy ID. Restore any edited migration from Git and add a new one. Check schema compatibility before a [code rollback](https://getfloo.com/docs/guides/rollbacks).

## Retry a submission

Send this JSON to `POST /api/requests` with an app API key scoped to `api`. Store the source event ID with the original input before sending. Use a different ID for each new purchase.

```json
{"sourceId":"po-417","title":"Boxes","category":"purchase","justification":"Shipping","amount":35}
```

| Result | Next action |
| --- | --- |
| 201 | Save the new request ID. |
| Timeout | Retry the same input and source ID as the same consumer. |
| 200 | Use the original request ID and its current decision. |
| 409 | Compare the original fields. The source ID is already in use for another payload. |

`sourceId` accepts 1 to 128 ASCII letters, digits or `._:-`. A replacement key for the same consumer keeps the same history. A different consumer starts its own history. Decision rights come from the current caller. Without a source ID each submission creates a row.

[Migration 0003](drizzle/0003_request_receipts.sql) adds a receipt table. The [handler](lib/requests.ts) saves the receipt and request in one transaction. Keep receipts for as long as senders can retry. Wait until every serving revision handles `sourceId` before enabling retries. Pause retries before rolling back to older code, which ignores the field. Check the queue manually for submissions made on older revisions.

### Recover when the sender stops

Run `scripts/test-postgres` with Node 24. Expect `PASS: sender resumed one purchase, late reply kept the approval`.

The [sender](examples/approval-sender.ts) saves the purchase in SQLite before its first attempt. A [test transport](tests/postgres.test.ts) calls the app's handler and holds back the first response. A reviewer approves the request. The sender process exits without saving a receipt. After Postgres restarts, a new sender reads its pending event from disk and recovers the approved request. Delivering the old pending response last leaves the approval intact.

Use one private, durable file per app environment. This example takes whole-number purchase amounts and a callback that posts the saved JSON with the consumer's current key. Keep the key outside the file. Check errors before retrying. A 409 needs reconciliation with the original event. An empty outbox means every submission has a request ID. Poll the queue separately for later decisions.

## Customize

Give your agent prompts like these:

- "Stop admins from approving their own requests, and show the request as needing another admin."
- "Add a cost center field to requests, require it for purchases, and add it as a queue filter."
- "Let admins reopen a decided request, and keep every decision in a history table shown on the request page."
- "Require two admin approvals for purchases above an amount set in one constant."
- "Add a CSV export of the filtered queue for the monthly finance review."

## Local development

```sh
npm ci
floo dev --fixture-user you@example.com --fixture-role admin
# In another terminal in the same directory
floo run --service web -- npm run seed
```

`floo dev` runs the migrations and starts the app against your dev database. Open the auth-proxied URL it prints to be signed in as the fixture user; use `--fixture-role member` to see the app as a member. `npm run seed` adds sample requests to an empty dev database, once; it never runs in production. `npm test` runs the type check, lint and tests without a database.

## How it works

| Route | Who | What |
| --- | --- | --- |
| `/` | Everyone | Your requests and their status |
| `/requests/new` | Everyone | Submit a request |
| `/requests/[id]` | The requester and admins | Details, audit trail, and the approve/reject form for admins |
| `/queue` | Admins | Every request, filtered by status and category |
| `/api-docs` | Everyone | The API reference |
| `/api/*` | Members' Floo keys and app API keys | The JSON API |

**Roles.** Floo sends each signed-in person's role (`admin` or `member`) to the app. The server checks it on every page and action; hiding a button is never the permission.

**Data model.** The `requests` table records title, category (`discount`, `purchase`, `access`, `time_off`, `other`), optional amount, justification, status (`pending`, `approved`, `rejected`), who submitted it, and who decided, when and with what comment. A request is decided once. A `users` table keeps the people who have signed in.

**API.** Call `/api` as yourself with your own floo key, or give a program an app API key with the `api` scope. With your floo key, your role decides what you can do: only admins approve or reject. An app API key also needs `approvals.decide` to approve or reject, and its consumer is recorded as the decider.

| Method | Path | Does |
| --- | --- | --- |
| `GET` | `/api/requests?status=&category=` | List requests. Admins and keys with `approvals.decide` see all; others see their own. |
| `POST` | `/api/requests` | Submit a request as the key's consumer |
| `POST` | `/api/requests/{id}/decision` | Approve or reject a pending request |
| `GET` | `/api/openapi.json` | The OpenAPI document |

```sh
floo apps consumers create queue-agent
floo apps keys create queue-agent --consumer queue-agent --scope api --scope approvals.decide
curl -H "Authorization: Bearer $KEY" "https://<your-app-url>/api/requests?status=pending"
```

`AGENTS.md` is the working guide for coding agents: layout, identity rules, schema changes, and adding endpoints.

---

Built on [floo](https://getfloo.com): build internal software.
