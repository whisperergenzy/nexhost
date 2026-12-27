# Git Deployments

Per-server GitHub deployments: exact-commit deploys, history, rollback, deploy-on-push webhook.

- API: `GET /api/bots/:id/git`, `PUT .../git/settings`, `POST .../git/webhook-secret`, `GET .../git/commits`,
  `GET .../git/deployments[/:deploymentId]`, `POST .../git/deploy` (`{commitSha?}`), `POST .../git/rollback`.
- Webhook: `POST /api/webhooks/git/:botId` (GitHub `push`, content type `application/json`, secret = per-server
  secret shown once when deploy-on-push is enabled). Requests are verified with HMAC-SHA256 (`X-Hub-Signature-256`)
  before anything else is read; deliveries are de-duplicated by `X-GitHub-Delivery`.
- Deploys apply files in place: files owned by the previous Git deployment are replaced or removed, everything else
  (data, `.env`, `node_modules`) is preserved, and a failure part-way through is undone.
- The saved Startup file is only checked, never changed. A missing file is reported as
  `Cannot find <file> as the selected startup file. Upload it or choose an existing file.`
- Set `NEXHOST_PUBLIC_URL` so the webhook URL shown in Settings uses your public address.
- GitHub only. GitLab is not implemented.
