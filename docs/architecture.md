# Architecture

## Overview

webhook-hub is a single Hono HTTP service that receives webhooks from multiple sources (GitHub, Sentry, Grafana, tq, and Mailpit), applies a small set of filters, and posts matching events to Slack or dispatches a GitHub Actions workflow.

```mermaid
sequenceDiagram
  participant SRC as Webhook source (GitHub / Sentry / Grafana / tq / Mailpit)
  participant POD as webhook-hub
  participant TQ as tq API
  participant SLACK as Slack
  participant GITHUB as GitHub Actions API

  SRC->>POD: POST /<source> (webhook payload + signature header)
  POD->>POD: verify signature, parse JSON
  alt Sentry or tq
    POD-->>SRC: 200 { ok: true }
    POD->>POD: schedule dispatch
  else GitHub, Grafana
    POD->>POD: dispatch, filter
  end
  alt event matches a notification rule
    POD->>TQ: POST /api/tasks
    alt task created
      TQ-->>POD: task id and number
      POD->>SLACK: chat.postMessage with task link and metadata
    else tq API unavailable or returns an error
      TQ-->>POD: error
      POD->>SLACK: chat.postMessage without task link
    end
    SLACK-->>POD: ok
  end
  TQ->>POD: POST /tq (task.status_changed + signature)
  POD->>POD: verify signature, parse JSON
  POD-->>TQ: 200 { ok: true }
  POD->>POD: find alert notification by task ID
  alt alert notification found
    POD->>SLACK: chat.update status and metadata
  else no matching notification
    POD->>POD: ignore event
  end
  SRC->>POD: POST /mailpit (message summary + Basic auth)
  POD->>POD: verify Basic auth and match Subject
  alt urgent Mastodon update subject
    POD->>GITHUB: dispatch mastodon-urgent-patch-update.yml on master
  else other email
    POD->>POD: ignore message
  end
  alt Sentry or tq
    POD->>POD: log and report dispatch result
  else GitHub, Grafana, Mailpit
    POD-->>SRC: 200 with dispatch outcome
  end
```

## Request flow

Each registered `WebhookSource` (`src/webhook-source.ts`) is mounted at its own path and runs the same pipeline (`src/server.ts`):

1. `extractContext()` pulls source-specific delivery context from the request. Missing required headers return `400`; Grafana, tq, and Mailpit generate random request IDs instead of reading a delivery ID header.
2. `verify()` checks the request's signature or Basic auth credentials. Failure returns `401`.
3. The raw body is parsed as JSON. Parse failure returns `400`.
4. Sentry and tq return `200` with `{ ok: true }` and schedule `dispatch()` to run after the response. Other sources run `dispatch()` before responding.
5. If dispatch returns a notification, the Slack client posts it; otherwise processing is recorded as `filtered` or `ignored`.
6. GitHub, Grafana, and Mailpit return `200` with `{ ok: true, outcome }` on success or `{ ok: false, outcome: "error" }` when dispatch fails. The Sentry and tq dispatch results are logged, and failures are reported to Sentry, after the response. A shutdown waits up to five seconds for scheduled dispatches to finish and reports any remaining deliveries.

### GitHub (`POST /github`)

Headers: `x-github-delivery`, `x-github-event`, `x-hub-signature-256`. `@octokit/webhooks` verifies the HMAC-SHA256 signature against `GITHUB_WEBHOOK_SECRET`.

### Sentry (`POST /sentry`)

Headers: `Request-ID`, `Sentry-Hook-Resource`, `Sentry-Hook-Signature`. The signature is an HMAC-SHA256 of the raw body against `SENTRY_WEBHOOK_SECRET`, compared with `timingSafeEqual` (`src/sources/sentry/verify.ts`).

### Grafana (`POST /grafana`)

