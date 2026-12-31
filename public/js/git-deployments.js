/* NEXHOST Git Deployments workspace.
 * Loaded after app.js and relies on its globals: api, escapeHTML, notify,
 * activeBotId, detailMode, bots, $. */
(function () {
    "use strict";

    const ACTIVE = ["queued", "installing", "starting"];
    const STATUS_LABEL = {
        queued: "Queued", installing: "Deploying", starting: "Restarting",
        succeeded: "Succeeded", failed: "Failed"
    };
    const state = {
        botId: null, overview: null, commits: [], commitsPage: 1, commitsMore: false,
        commitsError: "", history: [], settingsOpen: false, secret: null,
        busyAction: "", pollTimer: null
    };

    const GITHUB_ICON = '<svg class="git-provider-icon" viewBox="0 0 16 16" width="26" height="26" aria-label="GitHub" role="img"><path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8a8 8 0 0 0 5.47 7.59c.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.6 7.6 0 0 1 4 0c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8 8 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg>';

    function esc(value) { return escapeHTML(value); }

    function when(value) {
        if (!value) return "—";
        const date = new Date(value);
        return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
    }

    function duration(ms) {
        if (typeof ms !== "number") return "—";
        if (ms < 1000) return "<1s";
        const seconds = Math.round(ms / 1000);
        return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    }

    function badge(status) {
        const label = STATUS_LABEL[status] || status || "Unknown";
        return `<span class="status git-status git-status-${esc(status)}">${esc(label)}</span>`;
    }

    function stillHere(botId) {
        return activeBotId === botId && detailMode === "deployments" && state.botId === botId;
    }

    function isBusy() {
        return Boolean(state.overview?.busy) || state.history.some(item => ACTIVE.includes(item.status));
    }

    function render(target) {
        const box = target || $("#details-content");
        if (!box || !state.overview) return;
        const o = state.overview;

        if (!o.connected) {
            box.innerHTML = `
              <div class="git-workspace">
                <header class="git-heading"><div><span class="eyebrow">CONTINUOUS DEPLOYMENT</span><h3>Git Deployments</h3></div></header>
                <section class="git-card git-empty">
                  <h4>No repository connected</h4>
                  <p class="muted">Connect a GitHub repository to deploy branches and individual commits, enable deploy-on-push and roll back.</p>
                  <button class="primary-btn" type="button" data-server-connect-github="${esc(state.botId)}">Connect GitHub repository</button>
                </section>
              </div>`;
            return;
        }

        const s = o.settings;
        const last = o.last;
        const busy = isBusy();
        const current = o.current;
        const warning = current?.warning || null;
        const lastLine = last
            ? `${badge(last.status)} <code>${esc(last.shortSha)}</code> <span class="git-ellipsis">${esc(last.commitMessage || "")}</span> <span class="muted">${esc(when(last.createdAt))}</span>`
            : '<span class="muted">No deployments yet.</span>';

        box.innerHTML = `
          <div class="git-workspace">
            <header class="git-heading">
              <div><span class="eyebrow">CONTINUOUS DEPLOYMENT</span><h3>Git Deployments</h3></div>
            </header>

            <section class="git-card git-repo-card" aria-label="Connected repository">
              <div class="git-repo-top">
                ${GITHUB_ICON}
                <div class="git-repo-name">
                  <a href="${esc(o.repository.url)}" target="_blank" rel="noopener noreferrer"><strong>${esc(o.repository.owner)}/${esc(o.repository.name)}</strong></a>
                  <span class="muted">GitHub</span>
                </div>
                <span class="git-mode ${s.autoDeploy ? "is-auto" : ""}">${s.autoDeploy ? "Automatic" : "Manual"}</span>
              </div>
              <dl class="git-facts">
                <div><dt>Branch</dt><dd><code>${esc(s.branch)}</code></dd></div>
                <div><dt>Folder</dt><dd><code>${esc(s.folder)}</code></dd></div>
                <div><dt>Deployed commit</dt><dd>${current ? `<code>${esc(current.shortSha)}</code>` : '<span class="muted">None yet</span>'}</dd></div>
              </dl>
              <div class="git-last"><span class="muted">Last deployment</span><div>${lastLine}</div></div>
              ${busy ? '<div class="git-banner git-banner-info" role="status"><span class="git-spinner" aria-hidden="true"></span> A deployment is in progress…</div>' : ""}
              ${warning ? `<div class="git-banner git-banner-warn" role="alert"><strong>Needs attention:</strong> ${esc(warning)}</div>` : ""}
              ${last?.status === "failed" && last.error ? `<div class="git-banner git-banner-error" role="alert"><strong>Last deployment failed:</strong> ${esc(last.error)}</div>` : ""}
              <div class="git-actions">
                <button class="secondary-btn" type="button" data-git-action="toggle-settings" aria-expanded="${state.settingsOpen}">⚙ Settings</button>
                <button class="secondary-btn" type="button" data-git-action="rollback" ${busy || state.busyAction ? "disabled" : ""}>↶ Rollback</button>
                <button class="secondary-btn" type="button" data-server-change-github="${esc(state.botId)}" data-repo-url="${esc(o.repository.url)}" ${busy || state.busyAction ? "disabled" : ""}>Change repository</button>
                <button class="primary-btn" type="button" data-git-action="deploy-latest" ${busy || state.busyAction ? "disabled" : ""}>${state.busyAction === "deploy" ? "Starting…" : "▶ Deploy latest"}</button>
              </div>
            </section>

            ${state.settingsOpen ? settingsPanel(o) : ""}

            <section class="git-card">
              <div class="git-section-heading"><h4>Commits on <code>${esc(s.branch)}</code></h4>
                <button class="text-btn" type="button" data-git-action="refresh-commits">Refresh</button></div>
              ${commitList(busy)}
            </section>

            <section class="git-card">
              <div class="git-section-heading"><h4>Deployment history</h4></div>
              ${historyList(busy)}
            </section>
          </div>`;
    }

    function toggle(name, label, hint, checked, disabled = false) {
        return `<label class="git-toggle${disabled ? " is-disabled" : ""}"><input type="checkbox" name="${name}" ${checked && !disabled ? "checked" : ""} ${disabled ? "disabled" : ""}>
          <span class="git-switch" aria-hidden="true"></span>
          <span class="git-toggle-text"><strong>${label}</strong><small>${hint}</small></span></label>`;
    }

    function settingsPanel(o) {
        const s = o.settings;
        const hookUrl = o.webhook.publicUrl || `${location.origin}${o.webhook.path}`;
        return `
          <section class="git-card git-settings" aria-label="Deployment settings">
            <div class="git-section-heading"><h4>Deployment settings</h4><span class="muted">Saved for this server only</span></div>
            <form id="git-settings-form" class="git-settings-form" novalidate>
              <div class="git-field"><label for="git-branch">Branch</label>
                <input id="git-branch" name="branch" value="${esc(s.branch)}" maxlength="120" autocomplete="off" spellcheck="false" required>
                <small class="muted">NEXHOST checks that this branch exists on GitHub.</small></div>
              <div class="git-field"><label for="git-folder">Folder</label>
                <input id="git-folder" name="folder" value="${esc(s.folder)}" maxlength="200" autocomplete="off" spellcheck="false" placeholder="/">
                <small class="muted"><code>/</code> deploys the whole repository. A subfolder deploys only its files, placed at the server root.</small></div>
              ${toggle("autoDeploy", "Deploy on every push", "Automatically deploy verified pushes to the branch above.", s.autoDeploy)}
              ${o.tokenConfigured
                ? toggle("showOnGitHub", "Show deployments on GitHub", "Publish deployment status and a <code>nexhost/deploy</code> commit status. Uses the token saved when the repository was connected; it needs deployment write access.", s.showOnGitHub)
                : toggle("showOnGitHub", "Show deployments on GitHub", "Not available: this repository was connected without an access token. Publishing deployment status needs a token with deployment write access, so connect the repository with one to use this.", false, true)}
              ${toggle("restartAfterDeploy", "Restart after deploying", "Restart a running server after a successful deployment. When off, a running server is left alone.", s.restartAfterDeploy)}
              ${toggle("startIfOffline", "Start if offline", "Start the server after a successful deployment if it was offline.", s.startIfOffline)}
              <div class="git-settings-actions">
                <button class="primary-btn" type="submit" ${state.busyAction === "settings" ? "disabled" : ""}>${state.busyAction === "settings" ? "Saving…" : "Save settings"}</button>
                <button class="secondary-btn" type="button" data-git-action="toggle-settings">Close</button>
              </div>
            </form>
            ${s.autoDeploy || o.webhook.secretConfigured ? webhookBox(o, hookUrl) : ""}
            <p class="muted git-provider-note">GitHub repositories are supported. GitLab is not available yet.</p>
          </section>`;
    }

    function webhookBox(o, hookUrl) {
        return `
          <div class="git-webhook">
            <h4>GitHub webhook</h4>
            <p class="muted">In your repository open <em>Settings → Webhooks → Add webhook</em>, choose content type <code>application/json</code>, select <em>Just the push event</em> and use these values.</p>
            <label>Payload URL</label>
            <div class="git-copy"><code>${esc(hookUrl)}</code><button class="small-btn" type="button" data-git-copy="${esc(hookUrl)}">Copy</button></div>
            <label>Secret</label>
            ${state.secret
                ? `<div class="git-copy"><code>${esc(state.secret)}</code><button class="small-btn" type="button" data-git-copy="${esc(state.secret)}">Copy</button></div>
                   <p class="git-banner git-banner-warn">Copy this secret now. It cannot be shown again.</p>`
                : '<p class="muted">A secret is configured and stored encrypted.</p>'}
            <button class="small-btn" type="button" data-git-action="regenerate-secret">Generate new secret</button>
            ${o.webhook.publicUrl ? "" : '<p class="muted">Tip: set <code>NEXHOST_PUBLIC_URL</code> on the server so this URL always uses your public address.</p>'}
          </div>`;
    }

    function commitList(busy) {
        if (state.commitsError) {
            return `<p class="git-banner git-banner-error" role="alert">${esc(state.commitsError)}</p>`;
        }
        if (!state.commits.length) return '<p class="muted">No commits to show.</p>';
        const rows = state.commits.map(commit => `
          <li class="git-commit ${commit.isDeployed ? "is-current" : ""}">
            <div class="git-commit-main">
              <div class="git-commit-title"><code>${esc(commit.shortSha)}</code>
                <span class="git-ellipsis" title="${esc(commit.message)}">${esc(commit.message || "(no message)")}</span>
                ${commit.isDeployed ? '<span class="git-current-pill">Deployed</span>' : ""}</div>
              <div class="muted git-commit-meta">${esc(commit.author)} · ${esc(when(commit.date))}</div>
            </div>
            <button class="small-btn" type="button" data-git-action="deploy-commit" data-sha="${esc(commit.sha)}" ${busy || state.busyAction ? "disabled" : ""}>${commit.isDeployed ? "Redeploy" : "Deploy this commit"}</button>
          </li>`).join("");
        return `<ul class="git-list">${rows}</ul>${state.commitsMore
            ? '<button class="secondary-btn git-more" type="button" data-git-action="more-commits">Load more commits</button>' : ""}`;
    }

    function historyList(busy) {
        if (!state.history.length) return '<p class="muted">No Git deployments yet. Deploy the latest commit or pick one above.</p>';
        return `<ul class="git-list">${state.history.map(item => `
          <li class="git-history-item ${item.isCurrent ? "is-current" : ""}">
            <div class="git-history-top">${badge(item.status)}
              <code>${esc(item.shortSha)}</code>
              <span class="git-ellipsis" title="${esc(item.commitMessage || "")}">${esc(item.commitMessage || "")}</span>
              ${item.isCurrent ? '<span class="git-current-pill">Current</span>' : ""}
              ${item.trigger === "rollback" ? '<span class="git-tag">Rollback</span>' : ""}
              ${item.trigger === "webhook" ? '<span class="git-tag">Push</span>' : ""}</div>
            <div class="muted git-history-meta">
              <span>Branch <code>${esc(item.branch || "—")}</code></span>
              <span>${esc(item.author || "—")}</span>
              <span>${esc(when(item.createdAt))}</span>
              <span>By ${esc(item.initiatedBy || "Unknown")}</span>
              <span>Took ${esc(duration(item.durationMs))}</span>
            </div>
            ${item.error ? `<div class="git-banner git-banner-error">${esc(item.error)}</div>` : ""}
            ${item.warning ? `<div class="git-banner git-banner-warn">${esc(item.warning)}</div>` : ""}
            ${item.githubStatusError ? `<div class="muted git-small">GitHub status not published: ${esc(item.githubStatusError)}</div>` : ""}
            ${item.commitSha && item.status !== "queued" && !ACTIVE.includes(item.status)
                ? `<button class="small-btn" type="button" data-git-action="deploy-commit" data-sha="${esc(item.commitSha)}" ${busy || state.busyAction ? "disabled" : ""}>Redeploy this commit</button>` : ""}
          </li>`).join("")}</ul>`;
    }

    async function load(target, { keepSettings = true } = {}) {
        const botId = activeBotId;
        if (state.botId !== botId) {
            Object.assign(state, {
                botId, overview: null, commits: [], commitsPage: 1, commitsMore: false,
                commitsError: "", history: [], settingsOpen: false, secret: null, busyAction: ""
            });
        } else if (!keepSettings) {
            state.settingsOpen = false;
        }
        const base = `/bots/${encodeURIComponent(botId)}/git`;
        const overview = await api(base);
        if (!stillHere(botId)) return;
        state.overview = overview.git;

        if (overview.git.connected) {
            const [history, commits] = await Promise.allSettled([
                api(`${base}/deployments`),
                api(`${base}/commits?page=1&perPage=20`)
            ]);
            if (!stillHere(botId)) return;
            state.history = history.status === "fulfilled" ? history.value.deployments : [];
            if (commits.status === "fulfilled") {
                state.commits = commits.value.commits;
                state.commitsPage = 1;
                state.commitsMore = commits.value.commits.length >= 20;
                state.commitsError = "";
            } else {
                state.commitsError = commits.reason?.message || "Unable to load commits.";
            }
        }
        render(target);
        schedulePoll();
    }

    function schedulePoll() {
        clearTimeout(state.pollTimer);
        if (!state.overview?.connected || !isBusy()) return;
        const botId = state.botId;
        state.pollTimer = setTimeout(async () => {
            if (!stillHere(botId)) return;
            try {
                const base = `/bots/${encodeURIComponent(botId)}/git`;
                const [overview, history] = await Promise.all([api(base), api(`${base}/deployments`)]);
                if (!stillHere(botId)) return;
                const wasBusy = isBusy();
                state.overview = overview.git;
                state.history = history.deployments;
                const finished = state.history[0];
                render();
                if (wasBusy && !isBusy()) {
                    if (finished?.status === "succeeded") {
                        notify(finished.warning ? `Deployment succeeded with a warning: ${finished.warning}` : `Deployed ${finished.shortSha} successfully.`,
                            finished.warning ? "warning" : "success");
                    } else if (finished?.status === "failed") {
                        notify(`Deployment failed: ${finished.error || "Unknown error"}`, "error");
                    }
                    refreshCommits();
                }
            } catch { /* transient; retried below */ }
            schedulePoll();
        }, 2500);
    }

    async function refreshCommits() {
        const botId = state.botId;
        try {
            const result = await api(`/bots/${encodeURIComponent(botId)}/git/commits?page=1&perPage=20`);
            if (!stillHere(botId)) return;
            Object.assign(state, { commits: result.commits, commitsPage: 1, commitsMore: result.commits.length >= 20, commitsError: "" });
        } catch (error) {
            state.commitsError = error.message;
        }
        render();
    }

    async function startDeployment(label, request, confirmText) {
        if (confirmText && !window.confirm(confirmText)) return;
        const botId = state.botId;
        state.busyAction = label;
        render();
        try {
            const result = await request();
            notify(result.message || "Deployment started.", "success");
            const base = `/bots/${encodeURIComponent(botId)}/git`;
            const [overview, history] = await Promise.all([api(base), api(`${base}/deployments`)]);
            if (stillHere(botId)) { state.overview = overview.git; state.history = history.deployments; }
        } catch (error) {
            notify(error.message, "error");
        } finally {
            state.busyAction = "";
            if (stillHere(botId)) { render(); schedulePoll(); }
        }
    }

    async function saveSettings(form) {
        const botId = state.botId;
        const data = new FormData(form);
        const body = {
            branch: String(data.get("branch") || "").trim(),
            folder: String(data.get("folder") || "").trim() || "/",
            autoDeploy: form.elements.autoDeploy.checked,
            showOnGitHub: form.elements.showOnGitHub.checked,
            restartAfterDeploy: form.elements.restartAfterDeploy.checked,
            startIfOffline: form.elements.startIfOffline.checked
        };

        state.busyAction = "settings";
        render();
        try {
            const result = await api(`/bots/${encodeURIComponent(botId)}/git/settings`, { method: "PUT", body });
            if (result.webhookSecret) state.secret = result.webhookSecret;
            notify("Git deployment settings saved.", "success");
            state.busyAction = "";
            await load(undefined, { keepSettings: true });
        } catch (error) {
            state.busyAction = "";
            render();
            notify(error.message, "error");
        }
    }

    async function onClick(event) {
        const copy = event.target.closest("[data-git-copy]");
        if (copy && $("#details-content")?.contains(copy)) {
            try {
                await navigator.clipboard.writeText(copy.dataset.gitCopy);
                copy.textContent = "Copied";
                setTimeout(() => { copy.textContent = "Copy"; }, 1500);
            } catch { notify("Copy failed. Select the text and copy it manually.", "error"); }
            return;
        }

        const button = event.target.closest("[data-git-action]");
        if (!button || !$("#details-content")?.contains(button) || detailMode !== "deployments" || !state.overview) return;
        const base = `/bots/${encodeURIComponent(state.botId)}/git`;
        const action = button.dataset.gitAction;

        if (action === "toggle-settings") { state.settingsOpen = !state.settingsOpen; render(); return; }
        if (action === "refresh-commits") { refreshCommits(); return; }
        if (action === "more-commits") {
            const next = state.commitsPage + 1;
            try {
                const result = await api(`${base}/commits?page=${next}&perPage=20`);
                state.commits = state.commits.concat(result.commits);
                state.commitsPage = next;
                state.commitsMore = result.commits.length >= 20;
                render();
            } catch (error) { notify(error.message, "error"); }
            return;
        }
        if (action === "regenerate-secret") {
            if (!window.confirm("Generate a new webhook secret? The old one stops working immediately.")) return;
            try {
                const result = await api(`${base}/webhook-secret`, { method: "POST", body: {} });
                state.secret = result.webhookSecret;
                await load(undefined);
                notify(result.message, "success");
            } catch (error) { notify(error.message, "error"); }
            return;
        }
        if (action === "deploy-latest") {
            const branch = state.overview.settings.branch;
            startDeployment("deploy", () => api(`${base}/deploy`, { method: "POST", body: {} }),
                `Deploy the latest commit of "${branch}"?`);
            return;
        }
        if (action === "deploy-commit") {
            const sha = button.dataset.sha;
            const current = state.overview.current?.commitSha;
            const text = sha === current
                ? `Redeploy commit ${sha.slice(0, 7)}?`
                : `Deploy exactly commit ${sha.slice(0, 7)}? Files owned by the previous deployment will be replaced.`;
            startDeployment("deploy", () => api(`${base}/deploy`, { method: "POST", body: { commitSha: sha } }), text);
            return;
        }
        if (action === "rollback") {
            startDeployment("rollback", () => api(`${base}/rollback`, { method: "POST", body: {} }),
                "Roll back to the previous successful deployment?");
        }
    }

    function onSubmit(event) {
        if (event.target?.id !== "git-settings-form" || detailMode !== "deployments") return;
        event.preventDefault();
        saveSettings(event.target);
    }

    document.addEventListener("click", onClick);
    document.addEventListener("submit", onSubmit);

    window.loadGitWorkspace = async function loadGitWorkspace(target) {
        clearTimeout(state.pollTimer);
        await load(target);
    };
})();