Header: `X-Grafana-Alerting-Signature`. The signature is an HMAC-SHA256 of the raw body against `GRAFANA_WEBHOOK_SECRET`, compared with `timingSafeEqual` (`src/sources/grafana/verify.ts`); the optional timestamp header is not configured. Each firing or resolved alert with a non-empty fingerprint and valid `startsAt` is dispatched separately. Slack metadata stores the fingerprint, `startsAt`, and tq task reference. Redeliveries for the same incident (fingerprint and `startsAt`) update its message and reuse its task. The lookup for that message is bounded to five pages within one day of the incident start. A later incident of the same alert posts a new message; see [Alert task reuse](#alert-task-reuse) for its task.

Firing notifications show the alert name, effective summary when available, available Panel link, and any rendered panel image. For `DatasourceError` and `DatasourceNoData` alerts, a non-empty `rulename` label replaces `annotations.summary` with a message that names the affected rule; if `rulename` is missing or empty, no summary is shown and the tq title falls back to `alertname`. Other alert names continue to use `annotations.summary`, including when an `Error` annotation is present. Resolved notifications are folded to a struck-through alert name and the Panel link. tq tasks use the standard three-section description with the effective summary, JST start time, user-defined labels and annotations, a formatted query error when present, and available Panel and Rule URLs; Grafana-managed fields are omitted.

### tq (`POST /tq`)

Header: `X-Tq-Signature-256` in `sha256=<hex>` form. The signature is an HMAC-SHA256 of the raw body against `TQ_WEBHOOK_SECRET`, compared with `timingSafeEqual` (`src/sources/tq-status/verify.ts`). `task.status_changed` updates every matching CI, Sentry, or Grafana notification by its tq task ID. The lookup searches the most recent 1,000 Slack channel messages; events without a matching alert notification in that history are ignored. Updates run after the response and are not ordered, so status changes to the same task in quick succession can leave an older status in Slack until the task's next change.

### Mailpit (`POST /mailpit`)

Mailpit sends the received message's `MessageSummary` as JSON. The request uses HTTP Basic auth configured by `MAILPIT_WEBHOOK_USERNAME` and `MAILPIT_WEBHOOK_PASSWORD`; credentials are compared with `timingSafeEqual` (`src/sources/mailpit/verify.ts`). A top-level `Subject` matching either `緊急のMastodonアップデートがあります［<instance>］` or `Critical Mastodon updates are available for <instance>!` dispatches `mastodon-urgent-patch-update.yml` in `fohte/infra` on `master`; each form requires a non-empty instance name. Other subjects and malformed payloads are ignored. The source is enabled only when its Basic auth credentials and `OCTO_STS_INFRA_IDENTITY` are all configured. Its dedicated Octo STS identity is scoped to `fohte/infra` and needs Actions write permission.

## Notification rules

### `workflow_run`

A new Slack message is posted only when **all** of the following are true:

- `action === "completed"`
- `workflow_run.conclusion === "failure"` or `"cancelled"`
- `workflow_run.head_repository.full_name === repository.full_name` — excludes runs originating from forks, whose `head_branch` can collide with the upstream default branch name.
- Either `workflow_run.head_branch === repository.default_branch` or a `GITHUB_CI_ALERT_RULES` entry matches the run.

Each CI alert rule requires `repo` and `branch` glob strings and may include an `actor` glob string. `repo` matches the full repository name; `actor` matches `workflow_run.actor.login`. `*` matches any string, including `/`. Fields within a rule are combined with AND, and rules are combined with OR. An unset variable or an empty array keeps notifications limited to the default branch. Invalid JSON or rule shapes fail configuration validation at startup.

The message is posted as a Slack attachment with a red border, containing Block Kit blocks:

1. **header** — `🚨 {workflow name} failed` or `cancelled`
2. **section** — four fields:

   | Field      | Content                                                                                                                                                        |
   | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | Repository | `{repo}`                                                                                                                                                       |
   | 起点の PR  | `#{PR number} {PR title}` linked to the merged PR, or the commit message's first line when no PR is found for `push`; `なし` otherwise                         |
   | 失敗箇所   | `` `{job name}` › `{step name}` `` for the first failed or cancelled job/step, or `不明` when unavailable                                                      |
   | トリガー   | `push`, `定期実行` for `schedule`, `` `@{actor}` が手動実行 `` (`手動実行` without a name) for `workflow_dispatch`, or `` `{event}` 起因 `` for other triggers |

3. **context** — `<run url|View run>`

The message is posted with a custom bot identity (username `GitHub CI`, GitHub Actions' avatar), requiring the `chat:write.customize` Slack scope.

The PR and step lookups use the GitHub REST API via octo-sts. A failed PR lookup on `push` falls back to the commit message's first line, and an unavailable failed or cancelled step displays `不明`; the notification still posts in either case. Cancelled runs are excluded when the jobs list is empty or a job annotation starts with `Canceling since a higher priority waiting request`, which identifies runs replaced by a concurrency request.

Failure and cancellation alerts follow [Alert task reuse](#alert-task-reuse).

A successful run on the default branch or a configured branch folds unresolved workflow run alerts for the same repository, workflow, and branch. Configured branch matching ignores `actor`, so a human push can resolve an alert created by a bot push. It only folds alerts from runs whose run ID is less than or equal to the successful run, so a delayed success cannot fold a newer alert. A later eligible failure or cancellation posts a new alert and leaves earlier folded alerts folded. Slack history lookup is limited to the latest 400 channel messages.

### `pull_request`

Handled for `action === "opened"` and `action === "closed"`, when at least one of:

- the PR title ends with `[security]` (matched by `/\[security\]\s*$/`), or
- the head branch matches `/^renovate\/.*-vulnerability$/`.

The message tags the PR as a security PR, includes the title, and links to the PR page. A coloured attachment border encodes the lifecycle state:

| State                    | Border colour | Slack action                                   |
| ------------------------ | ------------- | ---------------------------------------------- |
| opened                   | green         | `chat.postMessage`                             |
| merged (closed + merged) | purple        | `chat.update` on the original `opened` message |
| closed without merging   | red           | `chat.update` on the original `opened` message |

The link back to the original message uses Slack message metadata (`event_type: "security_pr"`, `event_payload: { pr_url }`). On a `closed` event the handler scans recent `conversations.history` of `SLACK_CHANNEL` for a matching metadata payload and edits that message in place. If no matching message is found (e.g. the original is past the history window, or the bot was offline when the PR was opened), the close notification is posted as a new message instead.

For `action === "opened"` PRs that aren't security PRs, a third-party check runs instead (see below). All other events and actions short-circuit to `ignored`.

### Third-party `issues` / `pull_request`

A Slack message is posted to `SLACK_ACTIVITY_CHANNEL` (default `#github_activity`) when `action === "opened"` and the sender is neither a bot nor the repository owner:

- `sender.type !== "Bot"` — excludes GitHub Apps such as Renovate and Dependabot without needing a bot-name allowlist.
- `sender.login !== repository.owner.login` — excludes issues/PRs opened by the repository owner themselves.

The message links to the issue/PR and names its author; it carries no color or metadata, since there's no follow-up state to track. `pull_request` evaluates the security-PR check first — a third-party security PR is reported through that flow, not this one.

```
:speech_balloon: *New pull request opened on `fohte/example` by `octocat`*
*fix: support <T> generics*
<https://github.com/fohte/example/pull/2|View pull request>
```

(`issues` uses the same format with "issue" in place of "pull request".)

All other events and actions short-circuit to `ignored` or `filtered`.

### `star`

Handled for `action === "created"` only; `action === "deleted"` (unstar) short-circuits to `ignored`. GitHub's webhook subscription is per-event rather than per-action, so `deleted` payloads still arrive and must be filtered in the handler.

The message is posted to `SLACK_ACTIVITY_CHANNEL` (default `#github_activity`) rather than `SLACK_CHANNEL`, since a star is not an alert.

### Sentry issue alerts

A Slack message is posted only when **both** of the following are true:

- `Sentry-Hook-Resource === "event_alert"`
- `payload.action === "triggered"`

The red attachment uses the issue title in a header. When available, a section shows the project slug, environment, handled status, and request method and path. Further sections show the exception causes and up to three recent in-app stack frames when present. A context block links to the issue when its URL is available. The sender uses Sentry's name and icon.

The alert's Sentry issue ID is stored in Slack message metadata. For `Sentry-Hook-Resource === "issue"`, `action === "resolved"` folds every matching source attachment among up to the 1,000 most recent channel messages, while `action === "unresolved"` restores it. Messages without readable content are skipped.

Every matching CI, Sentry, or Grafana alert without a [reusable task](#alert-task-reuse) attempts to create a personal-context tq task with the alert details and source URL in its description. The Slack notification keeps the source alert in one attachment and, on successful task creation, adds a separate attachment with the `todo` status and a link to the task. Slack message metadata contains the task ID. Task creation failures are logged and captured, while the source alert still posts without a tq attachment. Grafana processes every alert in a grouped payload even if one alert's Slack delivery fails.

Other Sentry resources and unsupported actions short-circuit to `ignored`. Triggered issue alerts are forwarded without additional filtering.

### Closing recovered alert tasks

When a notification is folded as resolved, its Slack metadata records the recovery time: the alert's `endsAt` for Grafana (the delivery time when it is not a valid time), and the delivery time for Sentry and CI. A repeated resolution keeps the first time, firing again removes it, and a notification too large to fold records it too.

Every hour, the process groups the most recent 1,000 Slack channel messages by tq task and completes a task with `statusReason: completed` when all of the following are true:

- The notification the task was created for is among the searched messages. Its metadata is marked, unlike that of notifications reusing the task. It is the oldest one, so no notification of the task is out of the search range.
- Every notification of the task is resolved, and the latest recorded recovery time is at least seven days old. A task without a recorded recovery time stays open.
- The task is not already marked complete.
- If the task was reopened, its alert has fired again since.

The check is repeated while holding the [per-alert locks](#alert-task-reuse) of the task's notifications, so an alert firing at that moment keeps the task open, and an alert firing after the completion gets a new task. After completing the task, webhook-hub comments on it in Japanese with the last firing time (`startsAt` for Grafana, the Slack post time otherwise) and the recovery time in JST. A `409` from tq (already completed or blocked) is ignored. Other completion and comment failures are reported to Sentry; a failed comment leaves the task completed. A shutdown stops the timer and waits for a running check.

### Alert task reuse

A repeated alert posts a new Slack message linked to the task of an earlier message for the same alert, unless that message's metadata says the task is complete. For Grafana and Sentry, a task that any searched message of the same alert marks complete is not reused.

| Source  | Same alert                                                                                                                                                                                              | Slack channel messages searched |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| CI      | Repository, workflow, and branch                                                                                                                                                                        | Latest 400                      |
| Grafana | All labels, ignoring the generated ending of a Kubernetes pod name in `pod` (ReplicaSet hash, CronJob timestamp, and random suffix). StatefulSet ordinals are kept. A matching fingerprint also counts. | Latest 1,000                    |
| Sentry  | Issue ID. An alert without a readable issue ID always creates a task.                                                                                                                                   | Latest 1,000                    |

The lookup, optional task creation, and Slack post are serialized per alert within one process. A Slack error while looking for a reusable task falls back to creating one so the alert still posts.
