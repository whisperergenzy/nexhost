const API = "/api";
const TOKEN_KEY = "nexhost_token";

let token = localStorage.getItem(TOKEN_KEY);
let currentUser = null;
let bots = [];
let dashboardUsage = null;
let dashboardNotifications = [];
let dashboardUnreadCount = 0;
let servers = [];
let authMode = "login";
let pendingVerificationEmail = "";
let activeBotId = null;
let detailMode = "logs";
let detailModeHistory = [];
let logAutoRefresh = true;
let logRequestRunning = false;
let consoleAutoFollow = true;
let consoleLogQuery = "";
let consoleLogLevel = "all";
let consoleRawLogText = "";
let toastTimer;

const $ = selector => document.querySelector(selector);

function escapeHTML(value) {
    return String(value ?? "").replace(/[&<>"']/g, char => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#039;"
    })[char]);
}

function notify(message, type = "success", category = "general") {
    const notificationPreference = {
        server: "notifyServer",
        deployment: "notifyDeployment",
        resource: "notifyResource"
    }[category];
    if (notificationPreference && currentSettings[notificationPreference] === false) return;
    const toast = $("#toast");
    if (!toast) {
        console.error("[NEXHOST NOTIFICATION]", message);
        return;
    }
    const isSuccess = type === "success";
    const isInfo = type === "info";
    const toastType = isSuccess ? "toast-success" : isInfo ? "toast-info" : "toast-error";
    toast.className = `toast ${toastType}`;
    const icon = isSuccess
        ? '<svg viewBox="0 0 24 24" focusable="false"><path d="m6 12.5 4 4L18.5 8"/></svg>'
        : isInfo
            ? '<svg viewBox="0 0 24 24" focusable="false"><circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8h.01"/></svg>'
            : '<svg viewBox="0 0 24 24" focusable="false"><path d="M12 7v6m0 4h.01"/><circle cx="12" cy="12" r="9"/></svg>';
    toast.innerHTML = `<span class="toast-icon" aria-hidden="true">${icon}</span><span class="toast-message"></span>`;
    toast.querySelector(".toast-message").textContent = message;
    toast.setAttribute("role", "status");
    toast.setAttribute("aria-live", "polite");
    toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove("show"), 3200);
}

function notifyPersistent(message) {
    const toast = $("#toast");
    if (!toast) {
        console.error("[NEXHOST NOTIFICATION]", message);
        return;
    }
    toast.className = "toast toast-error toast-persistent";
    toast.innerHTML = '<span class="toast-icon" aria-hidden="true"><svg viewBox="0 0 24 24" focusable="false"><path d="M12 7v6m0 4h.01"/><circle cx="12" cy="12" r="9"/></svg></span><span class="toast-message"></span><button class="toast-dismiss" id="toast-dismiss" type="button" aria-label="Dismiss notification" title="Dismiss">×</button>';
    toast.querySelector(".toast-message").textContent = message;
    toast.setAttribute("role", "alert");
    toast.setAttribute("aria-live", "assertive");
    toast.classList.add("show");
    clearTimeout(toastTimer);
}

async function api(path, options = {}) {
    const headers = new Headers(options.headers || {});

    if (token) {
        headers.set("Authorization", `Bearer ${token}`);
    }

    const requestOptions = { ...options, headers };

    if (options.body && !(options.body instanceof FormData)) {
        headers.set("Content-Type", "application/json");
        if (typeof options.body !== "string") {
            requestOptions.body = JSON.stringify(options.body);
        }
    }

    const response = await fetch(`${API}${path}`, requestOptions);

    const data = await response.json().catch(() => ({}));

    if (!response.ok || data.success === false) {
        if (response.status === 401) {
            logout(false);
        }

        const error = new Error(data.message || `Request failed (${response.status})`);
        error.data = data;
        error.status = response.status;
        throw error;
    }

    return data;
}

async function openSupportContact() {
    try {
        const response = await fetch("/api/support/contact", {
            headers: { Accept: "application/json" }
        });
        const result = await response.json();
        if (!response.ok || !result.email) {
            throw new Error(result.message || "Support contact is currently unavailable.");
        }
        const subject = encodeURIComponent("NEXHOST support request");
        window.location.href = `mailto:${result.email}?subject=${subject}`;
    } catch (error) {
        notify(error.message || "Unable to open support contact.");
    }
}

function updateAuthSupportButton(error) {
    const button = $("#auth-form [data-contact-support]");
    if (!button) return;
    const relevant = error?.status === 403 ||
        error?.data?.code === "EMAIL_ACCESS_RESTRICTED" ||
        /not eligible|restricted|banned|suspended|contact.*support/i.test(error?.message || "");
    button.classList.toggle("hidden", !relevant);
}

function showAuth() {
    $("#session-loading")?.classList.add("hidden");
    $("#auth-screen").classList.remove("hidden");
    $("#dashboard").classList.add("hidden");
}

async function showDashboard() {
    $("#auth-screen").classList.add("hidden");
    $("#dashboard").classList.add("hidden");
    $("#session-loading")?.classList.remove("hidden");

    try {
        if (!currentUser || !currentUser.created_at) {
            const result = await api("/auth/me");
            currentUser = result.user;
        }

        if (!currentUser?.email) {
            throw new Error("The session response did not include an account.");
        }

        $("#user-email").textContent = currentUser.email;
        const isAdmin = currentUser.role === "admin";
        const ownerNav = $("#owner-dashboard-nav");
        const ownerView = $("#view-owner");
        const adminDeleteNote = $("#admin-delete-account-note");
        if (ownerNav) ownerNav.classList.toggle("hidden", !isAdmin);
        if (ownerView) ownerView.classList.toggle("hidden", !isAdmin);
        if (adminDeleteNote) adminDeleteNote.classList.toggle("hidden", !isAdmin);

        renderAccount();

        const savedView = localStorage.getItem("nexhost_current_view");
        const allowedViews = ["overview", "notifications", "bots", "deployments", "server-hosting", "vps", "databases", "storage", "domains", "billing", "account", "settings", "help", "owner"];
        const initialView =
            allowedViews.includes(savedView) &&
            (savedView !== "owner" || currentUser.role === "admin")
                ? savedView
                : "overview";

        // Restore the last screen while the loading cover is still visible.
        // Load server records first so a restored workspace has its real title
        // and cannot reopen a server that has since been deleted.
        const savedWorkspace = pendingRefreshWorkspace;
        pendingRefreshWorkspace = null;
        const refreshRestoreStartedAt = savedWorkspace ? Date.now() : 0;

        switchView(savedWorkspace?.view || initialView);

        if (savedWorkspace) {
            fileManagerPath = typeof savedWorkspace.fileManagerPath === "string" ? savedWorkspace.fileManagerPath : "";
            editingFilePath = typeof savedWorkspace.editingFilePath === "string" ? savedWorkspace.editingFilePath : "";
            if (["overview", "logs", "terminal", "files", "startup", "deployments"].includes(savedWorkspace.detailMode)) {
                detailMode = savedWorkspace.detailMode;
            }
        }

        await Promise.all([loadBots(), loadServers()]);
        loadDashboardExtras();

        const restoreBotId = savedWorkspace?.detailsOpen !== false &&
            typeof savedWorkspace?.botId === "string" &&
            bots.some(bot => bot.id === savedWorkspace.botId)
                ? savedWorkspace.botId
                : null;

        if (restoreBotId) {
            try {
                await openDetails(restoreBotId, detailMode);
                detailModeHistory = Array.isArray(savedWorkspace.detailModeHistory)
                    ? savedWorkspace.detailModeHistory.filter(mode => ["overview", "logs", "terminal", "files", "startup", "deployments"].includes(mode)).slice(-20)
                    : [];
                if (detailMode === "files" && editingFilePath) {
                    await openFileEditor(editingFilePath);
                }
                const detailsContent = $("#details-content");
                if (detailsContent && Number.isFinite(savedWorkspace.detailsScrollTop)) {
                    detailsContent.scrollTop = Math.max(0, savedWorkspace.detailsScrollTop);
                }
            } catch (error) {
                console.error("[WORKSPACE] Restore failed:", error);
                $("#details-modal")?.classList.add("hidden");
                activeBotId = null;
                editingFilePath = "";
            }
        } else {
            activeBotId = null;
            editingFilePath = "";
        }

        $("#dashboard").classList.remove("hidden");

        // Keep the dark refresh cover visible briefly so mobile browsers do not
        // flash the default screen while the restored workspace settles.
        if (refreshRestoreStartedAt) {
            const remaining = 650 - (Date.now() - refreshRestoreStartedAt);
            if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
        }
        $("#session-loading")?.classList.add("hidden");

        if (Number.isFinite(savedWorkspace?.pageScrollY)) {
            requestAnimationFrame(() => window.scrollTo(0, Math.max(0, savedWorkspace.pageScrollY)));
        }
    } catch (error) {
        console.error("[ACCOUNT]", error);
        $("#session-loading")?.classList.add("hidden");
        logout(false);
    }
}

function renderAccount() {
    if (!currentUser) return;

    const formatDate = value => {
        if (!value) return "Not available";

        const date = new Date(
            value.includes("Z") || value.includes("+")
                ? value
                : value.replace(" ", "T") + "Z"
        );

        return Number.isNaN(date.getTime())
            ? value
            : date.toLocaleString();
    };

    $("#account-avatar").textContent =
        currentUser.email.charAt(0).toUpperCase();

    $("#account-email").textContent = currentUser.email;
    $("#account-email-detail").textContent = currentUser.email;
    $("#account-username").textContent = currentUser.username || "Not available";
    $("#account-id").textContent = currentUser.id;
    $("#account-role").textContent = currentUser.role;
    $("#account-created").textContent =
        formatDate(currentUser.created_at);
    $("#account-updated").textContent =
        formatDate(currentUser.updated_at);
}

function showAuthPanel(panel) {
    const login = panel === "login";
    const forgot = panel === "forgot";
    const reset = panel === "reset";
    const verify = panel === "verify";

    document.querySelector(".auth-tabs").classList.toggle("hidden", !login);
    $("#auth-form").classList.toggle("hidden", !login);
    $("#forgot-password-link").classList.toggle("hidden", !login || authMode !== "login");
    $("#forgot-password-form").classList.toggle("hidden", !forgot);
    $("#reset-password-form").classList.toggle("hidden", !reset);
    $("#verify-email-form").classList.toggle("hidden", !verify);
    $("#oauth-options").classList.toggle("hidden", !login || authMode !== "login");
}

function setAuthMode(mode) {
    authMode = mode;
    const registering = mode === "register";
    document.querySelectorAll(".auth-tab").forEach(button => {
        const active = button.dataset.auth === mode;
        button.classList.toggle("active", active);
        button.setAttribute("aria-selected", String(active));
    });
    $("#auth-title").textContent = registering ? "Create your account" : "Welcome back";
    $("#auth-subtitle").textContent = registering ? "Set up your NEXHOST workspace in a few steps." : "Sign in to continue to your workspace.";
    $("#auth-username-field").classList.toggle("hidden", !registering);
    $("#auth-password-confirm-field").classList.toggle("hidden", !registering);
    $("#auth-email-label").textContent = registering ? "Email address" : "Email or username";
    $("#auth-email").placeholder = registering ? "you@example.com" : "you@example.com or username";
    $("#auth-email").type = registering ? "email" : "text";
    $("#auth-email").autocomplete = registering ? "email" : "username";
    $("#auth-username").required = registering;
    $("#auth-password-confirm").required = registering;
    $("#auth-password").autocomplete = registering ? "new-password" : "current-password";
    $("#forgot-password-link").classList.toggle("hidden", registering);
    $("#auth-submit").innerHTML = registering ? 'Create account <span>→</span>' : 'Sign in <span>→</span>';
    $("#auth-error").textContent = "";
    updateAuthSupportButton(null);
    showAuthPanel("login");
}

async function submitAuth(event) {
    event.preventDefault();

    const identifier = $("#auth-email").value.trim();
    const username = $("#auth-username").value.trim();
    const password = $("#auth-password").value;
    const confirmation = $("#auth-password-confirm").value;
    if (authMode === "register" && password !== confirmation) {
        $("#auth-error").textContent = "The passwords do not match.";
        return;
    }

    $("#auth-submit").disabled = true;
    $("#auth-error").textContent = "";

    try {
        const payload = authMode === "register"
            ? { username, email: identifier, password }
            : { identifier, password };
        const result = await api(`/auth/${authMode}`, {
            method: "POST",
            body: JSON.stringify(payload)
        });

        if (authMode === "register") {
            pendingVerificationEmail = result.email || identifier;

            $("#verify-email-description").textContent =
                "A confirmation code has been sent to " +
                pendingVerificationEmail + ". Enter it below.";

            $("#verification-code").value = "";
            $("#verify-email-error").textContent = "";
            $("#resend-verification-feedback").textContent = "";

            $("#auth-form").reset();
            showAuthPanel("verify");
            notify("Confirmation code sent to your email.");
            return;
        }

        token = result.token;
        currentUser = result.user;
        localStorage.setItem(TOKEN_KEY, token);

        $("#auth-form").reset();
        showDashboard();
        notify("Welcome back!");
    } catch (error) {
        $("#auth-error").textContent = error.message;
        updateAuthSupportButton(error);

        if (error.message.includes("verify your email address")) {
            pendingVerificationEmail = error.data?.email || identifier;

            $("#verify-email-description").textContent =
                "Verify " + pendingVerificationEmail + " using the confirmation code sent to your email. You can request another code below.";

            $("#verification-code").value = "";
            $("#verify-email-error").textContent = "";
            $("#resend-verification-feedback").textContent = "";

            showAuthPanel("verify");
        }
    } finally {
        $("#auth-submit").disabled = false;
    }
}

async function submitVerifyEmail(event) {
    event.preventDefault();

    const code = $("#verification-code").value.trim();
    const button = $("#verify-email-submit");
    const message = $("#verify-email-error");

    message.textContent = "";

    if (!pendingVerificationEmail) {
        message.textContent = "Please return to registration and enter your email again.";
        return;
    }

    if (!/^\d{8}$/.test(code)) {
        message.textContent = "Enter the complete 8-digit confirmation code.";
        return;
    }

    button.disabled = true;

    try {
        const result = await api("/auth/verify-email", {
            method: "POST",
            body: JSON.stringify({
                email: pendingVerificationEmail,
                code
            })
        });

        $("#verify-email-form").reset();

        const verifiedEmail = pendingVerificationEmail;
        pendingVerificationEmail = "";

        setAuthMode("login");
        $("#auth-email").value = verifiedEmail;
        $("#auth-error").textContent =
            result.message || "Email verified. You can now log in.";

        notify("Email verified successfully.");
    } catch (error) {
        message.textContent = error.message;
    } finally {
        button.disabled = false;
    }
}

async function resendVerificationCode() {
    const button = $("#resend-verification-code");
    const feedback = $("#resend-verification-feedback");

    feedback.textContent = "";

    if (!pendingVerificationEmail) {
        feedback.textContent = "Please return to registration and enter your email again.";
        return;
    }

    button.disabled = true;

    try {
        const result = await api("/auth/resend-verification", {
            method: "POST",
            body: JSON.stringify({
                email: pendingVerificationEmail
            })
        });

        feedback.textContent = result.message;
    } catch (error) {
        feedback.textContent = error.message;
    } finally {
        button.disabled = false;
    }
}

async function submitForgotPassword(event) {
    event.preventDefault();

    const email = $("#forgot-email").value.trim();
    const button = $("#forgot-submit");
    const message = $("#forgot-error");

    button.disabled = true;
    message.textContent = "";

    try {
        const result = await api("/auth/forgot-password", {
            method: "POST",
            body: JSON.stringify({ email })
        });

        message.textContent = result.message ||
            "If an account exists, a password reset link will be sent.";
    } catch (error) {
        message.textContent = error.message;
    } finally {
        button.disabled = false;
    }
}

async function submitResetPassword(event) {
    event.preventDefault();

    const password = $("#reset-password").value;
    const confirmation = $("#reset-password-confirm").value;
    const message = $("#reset-error");
    const button = $("#reset-submit");
    const resetToken = new URLSearchParams(window.location.search).get("token");

    message.textContent = "";

    if (!resetToken) {
        message.textContent = "This reset link is missing its token. Request a new link.";
        return;
    }

    if (password !== confirmation) {
        message.textContent = "The passwords do not match.";
        return;
    }

    button.disabled = true;

    try {
        const result = await api("/auth/reset-password", {
            method: "POST",
            body: JSON.stringify({ token: resetToken, newPassword: password })
        });

        $("#reset-password-form").reset();
        history.replaceState({}, document.title, window.location.pathname);
        setAuthMode("login");
        showAuthPanel("login");
        $("#auth-error").textContent = result.message || "Password reset successful. You can now log in.";
    } catch (error) {
        message.textContent = error.message;
    } finally {
        button.disabled = false;
    }
}

async function submitChangePassword(event) {
    event.preventDefault();

    const currentPassword = $("#current-password").value;
    const newPassword = $("#new-password").value;
    const confirmation = $("#confirm-new-password").value;
    const message = $("#change-password-message");
    const button = $("#change-password-submit");

    message.textContent = "";

    if (newPassword !== confirmation) {
        message.textContent = "The new passwords do not match.";
        return;
    }

    if (newPassword === currentPassword) {
        message.textContent = "Choose a password different from your current password.";
        return;
    }

    button.disabled = true;

    try {
        const result = await api("/auth/change-password", {
            method: "POST",
            body: JSON.stringify({ currentPassword, newPassword })
        });

        if (result.token) {
            token = result.token;
            localStorage.setItem(TOKEN_KEY, token);
        }

        $("#change-password-form").reset();

        const account = await api("/auth/me");
        currentUser = account.user;
        loadResourceHistory();
        renderAccount();

        message.textContent = "Password changed successfully. Other sessions have been signed out.";
        notify("Password changed successfully.");
    } catch (error) {
        message.textContent = error.message;
    } finally {
        button.disabled = false;
    }
}

async function submitDeleteAccount(event) {
    event.preventDefault();

    const currentPassword = $("#delete-account-password").value;
    const confirmation = $("#delete-account-confirmation").value;
    const button = $("#delete-account-submit");
    const message = $("#delete-account-message");

    if (confirmation !== "DELETE") {
        message.textContent = "Type DELETE exactly to confirm.";
        return;
    }

    if (!confirm("Permanently delete your NEXHOST account and all hosted resources? This cannot be undone.")) {
        return;
    }

    button.disabled = true;
    message.textContent = "Stopping hosted bots and deleting account data...";

    try {
        const result = await api("/auth/delete-account", {
            method: "POST",
            body: JSON.stringify({ currentPassword, confirmation })
        });

        token = null;
        currentUser = null;
        bots = [];
        localStorage.removeItem(TOKEN_KEY);
        localStorage.removeItem("nexhost_current_view");
        localStorage.removeItem("nexhost_dashboard_settings");
        $("#delete-account-form").reset();
        showAuth();
        showAuthPanel("login");
        notify(result.cleanupPending
            ? "Account deleted. Some temporary cleanup remains pending."
            : "Your account and hosted resources were permanently deleted.");
    } catch (error) {
        message.textContent = error.message;
    } finally {
        button.disabled = false;
    }
}

async function logout(sendRequest = true) {
    if (sendRequest && token) {
        try {
            await api("/auth/logout", { method: "POST" });
        } catch {}
    }

    token = null;
    currentUser = null;
    localStorage.removeItem(TOKEN_KEY);
    bots = [];
    showAuth();
}

const DEFAULT_SETTINGS = {
    theme: "dark",
    resources: true,
    hostingHealth: true,
    resourceHistory: true,
    compactLayout: false,
    reducedMotion: false,
    notifyServer: true,
    notifyDeployment: true,
    notifyResource: true
};

const SETTINGS_STORAGE_KEY = "nexhost_dashboard_settings";

let savedSettings = { ...DEFAULT_SETTINGS };
let currentSettings = { ...DEFAULT_SETTINGS };

function loadSavedSettings() {
    try {
        const stored = localStorage.getItem(SETTINGS_STORAGE_KEY);

        if (stored) {
            const parsed = JSON.parse(stored);

            savedSettings = {
                theme: parsed.theme === "light" ? "light" : "dark",
                resources: parsed.resources !== false,
                hostingHealth: parsed.hostingHealth !== false,
                resourceHistory: parsed.resourceHistory !== false,
                compactLayout: parsed.compactLayout === true,
                reducedMotion: parsed.reducedMotion === true,
                notifyServer: parsed.notifyServer !== false,
                notifyDeployment: parsed.notifyDeployment !== false,
                notifyResource: parsed.notifyResource !== false
            };
        }
    } catch (error) {
        console.error("[SETTINGS] Could not load preferences:", error);
        savedSettings = { ...DEFAULT_SETTINGS };
    }

    currentSettings = { ...savedSettings };
    applySettings();
}

function applySettings() {
    document.documentElement.dataset.theme = currentSettings.theme;
    document.documentElement.style.colorScheme = currentSettings.theme;
    document.body.classList.toggle("compact-dashboard", currentSettings.compactLayout);
    document.documentElement.classList.toggle("reduce-motion", currentSettings.reducedMotion);

    const healthPanel = $("#hosting-health-summary");
    const historyPanel = $("#resource-history-panel");
    if (healthPanel) healthPanel.hidden = !currentSettings.hostingHealth;
    if (historyPanel) historyPanel.hidden = !currentSettings.resourceHistory;

    const resourceGrid = $("#resource-grid");

    if (resourceGrid) {
        resourceGrid.hidden = !currentSettings.resources;

        const heading = resourceGrid.previousElementSibling;

        if (heading) {
            heading.hidden = !currentSettings.resources;
        }
    }
}

function renderSettings() {
    $("#theme-select").value = currentSettings.theme;
    $("#resource-toggle").checked = currentSettings.resources;
    $("#hosting-health-toggle").checked = currentSettings.hostingHealth;
    $("#resource-history-toggle").checked = currentSettings.resourceHistory;
    $("#compact-layout-toggle").checked = currentSettings.compactLayout;
    $("#reduced-motion-toggle").checked = currentSettings.reducedMotion;
    $("#notify-server-toggle").checked = currentSettings.notifyServer;
    $("#notify-deployment-toggle").checked = currentSettings.notifyDeployment;
    $("#notify-resource-toggle").checked = currentSettings.notifyResource;
}

function showSettingsFeedback(message, type = "") {
    const feedback = $("#settings-feedback");

    if (!feedback) return;

    feedback.textContent = message;
    feedback.className = `settings-feedback ${type}`;
}

function saveSettings() {
    try {
        localStorage.setItem(
            SETTINGS_STORAGE_KEY,
            JSON.stringify(currentSettings)
        );

        savedSettings = { ...currentSettings };

        showSettingsFeedback(
            "Your preferences have been saved.",
            "success"
        );
    } catch (error) {
        console.error("[SETTINGS] Save failed:", error);
        showSettingsFeedback(
            "Could not save your preferences.",
            "error"
        );
    }
}

function resetSettings() {
    currentSettings = { ...DEFAULT_SETTINGS };

    applySettings();
    renderSettings();

    showSettingsFeedback(
        "Default settings restored. Click Save Changes to keep them."
    );
}


/* Global command palette: Ctrl/Cmd + K */
let commandPaletteIndex = 0;

function getPaletteCommands() {
    const pages = [
        ["Overview", "Dashboard home", "overview"],
        ["My Servers", "Manage hosted applications", "bots"],
        ["Deployments", "Deployment history", "deployments"],
        ["Account", "Profile and account security", "account"],
        ["Settings", "Preferences and notifications", "settings"],
        ["Help & Support", "Support tickets and help", "help"]
    ];
    const commands = pages.map(([label, hint, view]) => ({
        label, hint, group: "Navigate", action: "view", view
    }));
    commands.push({ label: "Create a server", hint: "Provision a new Node.js or Python server", group: "Actions", action: "create" });
    for (const server of servers) {
        commands.push(
            { label: server.name + " · Console", hint: "Open logs and console", group: "Servers", action: "server", id: server.id, mode: "logs" },
            { label: server.name + " · Files", hint: "Browse server files", group: "Servers", action: "server", id: server.id, mode: "files" },
            { label: server.name + " · Terminal", hint: "Open server terminal", group: "Servers", action: "server", id: server.id, mode: "terminal" }
        );
    }
    if (currentUser?.role === "admin") commands.push({ label: "Owner Dashboard", hint: "Administration tools", group: "Navigate", action: "view", view: "owner" });
    return commands;
}

function renderCommandPalette() {
    const input = $("#command-palette-input");
    const results = $("#command-palette-results");
    if (!input || !results) return;
    const term = input.value.trim().toLowerCase();
    const commands = getPaletteCommands().filter(command =>
        !term || (command.label + " " + command.hint + " " + command.group).toLowerCase().includes(term)
    ).slice(0, 30);
    commandPaletteIndex = Math.min(commandPaletteIndex, Math.max(0, commands.length - 1));
    if (!commands.length) {
        results.innerHTML = '<p class="command-palette-empty">No matching pages, servers or actions.</p>';
        return;
    }
    results.innerHTML = commands.map((command, index) =>
        '<button type="button" class="command-palette-item' + (index === commandPaletteIndex ? ' active' : '') +
        '" role="option" aria-selected="' + (index === commandPaletteIndex) + '" data-palette-index="' + index + '">' +
        '<span class="command-palette-item-icon" aria-hidden="true">' +
        (command.action === "view" ? "↗" : command.action === "create" ? "+" : "▣") +
        '</span><span class="command-palette-item-copy"><strong>' + escapeHTML(command.label) +
        '</strong><small>' + escapeHTML(command.hint) + '</small></span><span class="command-palette-group">' +
        escapeHTML(command.group) + '</span></button>'
    ).join("");
}

function openCommandPalette() {
    const palette = $("#command-palette");
    if (!palette || $("#dashboard")?.classList.contains("hidden")) return;
    palette.classList.remove("hidden");
    palette.setAttribute("aria-hidden", "false");
    commandPaletteIndex = 0;
    $("#command-palette-input").value = "";
    renderCommandPalette();
    requestAnimationFrame(() => $("#command-palette-input")?.focus());
}

function closeCommandPalette() {
    const palette = $("#command-palette");
    if (!palette) return;
    palette.classList.add("hidden");
    palette.setAttribute("aria-hidden", "true");
}

function executePaletteCommand(command) {
    closeCommandPalette();
    if (command.action === "view") {
        switchView(command.view);
    } else if (command.action === "create") {
        $("#new-bot-btn")?.click();
    } else if (command.action === "server") {
        openDetails(command.id, command.mode);
    }
}

function selectPaletteCommand(index) {
    const commands = getPaletteCommands().filter(command => {
        const term = $("#command-palette-input").value.trim().toLowerCase();
        return !term || (command.label + " " + command.hint + " " + command.group).toLowerCase().includes(term);
    }).slice(0, 30);
    if (commands[index]) executePaletteCommand(commands[index]);
}

$("#command-palette-input")?.addEventListener("input", () => {
    commandPaletteIndex = 0;
    renderCommandPalette();
});

$("#command-palette-results")?.addEventListener("click", event => {
    const item = event.target.closest("[data-palette-index]");
    if (item) selectPaletteCommand(Number(item.dataset.paletteIndex));
});

document.addEventListener("keydown", event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        if ($("#dashboard")?.classList.contains("hidden")) return;
        event.preventDefault();
        if ($("#command-palette")?.classList.contains("hidden")) openCommandPalette();
        else closeCommandPalette();
        return;
    }
    const palette = $("#command-palette");
    if (!palette || palette.classList.contains("hidden")) return;
    if (event.key === "Escape") {
        event.preventDefault();
        closeCommandPalette();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const count = $("#command-palette-results")?.querySelectorAll("[data-palette-index]").length || 0;
        if (!count) return;
        commandPaletteIndex = (commandPaletteIndex + (event.key === "ArrowDown" ? 1 : -1) + count) % count;
        renderCommandPalette();
        $("#command-palette-results")?.querySelectorAll("[data-palette-index]")[commandPaletteIndex]?.scrollIntoView({ block: "nearest" });
    } else if (event.key === "Enter") {
        event.preventDefault();
        selectPaletteCommand(commandPaletteIndex);
    }
});

$("#command-palette")?.addEventListener("click", event => {
    if (event.target.closest("[data-palette-close]")) closeCommandPalette();
});


function getNexhostNavigationState() {
    const detailsOpen = !$("#details-modal")?.classList.contains("hidden");
    return {
        nexhostNavigation: true,
        view: localStorage.getItem("nexhost_current_view") || "overview",
        botId: detailsOpen ? activeBotId : null,
        detailsOpen,
        detailMode,
        detailModeHistory: detailModeHistory.slice(-20),
        fileManagerPath,
        editingFilePath
    };
}

function pushNexhostNavigationState() {
    try {
        const currentState = getNexhostNavigationState();
        if (!window.history.state?.nexhostNavigation) {
            window.history.replaceState(currentState, "", window.location.href);
        }
        window.history.pushState(currentState, "", window.location.href);
    } catch (_) {}
}

async function restoreNexhostNavigationState(state) {
    if (!state?.nexhostNavigation) return;
    const allowedViews = ["overview", "notifications", "bots", "deployments", "server-hosting", "vps", "databases", "storage", "domains", "billing", "account", "settings", "help", "owner"];
    const view = allowedViews.includes(state.view) ? state.view : "overview";
    switchView(view);
    if (state.detailsOpen && typeof state.botId === "string" && bots.some(bot => bot.id === state.botId)) {
        fileManagerPath = typeof state.fileManagerPath === "string" ? state.fileManagerPath : "";
        editingFilePath = typeof state.editingFilePath === "string" ? state.editingFilePath : "";
        const mode = ["overview", "logs", "terminal", "files", "startup", "deployments"].includes(state.detailMode) ? state.detailMode : "overview";
        await openDetails(state.botId, mode, { skipHistory: true });
        detailModeHistory = Array.isArray(state.detailModeHistory)
            ? state.detailModeHistory.filter(item => ["overview", "logs", "terminal", "files", "startup", "deployments"].includes(item)).slice(-20)
            : [];
        if (mode === "files" && editingFilePath) await openFileEditor(editingFilePath);
    } else {
        $("#details-modal")?.classList.add("hidden");
        detailModeHistory = [];
    }
}

window.addEventListener("popstate", event => {
    if (event.state?.nexhostNavigation) {
        restoreNexhostNavigationState(event.state).catch(error => {
            console.error("[NAVIGATION] Unable to restore previous page:", error);
        });
    } else {
        $("#details-modal")?.classList.add("hidden");
        const savedView = localStorage.getItem("nexhost_current_view") || "overview";
        switchView(savedView);
    }
});

function switchView(view, options = {}) {
    const allowedViews = ["overview", "notifications", "bots", "deployments", "server-hosting", "vps", "databases", "storage", "domains", "billing", "account", "settings", "help", "owner"];

    if (!allowedViews.includes(view)) view = "overview";
    if (view === "owner" && currentUser?.role !== "admin") view = "overview";
    if (options.pushHistory) pushNexhostNavigationState();

    const targetView = $(`#view-${view}`);
    if (!targetView) view = "overview";

    document.querySelectorAll(".view").forEach(section => {
        section.classList.add("hidden");
    });

    $(`#view-${view}`).classList.remove("hidden");
    localStorage.setItem("nexhost_current_view", view);

    document.querySelectorAll(".nav-item").forEach(button => {
        const active = button.dataset.view === view;
        button.classList.toggle("active", active);
        if (active) button.setAttribute("aria-current", "page");
        else button.removeAttribute("aria-current");
    });

    const titles = {
        overview: "Dashboard",
        notifications: "Notifications",
        bots: "My Servers",
        deployments: "Deployments",
        "server-hosting": "Server Hosting",
        vps: "VPS Hosting",
        databases: "Managed Databases",
        storage: "Cloud Storage",
        domains: "Domains",
        billing: "Billing & Payments",
        account: "Account",
        settings: "Settings",
        help: "Help & Support",
        owner: "Owner Dashboard"
    };

    $("#page-title").textContent = titles[view] || "Overview";

    if (view === "notifications") loadNotifications();
    if (view === "deployments") loadAllDeployments();
    if (view === "billing") loadBilling();
    if (view === "server-hosting") loadServerBilling().catch(error => {
        const target = $("#billing-server-product-list");
        if (target) target.innerHTML = '<p class="muted">Unable to load premium server products: ' + escapeHTML(error.message) + '</p>';
    });
    if (view === "help") loadSupportTickets();
    if (view === "owner") { loadOwnerDashboard(); loadPaymentReconciliation(); }

    if (view === "settings") {
        renderSettings();
        showSettingsFeedback("");
    }
}


/* NEXHOST SUPPORT TICKETS */

function supportStatusBadge(status) {
    const labels = {
        open: "Open",
        in_progress: "In Progress",
        resolved: "Resolved",
        closed: "Closed"
    };

    return `<span class="support-status ${escapeHTML(status)}">${escapeHTML(labels[status] || status)}</span>`;
}

async function loadSupportTickets() {
    const container = $("#support-ticket-list");
    if (!container) return;

    container.innerHTML = '<p class="muted">Loading tickets...</p>';

    try {
        const result = await api("/support");
        const tickets = result.tickets || [];

        if (!tickets.length) {
            container.innerHTML = '<p class="muted">You have not submitted any tickets yet.</p>';
            return;
        }

        container.innerHTML = tickets.map(ticket => `
            <div class="support-ticket-item">
                <span>
                    <strong>${escapeHTML(ticket.subject)}</strong>
                    <small>${escapeHTML(ticket.category)} · Priority: ${escapeHTML(ticket.priority)}</small>
                    <small>Last updated: ${escapeHTML(ticket.updated_at || ticket.created_at || "")}</small>
                </span>
                ${supportStatusBadge(ticket.status)}
            </div>
        `).join("");
    } catch (error) {
        container.innerHTML = `<p class="error-text">${escapeHTML(error.message)}</p>`;
    }
}

async function submitSupportTicket(event) {
    event.preventDefault();

    const form = event.currentTarget;
    const feedback = $("#support-form-feedback");
    const button = form.querySelector("button[type='submit']");

    button.disabled = true;
    feedback.textContent = "Submitting ticket...";

    try {
        const result = await api("/support", {
            method: "POST",
            body: JSON.stringify({
                subject: $("#support-subject").value.trim(),
                category: $("#support-category").value,
                priority: $("#support-priority").value,
                message: $("#support-message").value.trim()
            })
        });

        form.reset();
        feedback.textContent = result.message || "Support ticket submitted successfully.";

        await loadSupportTickets();
        notify("Support ticket submitted.");
    } catch (error) {
        feedback.textContent = error.message;
    } finally {
        button.disabled = false;
    }
}

function statusBadge(status) {
    return `<span class="status ${escapeHTML(status)}">${escapeHTML(status)}</span>`;
}

const OV_EMPTY_ICONS = {
    server: "M4 5h16v6H4zM4 13h16v6H4zM8 8h.01M8 16h.01",
    chart: "M4 19V5M4 19h16M8 15l3-4 3 2 4-6",
    activity: "M3 12h4l3-8 4 16 3-8h4"
};

function emptyStateMarkup(icon, title, text, ctaLabel, ctaView) {
    return '<div class="ov-empty"><span class="ov-empty-icon" aria-hidden="true"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="' + (OV_EMPTY_ICONS[icon] || OV_EMPTY_ICONS.server) + '"></path></svg></span>' +
        '<strong>' + escapeHTML(title) + '</strong><p>' + escapeHTML(text) + '</p>' +
        (ctaLabel ? '<button type="button" class="ov-btn primary" data-view="' + escapeHTML(ctaView) + '">' + escapeHTML(ctaLabel) + '</button>' : "") + '</div>';
}

function skeletonRows(count) {
    return Array.from({ length: count }, () =>
        '<div class="ov-skel-row" aria-hidden="true"><span class="ov-skel circle"></span><span class="ov-skel-lines"><span class="ov-skel w55"></span><span class="ov-skel w85"></span></span></div>').join("");
}

function skeletonCards(count) {
    return Array.from({ length: count }, () =>
        '<article class="ov-skel-card" aria-hidden="true"><span class="ov-skel w40"></span><span class="ov-skel w70 tall"></span><span class="ov-skel w100"></span><span class="ov-skel w55"></span></article>').join("");
}

function botLiveStats(bot) {
    const snapshot = (typeof resourceSnapshots !== "undefined" ? resourceSnapshots : []).find(item => String(item.bot?.id) === String(bot.id));
    const resource = snapshot?.resource;
    if (!resource || resource.running !== true) return "";
    const cpu = Number(resource.cpuPercent);
    const memory = Number(resource.memoryMB);
    return '<div class="ov-card-stats"><span>CPU <strong>' + (Number.isFinite(cpu) ? cpu.toFixed(1) + "%" : "--") + '</strong></span><span>Memory <strong>' + (Number.isFinite(memory) ? Math.round(memory) + " MB" : "--") + '</strong></span></div>';
}

function botQuickActions(bot, busy) {
    const id = escapeHTML(bot.id);
    const name = escapeHTML(bot.name);
    const disabled = busy ? " disabled" : "";
    const run = (action, label, extra = "") =>
        '<button type="button" class="small-btn ' + extra + '" data-server-action="' + action + '" data-server-id="' + id + '" aria-label="' + label + " " + name + '"' + disabled + '>' + label + '</button>';
    const console_ = '<button type="button" class="small-btn" data-server-console="' + id + '" aria-label="Open console for ' + name + '">Console</button>';
    if (bot.status === "running") return run("restart", "Restart") + run("stop", "Stop") + console_;
    return run("start", "Start", "primary") + console_;
}

function botCard(bot) {
    const id = escapeHTML(bot.id);
    const name = escapeHTML(bot.name);
    const status = escapeHTML(bot.status);
    const isGitHub = bot.source_type === "github";
    const commit = typeof bot.last_git_commit_sha === "string" ? bot.last_git_commit_sha : "";
    const shortCommit = commit ? commit.slice(0, 7) : "";
    const branch = bot.last_git_branch || bot.source_branch || "main";
    const redeployBusy = ["queued", "provisioning", "installing"].includes(String(bot.server_status || "").toLowerCase());
    const canRedeploy = isGitHub && bot.status === "stopped" && !redeployBusy;
    const gitDetails = isGitHub
        ? `<div class="bot-git-deployment">
            <span class="bot-meta">GITHUB · ${escapeHTML(branch)}</span>
            <span class="bot-commit" title="${escapeHTML(commit || "No successful Git deployment recorded yet")}">${shortCommit ? "Commit " + escapeHTML(shortCommit) : "No deployed commit yet"}</span>
        </div>`
        : "";

    return `
        <article class="bot-card">
            <div class="bot-card-top">
                <span class="bot-meta">APPLICATION SERVER</span>
                ${statusBadge(status)}
            </div>
            <h3>${name}</h3>
            <div class="bot-meta">Entry: ${escapeHTML(bot.entry_file)}</div>
            <div class="bot-meta">Created: ${escapeHTML(bot.created_at)}</div>
            ${gitDetails}
            ${botLiveStats(bot)}
            <div class="ov-card-actions">${botQuickActions(bot, redeployBusy)}</div>

            <div class="bot-actions">
                <button class="small-btn primary" data-server-overview="${id}">Manage Server</button>
                ${isGitHub ? `<button class="small-btn" data-redeploy-latest="${id}" ${canRedeploy ? "" : "disabled"} title="${canRedeploy ? "Fetch and deploy the latest commit from the connected GitHub branch" : redeployBusy ? "A server operation is in progress" : "Stop the server before redeploying"}>${redeployBusy ? "Redeploy queued…" : "↻ Redeploy latest"}</button>` : ""}
                <button class="small-btn" data-action="deployments" data-id="${id}">History</button>
            </div>
        </article>
    `;
}

function renderBots() {
    const running = bots.filter(bot => bot.status === "running").length;
    const stopped = bots.filter(bot => bot.status === "stopped").length;

    const totalTarget = $("#total-bots");
    const runningTarget = $("#running-bots");
    const stoppedTarget = $("#stopped-bots");
    if (totalTarget) totalTarget.textContent = bots.length;
    if (runningTarget) runningTarget.textContent = running;
    if (stoppedTarget) stoppedTarget.textContent = stopped;
    renderHostingHealth();

    const cards = bots.length
        ? bots.map(botCard).join("")
        : emptyStateMarkup("server", "No servers yet", "Create your first server, then connect a GitHub repository or upload your files.", "Create a server", "server-hosting");

    const botList = $("#bot-list");
    const recentBots = $("#recent-bots");
    // These legacy overview containers are intentionally absent in the
    // redesigned server workspace. Only render them on pages that contain them.
    if (botList) botList.innerHTML = cards;
    if (recentBots) {
        recentBots.innerHTML = bots.length
            ? bots.slice(0, 3).map(botCard).join("")
            : cards;
    }
}

async function loadBots() {
    try {
        const result = await api("/bots");
        bots = result.bots || [];
        renderBots();
        // Resource polling is independent of bot-list rendering and workspace
        // restoration; never make navigation wait for it.
        loadResources().catch(error => console.error("[RESOURCES]", error));
    } catch (error) {
        console.error("[BOTS]", error);
        notify(error.message || "Unable to refresh application servers.", "error", "server");
    }
}


function formatUsageBytes(bytes) {
    const value = Number(bytes);
    if (!Number.isFinite(value) || value < 0) return "Not available";
    if (value >= 1024 ** 3) return (value / (1024 ** 3)).toFixed(2) + " GB";
    if (value >= 1024 ** 2) return (value / (1024 ** 2)).toFixed(1) + " MB";
    if (value >= 1024) return (value / 1024).toFixed(1) + " KB";
    return Math.round(value) + " B";
}

function renderUsage() {
    const target = $("#usage-limits-grid");
    if (!target) return;
    if (!dashboardUsage) {
        target.innerHTML = '<p class="muted">Account usage is temporarily unavailable. Use Refresh to try again.</p>';
        return;
    }

    const usage = dashboardUsage;
    const limits = usage.limits || {};
    const serverLimit = Number(limits.servers) || 0;
    const runningLimit = Number(limits.running) || 0;
    const serverPercent = serverLimit ? Math.min(100, usage.servers / serverLimit * 100) : 0;
    const runningPercent = runningLimit ? Math.min(100, usage.running / runningLimit * 100) : 0;
    const storageUsedLabel = usage.storageBytes == null ? "Not available" : formatUsageBytes(usage.storageBytes);
    const storageLimit = Number(limits.storageBytes) || 0;
    const storageLabel = storageLimit
        ? storageUsedLabel + " / " + formatUsageBytes(storageLimit)
        : storageUsedLabel;
    const storagePercent = storageLimit && usage.storageBytes != null
        ? Math.min(100, Number(usage.storageBytes) / storageLimit * 100)
        : 0;
    const storageDetail = usage.storageBytes == null
        ? "Storage measurement is not available yet"
        : "Measured across " + usage.storageMeasuredServers + " of " + usage.servers + " servers";
    const setKpi = (id, apply) => {
        const element = $("#" + id);
        if (element) apply(element);
    };
    setKpi("kpi-servers-limit", el => { el.textContent = serverLimit ? " / " + serverLimit : ""; });
    setKpi("kpi-servers-bar", el => { el.style.width = serverPercent.toFixed(1) + "%"; });
    setKpi("kpi-servers-sub", el => {
        el.textContent = serverLimit
            ? Math.max(0, serverLimit - usage.servers) + " slots available"
            : "Across your workspace";
    });
    setKpi("kpi-running-limit", el => { el.textContent = runningLimit ? " / " + runningLimit : ""; });
    setKpi("kpi-running-bar", el => { el.style.width = runningPercent.toFixed(1) + "%"; });
    const cpuLabel = usage.cpuAveragePercent == null ? "—" : Number(usage.cpuAveragePercent).toFixed(1) + "%";
    const memoryLabel = usage.memoryTotalMB == null
        ? "—"
        : Number(usage.memoryTotalMB) >= 1024
            ? (Number(usage.memoryTotalMB) / 1024).toFixed(2) + " GB"
            : Math.round(Number(usage.memoryTotalMB)) + " MB";

    target.innerHTML = `
        <article class="usage-limit-card">
            <div class="usage-limit-card-top"><span>Server slots</span><span class="usage-limit-icon">▤</span></div>
            <strong>${escapeHTML(usage.servers)} <small>/ ${escapeHTML(serverLimit)}</small></strong>
            <div class="usage-limit-bar"><span style="width:${serverPercent.toFixed(1)}%"></span></div>
            <p>${escapeHTML(Math.max(0, serverLimit - usage.servers))} available on your account</p>
        </article>
        <article class="usage-limit-card">
            <div class="usage-limit-card-top"><span>Running slots</span><span class="usage-limit-icon">◉</span></div>
            <strong>${escapeHTML(usage.running)} <small>/ ${escapeHTML(runningLimit)}</small></strong>
            <div class="usage-limit-bar"><span style="width:${runningPercent.toFixed(1)}%"></span></div>
            <p>${escapeHTML(Math.max(0, runningLimit - usage.running))} available to run now</p>
        </article>
        <article class="usage-limit-card">
            <div class="usage-limit-card-top"><span>Storage used</span><span class="usage-limit-icon">▱</span></div>
            <strong class="usage-limit-value">${escapeHTML(storageLabel)}</strong>
            ${storageLimit ? `<div class="usage-limit-bar"><span style="width:${storagePercent.toFixed(1)}%"></span></div>` : ""}
            <p>${escapeHTML(storageDetail)}</p>
        </article>
        <article class="usage-limit-card">
            <div class="usage-limit-card-top"><span>Live compute</span><span class="usage-limit-icon">⌁</span></div>
            <strong class="usage-limit-value">${escapeHTML(cpuLabel)} CPU</strong>
            <p>${escapeHTML(memoryLabel)} combined memory across sampled running apps</p>
        </article>
    `;

    const footnote = $("#usage-limits-footnote");
    if (footnote) {
        const sampledAt = usage.sampledAt ? new Date(usage.sampledAt) : null;
        footnote.textContent = "Server, running and storage allowances reflect your current account plan. Storage is measured from managed application files." +
            (sampledAt && !Number.isNaN(sampledAt.getTime()) ? " Last sampled " + sampledAt.toLocaleTimeString() + "." : "");
    }
}

async function loadUsage() {
    const target = $("#usage-limits-grid");
    if (!target) return;
    try {
        const result = await api("/dashboard/usage");
        dashboardUsage = result.usage || null;
        renderUsage();
    } catch (error) {
        target.innerHTML = '<p class="muted">Unable to load account usage: ' + escapeHTML(error.message) + '</p>';
    }
}

function renderNotifications() {
    const target = $("#dashboard-notification-list");
    const badge = $("#notification-unread-badge");
    const panelCount = $("#notification-panel-unread");
    if (badge) {
        badge.textContent = dashboardUnreadCount > 99 ? "99+" : String(dashboardUnreadCount);
        badge.classList.toggle("hidden", dashboardUnreadCount < 1);
    }
    if (panelCount) panelCount.textContent = dashboardUnreadCount + (dashboardUnreadCount === 1 ? " unread" : " unread");
    const markAll = $("#mark-all-notifications-read");
    if (markAll) markAll.disabled = dashboardUnreadCount === 0;
    if (!target) return;

    if (!dashboardNotifications.length) {
        target.innerHTML = '<div class="notification-empty"><strong>You are all caught up.</strong><p class="muted">Important server updates will appear here.</p></div>';
        return;
    }

    target.innerHTML = dashboardNotifications.map(item => {
        const severity = ["success", "warning", "error"].includes(item.severity) ? item.severity : "info";
        const date = new Date(item.created_at);
        const time = Number.isNaN(date.getTime()) ? "Time unavailable" : date.toLocaleString();
        return '<article class="dashboard-notification ' + severity + (item.read_at ? ' is-read' : ' is-unread') + '">' +
            '<span class="dashboard-notification-marker" aria-hidden="true"></span>' +
            '<div class="dashboard-notification-copy"><div class="dashboard-notification-title"><strong>' + escapeHTML(item.title) + '</strong><time>' + escapeHTML(time) + '</time></div>' +
            '<span class="dashboard-notification-server">' + escapeHTML(item.server_name || "NEXHOST") + '</span>' +
            (item.message ? '<p>' + escapeHTML(item.message) + '</p>' : '') +
            '</div>' +
            (item.read_at ? '<span class="notification-read-label">Read</span>' : '<button type="button" class="text-btn notification-read-action" data-notification-read="' + escapeHTML(item.id) + '">Mark read</button>') +
            '</article>';
    }).join("");
}

async function loadNotifications() {
    try {
        const result = await api("/dashboard/notifications");
        dashboardNotifications = Array.isArray(result.notifications) ? result.notifications : [];
        dashboardUnreadCount = Number(result.unreadCount) || 0;
        renderNotifications();
    } catch (error) {
        const target = $("#dashboard-notification-list");
        if (target) target.innerHTML = '<p class="muted">Notifications are temporarily unavailable: ' + escapeHTML(error.message) + '</p>';
    }
}

async function markNotificationRead(id) {
    try {
        await api("/dashboard/notifications/" + encodeURIComponent(id) + "/read", { method: "PATCH" });
        await loadNotifications();
    } catch (error) {
        notify(error.message, "error");
    }
}

async function markAllNotificationsRead() {
    try {
        await api("/dashboard/notifications/read-all", { method: "POST" });
        await loadNotifications();
    } catch (error) {
        notify(error.message, "error");
    }
}

async function loadDashboardExtras() {
    await Promise.allSettled([loadUsage(), loadNotifications()]);
}


let billingPlans = [];
let billingOrders = [];
let billingSubscription = null;
let selectedBillingOrder = null;
let billingServerProducts = [];
let billingServerSubscriptions = [];
let serverPurchaseIdempotency = null;
let serverPurchaseSignature = "";
let serverPurchaseBusy = false;
let selectedServerProductId = null;

function serverPurchaseSelection() {
    const country = ($("#server-purchase-country")?.value || "CM").trim().toUpperCase();
    const method = $("#server-purchase-method")?.value || "bank";
    const currency = country === "CM" && ["mtn_momo", "orange_money"].includes(method) ? "XAF" : "USD";
    return { country, method, currency };
}

function serverPurchaseKey(signature) {
    if (serverPurchaseSignature !== signature || !serverPurchaseIdempotency) {
        serverPurchaseSignature = signature;
        serverPurchaseIdempotency = (globalThis.crypto?.randomUUID?.() || ("nexhost-" + Date.now() + "-" + Math.random().toString(36).slice(2))).replace(/[^A-Za-z0-9._:-]/g, "").slice(0, 128);
    }
    return serverPurchaseIdempotency;
}

function renderServerProducts() {
    const target = $("#billing-server-product-list");
    if (!target) return;
    if (!billingServerProducts.length) {
        target.innerHTML = '<div class="panel billing-empty"><strong>No premium server products are available for this payment selection.</strong><p class="muted">NEXHOST administrators must publish a product and configure a matching regional price before it can be ordered.</p></div>';
        return;
    }
    target.innerHTML = billingServerProducts.map(product => {
        const cpu = Number(product.cpu_cores);
        const memory = Number(product.memory_mb);
        const storage = Number(product.included_storage_bytes);
        const features = [];
        if (Number.isFinite(cpu)) features.push(cpu + " vCPU");
        if (Number.isFinite(memory)) features.push(formatUsageBytes(memory * 1024 * 1024) + " RAM");
        if (Number.isFinite(storage)) features.push(formatUsageBytes(storage) + " included storage");
        const selected = selectedServerProductId === product.id;
        return '<article class="panel billing-plan-card' + (selected ? ' server-plan-selected' : '') + '"><span class="eyebrow">' + escapeHTML(product.id === "premium-server-starter" ? "PREMIUM SERVER · LEVEL 1" : product.id === "premium-server-level-2" ? "PREMIUM SERVER · LEVEL 2" : product.id === "premium-server-level-3" ? "PREMIUM SERVER · LEVEL 3" : "PREMIUM SERVER") + '</span><h3>' + escapeHTML(product.name) + '</h3><p class="muted">' + escapeHTML(product.description || "") + '</p><strong class="billing-plan-price">' + escapeHTML(billingMoney(product.amount_minor, product.currency)) + '</strong><span class="billing-plan-interval">per server / month</span><ul>' + features.map(x => '<li>' + escapeHTML(x) + '</li>').join("") + '</ul><button class="' + (selected ? 'secondary-btn' : 'primary-btn') + '" type="button" data-select-server-product="' + escapeHTML(product.id) + '"' + (serverPurchaseBusy ? ' disabled' : '') + '>' + (selected ? 'Selected · Configure below' : 'Choose this server') + '</button></article>';
    }).join("");
}

function renderServerSubscriptions() {
    const target = $("#billing-server-subscription-list");
    if (!target) return;
    if (!billingServerSubscriptions.length) {
        target.innerHTML = '<p class="muted">No paid server subscriptions yet. Your Free Testing servers remain separate from premium server billing.</p>';
        return;
    }
    target.innerHTML = billingServerSubscriptions.map(subscription => {
        const end = subscription.current_period_end ? new Date(subscription.current_period_end).toLocaleDateString() : "—";
        const renewal = subscription.auto_renew ? "Automatic renewal on" : "Automatic renewal off";
        return '<article class="billing-server-subscription-row"><div><strong>' + escapeHTML(subscription.server_name || "Server") + '</strong><p class="muted">' + escapeHTML(subscription.product_name || subscription.product_id) + ' · ' + escapeHTML(billingMoney(subscription.amount_minor, subscription.currency)) + ' · ' + escapeHTML(subscription.status) + '</p><p class="muted">Paid through ' + escapeHTML(end) + ' · ' + renewal + (subscription.cancel_at_period_end ? ' · Cancels at period end' : '') + '</p></div><label class="billing-renew-toggle"><input type="checkbox" data-server-auto-renew="' + escapeHTML(subscription.server_id) + '"' + (subscription.auto_renew ? ' checked' : '') + '> Auto-renew</label></article>';
    }).join("");
}

async function loadServerBilling() {
    const selection = serverPurchaseSelection();
    const note = $("#server-purchase-currency-note");
    if (note) note.textContent = "Prices are shown in " + selection.currency + ". XAF is available only for MTN or Orange Money in Cameroon.";
    const params = new URLSearchParams({ country: selection.country, currency: selection.currency, method: selection.method });
    const [products, subscriptions] = await Promise.all([
        api("/billing/server-products?" + params.toString()),
        api("/billing/server-subscriptions")
    ]);
    billingServerProducts = Array.isArray(products.products) ? products.products : [];
    billingServerSubscriptions = Array.isArray(subscriptions.subscriptions) ? subscriptions.subscriptions : [];
    renderServerProducts();
    renderServerSubscriptions();
}

function selectServerProduct(productId) {
    const product = billingServerProducts.find(item => item.id === productId);
    if (!product || serverPurchaseBusy) return;
    selectedServerProductId = product.id;
    const panel = $("#server-purchase-config");
    const heading = $("#server-purchase-config-title");
    const result = $("#billing-server-order-result");
    if (heading) heading.textContent = "Configure your " + product.name + " server";
    if (result) {
        result.classList.add("hidden");
        result.innerHTML = "";
    }
    panel?.classList.remove("hidden");
    renderServerProducts();
    panel?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
}

function clearServerProductSelection() {
    if (serverPurchaseBusy) return;
    selectedServerProductId = null;
    $("#server-purchase-config")?.classList.add("hidden");
    $("#billing-server-order-result")?.classList.add("hidden");
    renderServerProducts();
}

async function createServerPurchase(productId) {
    if (serverPurchaseBusy) return;
    const product = billingServerProducts.find(item => item.id === productId);
    const name = ($("#server-purchase-name")?.value || "").trim();
    const applicationType = $("#server-purchase-app")?.value || "bot";
    const runtime = $("#server-purchase-runtime")?.value || "node";
    const selection = serverPurchaseSelection();
    const autoRenew = $("#server-purchase-auto-renew")?.checked === true;
    if (!product) return;
    if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{2,47}$/.test(name)) {
        notify("Enter a server name between 3 and 48 characters. Use letters, numbers, spaces, underscores or hyphens.", "error");
        $("#server-purchase-name")?.focus();
        return;
    }
    if (!/^[A-Z]{2}$/.test(selection.country)) {
        notify("Enter a valid two-letter country code.", "error");
        return;
    }
    const payload = { productId, serverName: name, applicationType, runtime, paymentMethod: selection.method, countryCode: selection.country, currency: selection.currency, autoRenew };
    const signature = JSON.stringify(payload);
    const idempotencyKey = serverPurchaseKey(signature);
    serverPurchaseBusy = true;
    const confirmButton = $("#server-purchase-confirm");
    if (confirmButton) { confirmButton.disabled = true; confirmButton.textContent = "Creating order…"; }
    renderServerProducts();
    try {
        const result = await api("/billing/server-orders", { method: "POST", body: { ...payload, idempotencyKey } });
        const order = result.order || {};
        const panel = $("#billing-server-order-result");
        if (panel) {
            panel.innerHTML = '<strong>Server order recorded — payment is not available yet.</strong><p>Order reference: <code>' + escapeHTML(order.id || "unavailable") + '</code></p><p>Server: ' + escapeHTML(order.plan_name || product.name) + ' · ' + escapeHTML(billingMoney(order.amount_minor, order.currency)) + '</p><p>Payment status: Pending — no payment was taken.</p><p>' + escapeHTML(result.checkout?.message || "The server will be provisioned only after verified payment settlement.") + '</p><button id="server-purchase-another" class="primary-btn" type="button">Choose another server</button>';
            panel.classList.remove("hidden");
        }
        $("#server-purchase-config")?.classList.add("hidden");
        selectedServerProductId = null;
        renderServerProducts();
        panel?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
        serverPurchaseIdempotency = null;
        serverPurchaseSignature = "";
        notify("Server order recorded. No payment was taken and no server has been provisioned.");
    } catch (error) {
        notify(error.message || "Unable to create server order.", "error");
    } finally {
        serverPurchaseBusy = false;
        const confirm = $("#server-purchase-confirm");
        if (confirm) { confirm.disabled = false; confirm.textContent = "Create server order"; }
        renderServerProducts();
    }
}

async function updateServerAutoRenew(serverId, enabled, checkbox) {
    if (!serverId) return;
    checkbox.disabled = true;
    try {
        await api("/billing/servers/" + encodeURIComponent(serverId) + "/auto-renew", { method: "PATCH", body: { enabled } });
        notify(enabled ? "Automatic renewal enabled for this server." : "Automatic renewal disabled for this server.");
        await loadServerBilling();
    } catch (error) {
        checkbox.checked = !enabled;
        notify(error.message || "Unable to update automatic renewal.", "error");
        checkbox.disabled = false;
    }
}


function billingMoney(amount, currency) {
    const value = Number(amount);
    if (!Number.isFinite(value)) return "Price unavailable";
    const code = String(currency || "XAF").trim().toUpperCase();
    try {
        const formatter = new Intl.NumberFormat(undefined, { style: "currency", currency: code });
        const fractionDigits = formatter.resolvedOptions().maximumFractionDigits;
        return formatter.format(value / (10 ** fractionDigits));
    } catch {
        return (value / 100).toFixed(2) + " " + code;
    }
}

function billingMethodLabel(method) {
    return ({
        mtn_momo: "MTN Mobile Money",
        orange_money: "Orange Money",
        bank: "Bank transfer",
        crypto: "Cryptocurrency"
    })[method] || method || "—";
}

function renderBillingInstructions(order) {
    const panel = $("#billing-payment-instructions");
    const title = $("#billing-instructions-title");
    const subtitle = $("#billing-instructions-subtitle");
    const content = $("#billing-instructions-content");
    if (!panel || !content) return;
    if (!order || !["bank", "crypto"].includes(order.payment_method)) {
        panel.classList.add("hidden");
        return;
    }

    const reference = String(order.id || "");
    const amount = billingMoney(order.amount_minor, order.currency);
    const bank = order.payment_method === "bank";
    title.textContent = bank ? "Bank transfer order" : "Cryptocurrency payment order";
    subtitle.textContent = "Order " + reference + " · " + amount;
    content.innerHTML = bank
        ? '<div class="billing-instruction-callout"><strong>Bank transfer is not accepting deposits yet.</strong><p>NEXHOST has recorded your order, but verified business bank details and reconciliation are not configured. Do not transfer money to any account claiming to belong to NEXHOST.</p></div><ol><li>Keep this order reference: <strong>' + escapeHTML(reference) + '</strong>.</li><li>Wait until NEXHOST publishes verified bank details and confirms this order is payable.</li><li>After a future transfer, NEXHOST will reconcile the incoming deposit against the exact amount and reference. A receipt alone will not activate your plan.</li></ol>'
        : '<div class="billing-instruction-callout"><strong>Crypto payments are not accepting transfers yet.</strong><p>No official NEXHOST wallet address, supported asset, or blockchain network has been configured. Do not send cryptocurrency to any address provided outside the verified NEXHOST dashboard.</p></div><ol><li>Keep this order reference: <strong>' + escapeHTML(reference) + '</strong>.</li><li>Wait for NEXHOST to publish the supported asset, exact network, and verified payment destination.</li><li>Future payments will require independent on-chain or processor verification and the required confirmations. A submitted transaction hash alone will not activate your plan.</li></ol>';
    panel.classList.remove("hidden");
    panel.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
}

function renderBilling() {
    const subscriptionName = $("#billing-subscription-name");
    const subscriptionDetail = $("#billing-subscription-detail");
    const subscriptionStatus = $("#billing-subscription-status");
    if (subscriptionName) subscriptionName.textContent = billingSubscription?.plan_name || "No active subscription";
    if (subscriptionDetail) {
        if (billingSubscription) {
            const end = billingSubscription.ends_at ? new Date(billingSubscription.ends_at).toLocaleDateString() : "No expiry date";
            subscriptionDetail.textContent = "Plan period: " + end;
        } else {
            subscriptionDetail.textContent = "You are on the Free Testing tier: up to 2 servers, 2 running servers, 0.5 vCPU and 512 MB RAM per server.";
        }
    }
    if (subscriptionStatus) {
        subscriptionStatus.textContent = billingSubscription?.status || "Not subscribed";
        subscriptionStatus.className = "billing-status-pill " + (billingSubscription?.status || "inactive");
    }

    const plansTarget = $("#billing-plan-list");
    if (plansTarget) {
        if (!billingPlans.length) {
            plansTarget.innerHTML = '<div class="panel billing-empty"><strong>No plans are published yet.</strong><p class="muted">NEXHOST administrators can publish plans when pricing and limits are finalized.</p></div>';
        } else {
            plansTarget.innerHTML = billingPlans.map(plan => {
                const isFree = plan.billing_interval === "free" || Number(plan.amount_minor) === 0;
                const cpuLimit = Number(plan.features?.cpu_limit);
                const memoryLimit = Number(plan.features?.memory_limit_mb);
                const features = [
                    Number(plan.server_limit) + " total server(s)",
                    Number(plan.running_server_limit) + " running server(s)"
                ];
                if (Number.isFinite(cpuLimit) && cpuLimit > 0) features.push(cpuLimit + " vCPU per server");
                if (Number.isFinite(memoryLimit) && memoryLimit > 0) features.push(formatUsageBytes(memoryLimit * 1024 * 1024) + " RAM per server");
                if (Number(plan.storage_limit_bytes) > 0) features.push(formatUsageBytes(Number(plan.storage_limit_bytes)) + " account storage");
                const paymentComingSoon = !isFree && plan.features?.payment_coming_soon === true;
                return `
                    <article class="panel billing-plan-card">
                        <span class="eyebrow">${isFree ? "TESTING TIER" : "PREMIUM HOSTING"}</span>
                        <h3>${escapeHTML(plan.name)}</h3>
                        <p class="muted">${escapeHTML(plan.description || "")}</p>
                        <strong class="billing-plan-price">${isFree ? "Free" : escapeHTML(billingMoney(plan.amount_minor, plan.currency))}</strong>
                        <span class="billing-plan-interval">${escapeHTML(plan.billing_interval === "one_time" ? "one-time" : plan.billing_interval)}</span>
                        <ul>${features.map(feature => "<li>" + escapeHTML(feature) + "</li>").join("")}</ul>
                        ${isFree
                            ? '<button class="secondary-btn" type="button" disabled>Free testing tier</button>'
                            : paymentComingSoon
                                ? '<button class="secondary-btn" type="button" disabled>Payments and provisioning coming soon</button>'
                                : '<button class="primary-btn" type="button" data-billing-order="' + escapeHTML(plan.id) + '">Create payment order</button>'}
                    </article>
                `;
            }).join("");
        }
    }

    const ordersTarget = $("#billing-order-list");
    if (ordersTarget) {
        if (!billingOrders.length) {
            ordersTarget.innerHTML = '<tr><td colspan="5">No payment orders yet.</td></tr>';
        } else {
            ordersTarget.innerHTML = billingOrders.map(order => {
                const date = order.created_at ? new Date(order.created_at).toLocaleString() : "—";
                return "<tr><td>" + escapeHTML(order.plan_name) + "</td><td>" +
                    escapeHTML(billingMoney(order.amount_minor, order.currency)) + "</td><td>" +
                    escapeHTML(billingMethodLabel(order.payment_method)) + "</td><td><span class=\"billing-order-status " +
                    escapeHTML(order.status) + "\">" + escapeHTML(order.status) +
                    "</span></td><td>" + escapeHTML(date) + "</td></tr>";
            }).join("");
        }
    }
    renderBillingInstructions(selectedBillingOrder);
}

async function loadBilling() {
    const plansTarget = $("#billing-plan-list");
    if (plansTarget) plansTarget.innerHTML = '<p class="muted">Loading billing information…</p>';
    try {
        const [plans, orders, subscription] = await Promise.all([
            api("/billing/plans"), api("/billing/orders"), api("/billing/subscription")
        ]);
        await loadServerBilling();
        billingPlans = Array.isArray(plans.plans) ? plans.plans : [];
        billingOrders = Array.isArray(orders.orders) ? orders.orders : [];
        billingSubscription = subscription.subscription || null;
        if (selectedBillingOrder) {
            selectedBillingOrder = billingOrders.find(order => order.id === selectedBillingOrder.id) || selectedBillingOrder;
        }
        renderBilling();
    } catch (error) {
        if (plansTarget) plansTarget.innerHTML = '<p class="muted">Unable to load billing information: ' + escapeHTML(error.message) + '</p>';
        notify(error.message || "Unable to load billing.", "error");
    }
}

async function createBillingOrder(planId) {
    const plan = billingPlans.find(item => item.id === planId);
    if (!plan || Number(plan.amount_minor) <= 0) return;
    const methods = Array.isArray(plan.allowed_payment_methods)
        ? plan.allowed_payment_methods.filter(method => ["mtn_momo", "orange_money", "bank", "crypto"].includes(method))
        : [];
    if (!methods.length) {
        notify("No payment methods are enabled for this plan yet.", "error");
        return;
    }
    const choice = prompt("Choose a payment method:\n" + methods.map((method, index) => (index + 1) + ". " + billingMethodLabel(method)).join("\n") + "\n\nEnter the number:");
    if (choice === null) return;
    const method = methods[Number(choice) - 1];
    if (!method) {
        notify("Choose a valid payment method number.", "error");
        return;
    }
    try {
        const result = await api("/billing/orders", {
            method: "POST",
            body: { planId, paymentMethod: method, idempotencyKey: crypto.randomUUID() }
        });
        selectedBillingOrder = result.order || null;
        notify(result.checkout?.message || "Payment order created.");
        await loadBilling();
        renderBillingInstructions(selectedBillingOrder);
    } catch (error) {
        notify(error.message || "Unable to create payment order.", "error");
    }
}

document.addEventListener("click", async event => {
    if (event.target.closest("#toast-dismiss")) {
        const toast = $("#toast");
        toast?.classList.remove("show", "toast-persistent");
        toast?.removeAttribute("role");
        return;
    }
    if (event.target.closest("#refresh-billing-btn")) {
        await loadBilling();
        return;
    }
    if (event.target.closest("#copy-billing-order-reference")) {
        if (selectedBillingOrder?.id && navigator.clipboard?.writeText) {
            try {
                await navigator.clipboard.writeText(selectedBillingOrder.id);
                notify("Order reference copied.");
            } catch {
                notify("Could not copy the order reference.", "error");
            }
        } else {
            notify("Order reference: " + (selectedBillingOrder?.id || "unavailable"));
        }
        return;
    }
    const billingOrder = event.target.closest("[data-billing-order]");
    if (billingOrder) { await createBillingOrder(billingOrder.dataset.billingOrder); return; }
    const serverProduct = event.target.closest("[data-select-server-product]");
    if (serverProduct) { selectServerProduct(serverProduct.dataset.selectServerProduct); return; }
    if (event.target.closest("#server-purchase-confirm")) {
        if (selectedServerProductId) await createServerPurchase(selectedServerProductId);
        return;
    }
    if (event.target.closest("#server-purchase-cancel")) { clearServerProductSelection(); return; }
    if (event.target.closest("#server-purchase-another")) {
        $("#billing-server-order-result")?.classList.add("hidden");
        $("#billing-server-order-result").innerHTML = "";
        $("#server-purchase-name").value = "";
        $("#server-purchase-config")?.classList.add("hidden");
        selectedServerProductId = null;
        renderServerProducts();
        $("#server-catalogue-heading")?.scrollIntoView?.({ behavior: "smooth", block: "start" });
        return;
    }
    const renewToggle = event.target.closest("[data-server-auto-renew]");
    if (renewToggle) await updateServerAutoRenew(renewToggle.dataset.serverAutoRenew, renewToggle.checked, renewToggle);
});

document.addEventListener("change", async event => {
    if (event.target.matches("#server-purchase-method, #server-purchase-country")) {
        serverPurchaseIdempotency = null;
        serverPurchaseSignature = "";
        try { await loadServerBilling(); }
        catch (error) { const target = $("#billing-server-product-list"); if (target) target.innerHTML = '<p class="muted">Unable to load server products: ' + escapeHTML(error.message) + '</p>'; }
    }
});


function formatUptime(seconds) {
    if (seconds == null) return "--";

    const value = Math.max(0, Math.floor(seconds));
    const hours = Math.floor(value / 3600);
    const minutes = Math.floor((value % 3600) / 60);
    const secs = value % 60;

    if (hours > 0) return `${hours}h ${minutes}m`;
    if (minutes > 0) return `${minutes}m ${secs}s`;
    return `${secs}s`;
}

let resourceSnapshots = [];
let highCpuAlertedBots = new Set();
let resourceSnapshotAt = null;
const RESOURCE_HISTORY_WINDOW_MS = 24 * 60 * 60 * 1000;
const RESOURCE_HISTORY_INTERVAL_MS = 60 * 1000;
let resourceHistory = [];
let resourceHistoryLastSavedAt = 0;

async function loadResourceHistory() {
    if (!currentUser) return;
    try {
        const result = await api("/resource-history");
        const cutoff = Date.now() - RESOURCE_HISTORY_WINDOW_MS;
        resourceHistory = Array.isArray(result.samples)
            ? result.samples.filter(point =>
                point && Number.isFinite(Number(point.at)) &&
                Number(point.at) >= cutoff &&
                (point.cpu == null || Number.isFinite(Number(point.cpu))) &&
                (point.memoryMB == null || Number.isFinite(Number(point.memoryMB)))
            ).slice(-1440)
            : [];
        resourceHistoryLastSavedAt = resourceHistory.length
            ? Number(resourceHistory[resourceHistory.length - 1].at)
            : 0;
        renderResourceHistory();
    } catch (error) {
        console.warn("[RESOURCE HISTORY] Could not load server history:", error.message);
    }
}

async function recordResourceHistory() {
    const now = Date.now();
    if (!currentUser || now - resourceHistoryLastSavedAt < RESOURCE_HISTORY_INTERVAL_MS) return;

    try {
        const result = await api("/resource-history/collect", { method: "POST" });
        resourceHistoryLastSavedAt = now;
        if (result.recorded) {
            await loadResourceHistory();
        }
    } catch (error) {
        console.warn("[RESOURCE HISTORY] Could not save server history:", error.message);
    }
}

function renderResourceHistoryChart(targetId, field, suffix, emptyText) {
    const target = $("#" + targetId);
    if (!target) return;
    const values = resourceHistory
        .map(point => ({ at: Number(point.at), value: point[field] == null ? null : Number(point[field]) }))
        .filter(point => Number.isFinite(point.at) && point.value != null && Number.isFinite(point.value));
    if (values.length < 2) {
        target.innerHTML = '<p class="muted">' + escapeHTML(values.length ? "A second sample is needed to draw a trend." : emptyText) + '</p>';
        return;
    }

    const width = 640;
    const height = 150;
    const left = 38;
    const right = 12;
    const top = 12;
    const bottom = 25;
    const plotWidth = width - left - right;
    const plotHeight = height - top - bottom;
    const minAt = values[0].at;
    const maxAt = values[values.length - 1].at;
    const maxValue = Math.max(1, ...values.map(point => point.value)) * 1.12;
    const coords = values.map(point => {
        const x = left + ((point.at - minAt) / Math.max(1, maxAt - minAt)) * plotWidth;
        const y = top + plotHeight - (point.value / maxValue) * plotHeight;
        return x.toFixed(1) + "," + y.toFixed(1);
    }).join(" ");
    const latest = values[values.length - 1].value;
    const firstTime = new Date(minAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const lastTime = new Date(maxAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    target.innerHTML = `
        <svg viewBox="0 0 ${width} ${height}" class="resource-history-svg" aria-hidden="true" focusable="false">
            <line x1="${left}" y1="${top}" x2="${width-right}" y2="${top}" class="history-grid-line"/>
            <line x1="${left}" y1="${top+plotHeight/2}" x2="${width-right}" y2="${top+plotHeight/2}" class="history-grid-line"/>
            <line x1="${left}" y1="${top+plotHeight}" x2="${width-right}" y2="${top+plotHeight}" class="history-grid-line"/>
            <polyline points="${coords}" class="history-line"/>
            <text x="3" y="${top+4}" class="history-axis-label">${maxValue.toFixed(field === "cpu" ? 0 : 0)}${suffix}</text>
            <text x="3" y="${top+plotHeight+3}" class="history-axis-label">0${suffix}</text>
            <text x="${left}" y="${height-4}" class="history-axis-label">${firstTime}</text>
            <text x="${width-right}" y="${height-4}" text-anchor="end" class="history-axis-label">${lastTime}</text>
            <circle cx="${coords.trim().split(" ").at(-1).split(",")[0]}" cy="${coords.trim().split(" ").at(-1).split(",")[1]}" r="4" class="history-last-point"/>
        </svg>
        <div class="resource-history-latest">Latest recorded: <strong>${latest.toFixed(1)}${suffix}</strong></div>
    `;
}

function renderResourceHistory() {
    const cutoff = Date.now() - RESOURCE_HISTORY_WINDOW_MS;
    resourceHistory = resourceHistory.filter(point => point.at >= cutoff);
    const count = $("#resource-history-count");
    if (count) count.textContent = resourceHistory.length + (resourceHistory.length === 1 ? " sample" : " samples") + " · 24h";
    renderResourceHistoryChart("resource-cpu-chart", "cpu", "%", "No CPU history yet. Keep resource monitoring enabled to begin collecting samples.");
    renderResourceHistoryChart("resource-memory-chart", "memoryMB", " MB", "No memory history yet. Keep resource monitoring enabled to begin collecting samples.");
    renderKpiSparklines();
}

const OVERVIEW_STATUS_ICONS = {
    healthy: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM8 12.5l2.7 2.7L16 9.8",
    attention: "M12 3l10 18H2zM12 10v5M12 18h.01",
    progress: "M21 12a9 9 0 1 1-3-6.7M21 4v5h-5",
    neutral: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 8v4M12 16h.01"
};

function renderOverviewStatus({ healthClass, healthLabel, alerts, inProgress, runningCount }) {
    const strip = $("#hosting-health-summary");
    if (!strip) return;
    strip.className = "ov-status " + healthClass;

    const icon = $("#hosting-health-icon");
    if (icon) {
        const path = OVERVIEW_STATUS_ICONS[healthClass] || OVERVIEW_STATUS_ICONS.neutral;
        icon.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' + path + '"></path></svg>';
    }

    let title = healthLabel;
    let detail;
    if (alerts.length === 1) {
        title = alerts[0].title;
        detail = alerts[0].detail;
    } else if (alerts.length > 1) {
        title = alerts.length + " issues need attention";
        detail = "Review each issue below and open the affected server.";
    } else if (inProgress.length) {
        title = inProgress.length === 1 ? "1 server is being set up" : inProgress.length + " servers are being set up";
        detail = "This page updates automatically when they finish.";
    } else if (!bots.length && !servers.length) {
        detail = "Create your first server to get started.";
    } else {
        detail = runningCount + " of " + bots.length + (bots.length === 1 ? " server is running." : " servers are running.");
    }
    const titleTarget = $("#hosting-health-status");
    if (titleTarget) titleTarget.textContent = title;
    const detailTarget = $("#hosting-health-detail");
    if (detailTarget) detailTarget.textContent = detail;

    const actions = $("#hosting-health-actions");
    if (actions) {
        actions.innerHTML = alerts.length === 1 && alerts[0].serverId != null
            ? '<button type="button" class="ov-btn primary" data-server-overview="' + escapeHTML(alerts[0].serverId) + '">Open server</button>'
            : !bots.length && !servers.length
                ? '<button type="button" class="ov-btn primary" data-view="server-hosting">Create server</button>'
                : "";
    }

    const list = $("#hosting-health-alert-list");
    if (list) {
        const showList = alerts.length > 1;
        list.hidden = !showList;
        list.innerHTML = showList
            ? alerts.map(alert => '<div class="ov-alert ' + alert.type + '"><div><strong>' + escapeHTML(alert.title) + '</strong><p>' + escapeHTML(alert.detail) + '</p></div>' + (alert.serverId != null ? '<button type="button" class="ov-btn" data-server-overview="' + escapeHTML(alert.serverId) + '">Open</button>' : "") + '</div>').join("")
            : "";
    }
}

function renderKpiSparklines() {
    const draw = (id, field) => {
        const svg = $("#" + id);
        const line = svg && svg.querySelector("polyline");
        if (!line) return;
        const values = resourceHistory
            .map(point => (point[field] == null ? null : Number(point[field])))
            .filter(value => value != null && Number.isFinite(value))
            .slice(-36);
        if (values.length < 2) {
            line.setAttribute("points", "");
            return;
        }
        const min = Math.min(...values);
        const span = (Math.max(...values) - min) || 1;
        line.setAttribute("points", values.map((value, index) => {
            const x = (index / (values.length - 1)) * 120;
            const y = 32 - ((value - min) / span) * 28;
            return x.toFixed(1) + "," + y.toFixed(1);
        }).join(" "));
    };
    draw("kpi-cpu-spark", "cpu");
    draw("kpi-memory-spark", "memoryMB");
}

function setOverviewTab(id, { focus = false } = {}) {
    const tabs = Array.from(document.querySelectorAll("[data-ov-tab]"));
    if (!tabs.length) return;
    if (!tabs.some(tab => tab.dataset.ovTab === id)) id = "performance";
    for (const tab of tabs) {
        const selected = tab.dataset.ovTab === id;
        tab.setAttribute("aria-selected", String(selected));
        tab.tabIndex = selected ? 0 : -1;
        const pane = document.getElementById("ov-pane-" + tab.dataset.ovTab);
        if (pane) pane.hidden = !selected;
        if (selected && focus) tab.focus();
    }
    try { sessionStorage.setItem("nexhost_overview_tab", id); } catch { /* storage may be unavailable */ }
}

document.addEventListener("click", event => {
    const tab = event.target.closest("[data-ov-tab]");
    if (tab) setOverviewTab(tab.dataset.ovTab);
});

document.addEventListener("keydown", event => {
    const tab = event.target.closest?.("[data-ov-tab]");
    if (!tab || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const tabs = Array.from(document.querySelectorAll("[data-ov-tab]"));
    const current = tabs.indexOf(tab);
    const next = event.key === "Home" ? 0
        : event.key === "End" ? tabs.length - 1
            : (current + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
    event.preventDefault();
    setOverviewTab(tabs[next].dataset.ovTab, { focus: true });
});

try { setOverviewTab(sessionStorage.getItem("nexhost_overview_tab") || "performance"); } catch { /* storage may be unavailable */ }

function renderHostingHealth() {
    const root = $("#hosting-health-summary");
    if (!root) return;

    const running = resourceSnapshots.filter(item =>
        item.resource?.running === true
    );
    const cpuSamples = running
        .map(item => item.resource.cpuPercent)
        .filter(value => value != null && Number.isFinite(Number(value)) && Number(value) >= 0)
        .map(Number);
    const memorySamples = running
        .map(item => item.resource.memoryMB)
        .filter(value => value != null && Number.isFinite(Number(value)) && Number(value) >= 0)
        .map(Number);
    const averageCpu = cpuSamples.length
        ? cpuSamples.reduce((sum, value) => sum + value, 0) / cpuSamples.length
        : null;
    const totalMemory = memorySamples.length
        ? memorySamples.reduce((sum, value) => sum + value, 0)
        : null;

    const failedServers = servers.filter(server => server.status === "failed");
    const crashedBots = bots.filter(bot => ["crashed", "failed", "error"].includes(String(bot.status || "").toLowerCase()));
    const highCpuServers = resourceSnapshots.filter(item =>
        item.resource?.running === true &&
        Number.isFinite(Number(item.resource.cpuPercent)) &&
        Number(item.resource.cpuPercent) >= 85
    );
    const currentlyHighCpu = new Set(highCpuServers.map(item => String(item.bot.id)));
    for (const item of highCpuServers) {
        const id = String(item.bot.id);
        if (!highCpuAlertedBots.has(id)) {
            notify(`${item.bot.name} has high CPU usage (${Number(item.resource.cpuPercent).toFixed(1)}%).`, "error", "resource");
        }
    }
    highCpuAlertedBots = currentlyHighCpu;

    const inProgress = servers.filter(server =>
        ["queued", "provisioning", "installing"].includes(server.status)
    );
    const alerts = [
        ...failedServers.map(server => ({
            title: server.name + " needs attention",
            detail: server.failure_message || server.status_message || "The latest server operation failed.",
            type: "error",
            serverId: server.id
        })),
        ...crashedBots
            .filter(bot => !failedServers.some(server => server.id === bot.id))
            .map(bot => ({
                title: bot.name + " is not running normally",
                detail: "The application process reports a " + String(bot.status).toLowerCase() + " state.",
                type: "error",
                serverId: bot.id
            })),
        ...highCpuServers.map(item => ({
            title: item.bot.name + " has high CPU usage",
            detail: "CPU is currently " + Number(item.resource.cpuPercent).toFixed(1) + "%.",
            type: "warning",
            serverId: item.bot.id
        }))
    ];

    let healthLabel = "All systems normal";
    let healthClass = "healthy";
    if (!bots.length && !servers.length) {
        healthLabel = "No servers yet";
        healthClass = "neutral";
    } else if (alerts.length) {
        healthLabel = "Needs attention";
        healthClass = "attention";
    } else if (inProgress.length) {
        healthLabel = "Changes in progress";
        healthClass = "progress";
    }

    const setText = (selector, text) => {
        const element = $(selector);
        if (element) element.textContent = text;
    };
    setText("#health-running-count", String(running.length));
    setText("#health-cpu-average", averageCpu == null ? "—" : averageCpu.toFixed(1) + "%");
    setText("#health-memory-total", totalMemory == null
        ? "—"
        : totalMemory >= 1024
            ? (totalMemory / 1024).toFixed(2) + " GB"
            : Math.round(totalMemory) + " MB");
    setText("#health-alert-count", alerts.length + (alerts.length === 1 ? " alert" : " alerts"));

    renderOverviewStatus({ healthClass, healthLabel, alerts, inProgress, runningCount: running.length });

    const updated = $("#hosting-health-updated");
    if (updated) {
        if (!currentSettings.resources) {
            updated.textContent = "Live resource monitoring is disabled in Settings.";
        } else if (resourceSnapshotAt) {
            updated.textContent = "Resource sample updated " + resourceSnapshotAt.toLocaleTimeString();
        } else {
            updated.textContent = "Waiting for the first resource sample…";
        }
    }
}

function resourceCard(bot, resource) {
    const cpu = resource.cpuPercent == null ? null : Number(resource.cpuPercent);
    const memory = resource.memoryMB == null ? null : Number(resource.memoryMB);
    const running = resource.running === true;
    const cpuKnown = cpu != null && Number.isFinite(cpu);
    const cpuWidth = cpuKnown ? Math.min(100, Math.max(0, cpu)) : 0;
    const tone = !running ? "idle" : cpuWidth >= 85 ? "high" : cpuWidth >= 60 ? "mid" : "ok";
    const cpuText = !running ? "--" : cpuKnown ? cpu.toFixed(1) + "%" : "Sampling…";
    const memoryText = !running || memory == null || !Number.isFinite(memory)
        ? "--"
        : memory >= 1024 ? (memory / 1024).toFixed(2) + " GB" : Math.round(memory) + " MB";
    const id = escapeHTML(bot.id);

    return `
        <article class="resource-card ov-res ${tone}">
            <div class="ov-res-head">
                <span class="ov-res-dot" aria-hidden="true"></span>
                <h3>${escapeHTML(bot.name)}</h3>
                ${statusBadge(resource.status)}
            </div>
            <div class="ov-res-metric">
                <div class="resource-metric-header"><span>CPU</span><strong>${escapeHTML(cpuText)}</strong></div>
                <div class="resource-bar" role="progressbar" aria-label="${escapeHTML(bot.name)} CPU usage" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(cpuWidth)}">
                    <div class="resource-bar-fill" style="width:${cpuWidth}%"></div>
                </div>
            </div>
            <div class="ov-res-facts">
                <div><span>Memory</span><strong>${escapeHTML(memoryText)}</strong></div>
                <div><span>Uptime</span><strong>${running ? formatUptime(resource.uptimeSeconds) : "--"}</strong></div>
                <div><span>PID</span><strong>${running ? escapeHTML(resource.pid) : "--"}</strong></div>
            </div>
            <div class="ov-res-actions">
                <button type="button" class="small-btn" data-server-console="${id}">Console</button>
                <button type="button" class="small-btn" data-server-overview="${id}">Manage</button>
            </div>
        </article>
    `;
}

let resourceRequestRunning = false;

async function loadResources() {
    const target = $("#resource-grid");

    if (
        !target ||
        !currentSettings.resources ||
        resourceRequestRunning
    ) return;

    if (!bots.length) {
        target.innerHTML = emptyStateMarkup("server", "No servers to monitor yet", "Live CPU and memory readings appear here once a server is running.", "Create a server", "server-hosting");
        return;
    }
    if (!resourceSnapshots.length) target.innerHTML = skeletonCards(Math.min(3, bots.length));

    resourceRequestRunning = true;

    try {
        const results = await Promise.all(
            bots.map(async bot => {
                try {
                    const result = await api(
                        `/bots/${encodeURIComponent(bot.id)}/resources`
                    );
                    return { bot, resource: result.resources, html: resourceCard(bot, result.resources) };
                } catch (error) {
                    return {
                        bot,
                        resource: null,
                        html: `
                            <article class="resource-card">
                                <h3>${escapeHTML(bot.name)}</h3>
                                <p class="error-text">${escapeHTML(error.message)}</p>
                            </article>
                        `
                    };
                }
            })
        );

        resourceSnapshots = results;
        resourceSnapshotAt = new Date();
        recordResourceHistory();
        target.innerHTML = results.map(item => item.html).join("");
        renderHostingHealth();
        renderResourceHistory();
    } finally {
        resourceRequestRunning = false;
    }
}


function serverStatusLabel(status) {
    return String(status || "queued").replaceAll("_", " ");
}

function renderServers() {
    const target = $("#server-list");
    if (!target) return;
    if (!servers.length) {
        target.innerHTML = '<div class="empty-state">No servers yet. Create your first server to get started.</div>';
        return;
    }
    target.innerHTML = servers.map(server => {
        const status = String(server.status || "queued");
        const cpu = server.cpu_limit ?? server.cpu_limit_cores ?? server.cpu;
        const memory = server.memory_limit_mb ?? server.memory_mb ?? server.memory;
        const storage = server.storage_limit_bytes ?? server.storage_bytes;
        const capacity = [
            cpu != null ? String(cpu) + " vCPU" : null,
            memory != null ? (Number(memory) >= 1024 ? (Number(memory) / 1024).toFixed(1) + " GB RAM" : String(memory) + " MB RAM") : null,
            storage != null ? formatUsageBytes(storage) + " storage" : null
        ].filter(Boolean);
        const runtime = server.runtime === "python" ? "Python" : "Node.js";
        const busy = ["queued", "provisioning", "installing"].includes(status);
        return `
            <article class="server-card server-card-compact" data-server-card="${escapeHTML(server.id)}"
                role="button" tabindex="0" aria-label="Open ${escapeHTML(server.name)} server workspace">
                <div class="server-card-header">
                    <div class="server-card-identity">
                        <h3>${escapeHTML(server.name)}</h3>
                        <div class="server-card-meta"><span>${runtime}</span>${capacity.length ? '<span aria-hidden="true">·</span><span>' + escapeHTML(capacity.join(' · ')) + '</span>' : ''}</div>
                    </div>
                    <span class="server-status ${escapeHTML(status)}">${escapeHTML(serverStatusLabel(status))}</span>
                </div>
                ${busy ? '<p class="server-card-progress-note">Server setup is in progress…</p>' : ''}
                ${status === "failed" && server.failure_message ? '<p class="server-card-progress-note error-text">' + escapeHTML(server.failure_message) + '</p>' : ''}
                <span class="server-card-open-hint">Open server <span aria-hidden="true">→</span></span>
            </article>
        `;
    }).join("");
}

function activityTimestamp(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "Time unavailable";
    return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date);
}

function activitySymbol(eventType, severity) {
    const symbols = {
        server_created: "+", server_ready: "✓", source_github: "⑂",
        source_zip: "⇧", source_imported: "✓", provisioning_failed: "!",
        server_started: "▶", server_start_failed: "!", server_crashed: "!",
        server_stopped: "■", server_restarted: "↻", server_retry: "↻",
        server_renamed: "✎", server_deleted: "×", server_redeploy: "↻"
    };
    return symbols[eventType] || (severity === "error" ? "!" : "•");
}

let activityEvents = [];
let activityLoading = false;

function renderActivity() {
    const target = $("#server-activity-list");
    if (!target) return;
    const queryText = ($("#activity-search")?.value || "").trim().toLowerCase();
    const serverFilter = $("#activity-server-filter")?.value || "all";
    const severityFilter = $("#activity-severity-filter")?.value || "all";
    const events = activityEvents.filter(item => {
        if (serverFilter !== "all" && String(item.server_id || "") !== serverFilter) return false;
        if (severityFilter !== "all" && item.severity !== severityFilter) return false;
        if (queryText) {
            const haystack = [item.title, item.description, item.server_name, item.event_type].join(" ").toLowerCase();
            if (!haystack.includes(queryText)) return false;
        }
        return true;
    });
    const count = $("#activity-result-count");
    if (count) count.textContent = events.length + " of " + activityEvents.length + " events";
    if (!activityEvents.length) {
        target.innerHTML = emptyStateMarkup("activity", "No activity yet", "Events appear here when you create, start, stop or deploy a server.", "Create a server", "server-hosting");
        return;
    }
    if (!events.length) {
        target.innerHTML = '<div class="activity-empty"><span aria-hidden="true">◷</span><strong>No matching activity</strong><p class="muted">Change the filters or search terms to see other events.</p></div>';
        return;
    }
    target.innerHTML = events.map(item => {
        const severity = ["success", "warning", "error"].includes(item.severity) ? item.severity : "info";
        const date = new Date(item.created_at);
        const exactTime = Number.isNaN(date.getTime()) ? "Time unavailable" : date.toLocaleString();
        return '<article class="activity-item">' +
            '<span class="activity-marker ' + severity + '" aria-hidden="true">' + escapeHTML(activitySymbol(item.event_type, severity)) + '</span>' +
            '<div class="activity-copy"><div class="activity-title-row"><strong>' + escapeHTML(item.title) + '</strong><time datetime="' + escapeHTML(item.created_at) + '" title="' + escapeHTML(exactTime) + '">' + escapeHTML(activityTimestamp(item.created_at)) + '</time></div>' +
            '<span class="activity-server">' + escapeHTML(item.server_name) + '</span>' +
            (item.description ? '<p>' + escapeHTML(item.description) + '</p>' : '') +
            '<span class="activity-severity ' + severity + '">' + escapeHTML(severity) + '</span>' +
            '</div></article>';
    }).join("");
}

async function loadActivity() {
    const target = $("#server-activity-list");
    if (!target || activityLoading) return;
    activityLoading = true;
    if (!activityEvents.length) target.innerHTML = skeletonRows(4);
    try {
        const limit = $("#activity-limit")?.value || "50";
        const result = await api("/servers/activity?limit=" + encodeURIComponent(limit));
        activityEvents = result.events || [];
        const serverSelect = $("#activity-server-filter");
        if (serverSelect) {
            const selected = serverSelect.value || "all";
            const unique = new Map();
            activityEvents.forEach(item => { if (item.server_id) unique.set(String(item.server_id), String(item.server_name || "Server")); });
            serverSelect.innerHTML = '<option value="all">All servers</option>' + Array.from(unique.entries()).map(([id, name]) => '<option value="' + escapeHTML(id) + '">' + escapeHTML(name) + '</option>').join("");
            serverSelect.value = unique.has(selected) ? selected : "all";
        }
        renderActivity();
    } catch (error) {
        target.innerHTML = '<div class="activity-empty"><strong>Activity is temporarily unavailable</strong><p class="muted">' + escapeHTML(error.message) + '</p><button type="button" class="text-btn" id="retry-activity-btn">Try again</button></div>';
    } finally {
        activityLoading = false;
    }
}
let uptimeRequestRunning = false;
let uptimeLastRequestedAt = 0;
let uptimeRange = "30d";

function formatUptimeDuration(seconds) {
    const value = Math.max(0, Number(seconds) || 0);
    const days = Math.floor(value / 86400);
    const hours = Math.floor((value % 86400) / 3600);
    const minutes = Math.floor((value % 3600) / 60);
    if (days) return days + "d " + hours + "h";
    if (hours) return hours + "h " + minutes + "m";
    return minutes + "m";
}

function formatUptimeDate(value) {
    if (!value) return "Not recorded yet";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "Unknown time" : date.toLocaleString();
}

function uptimeBarsMarkup(data, serverId) {
    const hourly = data.bucket === "hour";
    const count = hourly ? 24 : data.range === "7d" ? 7 : 30;
    const step = hourly ? 3600000 : 86400000;
    const now = new Date();
    const end = hourly
        ? new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours())
        : new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const byKey = new Map();
    for (const row of data.history || []) {
        if (String(row.server_id) !== String(serverId)) continue;
        const at = new Date(row.bucket);
        if (Number.isNaN(at.getTime())) continue;
        const local = hourly
            ? new Date(at.getFullYear(), at.getMonth(), at.getDate(), at.getHours())
            : new Date(at.getFullYear(), at.getMonth(), at.getDate());
        byKey.set(local.getTime(), row);
    }
    let bars = "";
    for (let i = count - 1; i >= 0; i--) {
        const day = new Date(end.getTime() - i * step);
        const row = byKey.get(day.getTime());
        const observed = row ? Number(row.observed) || 0 : 0;
        const pct = observed ? (Number(row.up) / observed) * 100 : null;
        const state = pct == null ? "none" : pct >= 99.5 ? "up" : pct >= 90 ? "warn" : "down";
        const label = (hourly ? day.toLocaleString([], { month: "short", day: "numeric", hour: "numeric" }) : day.toLocaleDateString([], { month: "short", day: "numeric" })) +
            (pct == null ? ": no data" : ": " + pct.toFixed(1) + "% up");
        bars += '<span class="uptime-bar ' + state + '" title="' + escapeHTML(label) + '"></span>';
    }
    return '<div class="uptime-bars" role="img" aria-label="' + escapeHTML("Uptime for the last " + (hourly ? "24 hours" : count + " days") + ", one bar per " + (hourly ? "hour" : "day")) + '">' + bars + '</div>' +
        '<div class="uptime-bars-legend"><span>' + (hourly ? "24h ago" : count + " days ago") + '</span><span>Now</span></div>';
}

function renderServerUptime(data) {
    const list = $("#server-uptime-list");
    const incidentList = $("#server-uptime-incidents");
    if (!list || !incidentList) return;
    const items = data.servers || [];
    if (!items.length) {
        list.innerHTML = emptyStateMarkup("chart", "No uptime to track yet", "Create a server and we will record its availability every minute.", "Create a server", "server-hosting");
    } else {
        list.innerHTML = items.map(server => {
            const state = ["up", "down", "paused"].includes(server.current_state) ? server.current_state : "unknown";
            const percent = server.uptime_percent == null ? null : Math.max(0, Math.min(100, Number(server.uptime_percent)));
            const uptimeText = percent == null ? "Collecting data" : percent.toFixed(2) + "%";
            const openSince = server.open_incident_started_at
                ? '<span class="uptime-open-incident">Incident since ' + escapeHTML(formatUptimeDate(server.open_incident_started_at)) + '</span>'
                : "";
            return '<article class="server-uptime-card">' +
                '<div class="server-uptime-card-top"><div><strong>' + escapeHTML(server.name) + '</strong>' +
                '<small>Last check: ' + escapeHTML(formatUptimeDate(server.last_checked_at)) + '</small></div>' +
                '<span class="uptime-state ' + state + '">' + (state === "up" ? "● Online" : state === "down" ? "● Down" : state === "paused" ? "Ⅱ Paused" : "◷ Waiting") + '</span></div>' +
                '<div class="server-uptime-stats"><div><span>Observed uptime</span><strong>' + uptimeText + '</strong></div>' +
                '<div><span>Incidents</span><strong>' + Number(server.incident_count || 0) + '</strong></div>' +
                '<div><span>Checks</span><strong>' + Number(server.observed_checks || 0).toLocaleString() + '</strong></div></div>' +
                uptimeBarsMarkup(data, server.id) +
                openSince + '</article>';
        }).join("");
    }
    const incidents = data.incidents || [];
    incidentList.innerHTML = incidents.length ? incidents.map(incident => {
        const open = !incident.resolved_at;
        const seconds = open
            ? Math.max(0, Math.floor((Date.now() - new Date(incident.started_at).getTime()) / 1000))
            : Number(incident.duration_seconds || 0);
        return '<article class="uptime-incident ' + (open ? "open" : "resolved") + '">' +
            '<span class="uptime-incident-marker" aria-hidden="true"></span>' +
            '<div class="uptime-incident-copy"><strong>' + escapeHTML(incident.server_name) + (open ? " · Ongoing incident" : " · Resolved") + '</strong>' +
            '<small>Started ' + escapeHTML(formatUptimeDate(incident.started_at)) +
            (incident.resolved_at ? ' · Resolved ' + escapeHTML(formatUptimeDate(incident.resolved_at)) : "") + '</small>' +
            (incident.resolution ? '<small>' + escapeHTML(incident.resolution) + '</small>' : "") +
            '</div><span class="uptime-incident-duration">' + formatUptimeDuration(seconds) + '</span></article>';
    }).join("") : '<p class="muted">No incidents recorded in the monitor yet.</p>';
}

async function loadServerUptime(force = false) {
    if (uptimeRequestRunning || !token || $("#dashboard").classList.contains("hidden")) return;
    if (!force && Date.now() - uptimeLastRequestedAt < 60000) return;
    uptimeRequestRunning = true;
    uptimeLastRequestedAt = Date.now();
    try {
        const result = await api("/servers/uptime?range=" + encodeURIComponent(uptimeRange));
        renderServerUptime(result);
    } catch (error) {
        const target = $("#server-uptime-list");
        if (target) target.innerHTML = '<p class="muted">Uptime data is temporarily unavailable: ' + escapeHTML(error.message) + '</p>';
    } finally {
        uptimeRequestRunning = false;
    }
}

$("#uptime-range")?.addEventListener("change", event => {
    uptimeRange = ["24h", "7d", "30d"].includes(event.target.value) ? event.target.value : "30d";
    uptimeLastRequestedAt = 0;
    loadServerUptime(true);
});

async function loadServers() {
    try {
        const result = await api("/servers");
        const previous = new Map(servers.map(server => [server.id, server.status]));
        servers = result.servers || [];
        renderServers();
        renderHostingHealth();
        loadActivity().catch(error => console.error("[ACTIVITY]", error));
        for (const server of servers) {
            const previousStatus = previous.get(server.id);
            if (server.status === "awaiting_source" &&
                ["queued", "provisioning", "installing"].includes(previousStatus)) {
                notify(`Server installation for ${server.name} is complete. You can now clone a repository or upload application files.`, "success", "server");
            } else if (server.status === "stopped" &&
                ["queued", "provisioning", "installing"].includes(previousStatus)) {
                notify(`Source import for ${server.name} is complete. The server is stopped; press Start when ready.`, "success", "server");
            } else if (server.status === "failed" &&
                ["queued", "provisioning", "installing"].includes(previousStatus)) {
                notify(server.failure_message || `The operation for ${server.name} failed.`, "error", "server");
            } else if (server.status === "ready" && previousStatus &&
                !["ready", "running", "stopped"].includes(previousStatus)) {
                notify(`Your server ${server.name} is ready for use.`, "success", "server");
            }
        }
    } catch (error) {
        const target = $("#server-list");
        if (target && !servers.length) {
            target.innerHTML = `<p class="muted">${escapeHTML(error.message)}</p>`;
        }
    }
}



async function deleteServer(serverId) {
    if (!confirm("Delete this server and its stored files? This cannot be undone.")) return;
    try {
        const result = await api("/servers/" + encodeURIComponent(serverId), { method: "DELETE" });
        notify(result.message || "Server deleted.");
        await loadServers();
    } catch (error) {
        notify(error.message);
    }
}

async function redeployLatest(serverId, button) {
    if (!serverId) return;
    const bot = bots.find(item => item.id === serverId);
    if (!bot || bot.source_type !== "github") {
        notify("No GitHub source is connected to this server.");
        return;
    }
    const branch = bot.source_branch || bot.last_git_branch || "main";
    if (button) {
        button.disabled = true;
        button.textContent = "Checking GitHub…";
    }
    try {
        const preview = await api("/servers/" + encodeURIComponent(serverId) + "/redeploy-preview");
        const commit = preview.commit || {};
        const shortSha = String(commit.commitSha || "").slice(0, 7);
        const details = [
            `Branch: ${commit.branch || branch}`,
            `Commit: ${shortSha || "Unavailable"}`,
            commit.commitMessage ? `Message: ${commit.commitMessage}` : "",
            commit.author ? `Author: ${commit.author}` : ""
        ].filter(Boolean).join("\n");
        if (!confirm(`Redeploy this GitHub commit?\n\n${details}\n\nThe server must be stopped. Its current application files will be replaced.`)) return;
        if (button) button.textContent = "Queueing redeploy…";
        const result = await api("/servers/" + encodeURIComponent(serverId) + "/redeploy", {
            method: "POST"
        });
        notify(result.message || `Redeployment queued for commit ${shortSha}.`, "success", "deployment");
        await Promise.all([loadBots(), loadServers()]);
    } catch (error) {
        notify(error.message || "Unable to redeploy the latest GitHub commit.");
    } finally {
        if (button) {
            button.disabled = false;
            button.textContent = "↻ Redeploy latest";
        }
    }
}

async function retryServerInstallation(serverId) {
    try {
        const result = await api("/servers/" + encodeURIComponent(serverId) + "/retry", { method: "POST" });
        notify(result.message || "Installation retry queued.");
        await loadServers();
    } catch (error) {
        notify(error.message);
    }
}

async function createUploadArchive(fileList, archiveName = "application-source.zip") {
    const files = Array.from(fileList || []);
    if (!files.length) throw new Error("Select at least one file to upload.");
    if (files.length > 500) throw new Error("Select no more than 500 files at a time.");

    const MAX_TOTAL = 100 * 1024 * 1024;
    const MAX_ARCHIVE = 25 * 1024 * 1024;
    const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
    if (totalBytes > MAX_TOTAL) throw new Error("Selected files exceed the 100 MB total limit.");

    const crcTable = createUploadArchive.crcTable || (createUploadArchive.crcTable = (() => {
        const table = new Uint32Array(256);
        for (let n = 0; n < 256; n++) {
            let c = n;
            for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
            table[n] = c >>> 0;
        }
        return table;
    })());

    const crc32 = bytes => {
        let crc = 0xFFFFFFFF;
        for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xFF] ^ (crc >>> 8);
        return (crc ^ 0xFFFFFFFF) >>> 0;
    };
    const encoder = new TextEncoder();
    const parts = [];
    const central = [];
    let offset = 0;
    const now = new Date();
    const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2);
    const dosDate = ((Math.max(1980, now.getFullYear()) - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();

    for (const file of files) {
        const relativeName = file.webkitRelativePath || file.name;
        const safeName = relativeName.replace(/\\/g, "/").replace(/^\/+/, "");
        const segments = safeName.split("/");
        if (!safeName || segments.some(part => !part || part === "." || part === "..")) {
            throw new Error("A selected file has an unsafe path.");
        }
        const nameBytes = encoder.encode(safeName);
        if (nameBytes.length > 65535) throw new Error("A selected file path is too long.");
        const data = new Uint8Array(await file.arrayBuffer());
        const crc = crc32(data);

        const local = new Uint8Array(30 + nameBytes.length);
        const lv = new DataView(local.buffer);
        lv.setUint32(0, 0x04034B50, true);
        lv.setUint16(4, 20, true);
        lv.setUint16(6, 0x0800, true);
        lv.setUint16(8, 0, true);
        lv.setUint16(10, dosTime, true);
        lv.setUint16(12, dosDate, true);
        lv.setUint32(14, crc, true);
        lv.setUint32(18, data.length, true);
        lv.setUint32(22, data.length, true);
        lv.setUint16(26, nameBytes.length, true);
        lv.setUint16(28, 0, true);
        local.set(nameBytes, 30);
        parts.push(local, data);

        const directory = new Uint8Array(46 + nameBytes.length);
        const dv = new DataView(directory.buffer);
        dv.setUint32(0, 0x02014B50, true);
        dv.setUint16(4, 20, true);
        dv.setUint16(6, 20, true);
        dv.setUint16(8, 0x0800, true);
        dv.setUint16(10, 0, true);
        dv.setUint16(12, dosTime, true);
        dv.setUint16(14, dosDate, true);
        dv.setUint32(16, crc, true);
        dv.setUint32(20, data.length, true);
        dv.setUint32(24, data.length, true);
        dv.setUint16(28, nameBytes.length, true);
        dv.setUint16(30, 0, true);
        dv.setUint16(32, 0, true);
        dv.setUint16(34, 0, true);
        dv.setUint16(36, 0, true);
        dv.setUint32(38, 0, true);
        dv.setUint32(42, offset, true);
        directory.set(nameBytes, 46);
        central.push(directory);
        offset += local.length + data.length;
    }

    const centralSize = central.reduce((sum, item) => sum + item.length, 0);
    const end = new Uint8Array(22);
    const ev = new DataView(end.buffer);
    ev.setUint32(0, 0x06054B50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, files.length, true);
    ev.setUint16(10, files.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);
    const archive = new Blob([...parts, ...central, end], { type: "application/zip" });
    if (archive.size > MAX_ARCHIVE) {
        throw new Error("The generated upload archive exceeds the 25 MB server limit. Select fewer or smaller files.");
    }
    return new File([archive], archiveName, { type: "application/zip" });
}

async function uploadServerSource(serverId, selectedFiles) {
    if (!selectedFiles || !selectedFiles.length) return;
    let file;
    try {
        file = await createUploadArchive(selectedFiles, "server-source.zip");
    } catch (error) {
        notify(error.message);
        return;
    }
    const server = servers.find(item => item.id === serverId);
    if (server) {
        server.status = "provisioning";
        server.progress = 0;
        server.status_message = "Preparing application files";
        renderServers();
    }
    try {
        const form = new FormData();
        form.append("file", file);
        const result = await new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            xhr.open("POST", `${API}/servers/${encodeURIComponent(serverId)}/source`);
            if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);
            xhr.timeout = 120000;
            xhr.upload.addEventListener("progress", event => {
                if (!event.lengthComputable || !server) return;
                server.status = "provisioning";
                server.source_type = "zip";
                server.progress = Math.min(8, Math.round((event.loaded / event.total) * 8));
                server.status_message = `Uploading application files (${Math.round((event.loaded / event.total) * 100)}%)`;
                renderServers();
            });
            xhr.addEventListener("load", () => {
                let data = {};
                try { data = JSON.parse(xhr.responseText || "{}"); } catch {}
                if (xhr.status < 200 || xhr.status >= 300 || data.success === false) {
                    reject(new Error(data.message || `Upload failed (${xhr.status})`));
                } else {
                    resolve(data);
                }
            });
            xhr.addEventListener("error", () => reject(new Error("Network error while uploading ZIP archive.")));
            xhr.addEventListener("timeout", () => reject(new Error("ZIP upload timed out. Try a smaller archive or a more stable connection.")));
            xhr.send(form);
        });
        notify(result.message || "Application files received. Import is queued; the server will remain stopped until you press Start.");
        await loadServers();
    } catch (error) {
        notify(error.message);
        await loadServers();
    }
}

async function runServerAction(serverId, action) {
    try {
        const result = await api(`/servers/${encodeURIComponent(serverId)}/${action}`, {
            method: "POST"
        });
        notify(result.message || `Server ${action} completed.`);
        await Promise.all([loadServers(), loadBots()]);
    } catch (error) {
        notify(error.message);
        await loadServers();
    }
}

async function createServer(event) {
    event.preventDefault();
    const button = $("#create-server-form button[type='submit']");
    button.disabled = true;
    button.textContent = "Creating server…";
    try {
        const payload = {
            name: $("#server-name").value.trim(),
            applicationType: $("#server-type").value,
            runtime: $("#server-runtime").value
        };
        const result = await api("/servers", {
            method: "POST",
            body: JSON.stringify(payload)
        });
        $("#create-server-form").reset();
        $("#server-modal").classList.add("hidden");
        notify(result.message || "Server installation has started. A confirmation email will be sent when it is complete.");
        await loadServers();
        switchView("bots");
    } catch (error) {
        const freePlanLimitReached = error.status === 403 &&
            /Free plan servers are finished/i.test(error.message || "");

        if (freePlanLimitReached) {
            $("#server-modal").classList.add("hidden");
            switchView("server-hosting");
            notifyPersistent("Your Free Testing server allowance is used. Choose Premium Starter below to create another server. " + error.message);
        } else {
            notify(error.message, "error");
        }
        await loadServers();
    } finally {
        button.disabled = false;
        button.textContent = "Create Server";
    }
}

async function connectGitHubSource(event) {
    event.preventDefault();
    const button = $("#connect-github-form button[type='submit']");
    const serverId = $("#connect-github-server-id").value;
    button.disabled = true;
    button.textContent = "Connecting…";
    try {
        const result = await api("/servers/" + encodeURIComponent(serverId) + "/source/github", {
            method: "POST",
            body: JSON.stringify({
                sourceUrl: $("#connect-github-url").value.trim(),
                sourceBranch: $("#connect-github-branch").value.trim() || "main",
                sourceToken: $("#connect-github-token").value
            })
        });
        $("#connect-github-form").reset();
        $("#connect-github-token").value = "";
        $("#server-source-modal").classList.add("hidden");
        notify(result.message || "Repository clone queued. The server will stay stopped until you press Start.");
        await loadServers();
    } catch (error) {
        notify(error.message);
    } finally {
        button.disabled = false;
        button.textContent = "Clone Repository";
    }
}

async function createBot(event) {
    event.preventDefault();

    const name = $("#bot-name").value.trim();
    const entryFile = $("#bot-entry").value.trim();

    try {
        await api("/bots", {
            method: "POST",
            body: JSON.stringify({ name, entryFile, runtime: "node" })
        });

        $("#create-bot-form").reset();
        $("#bot-modal").classList.add("hidden");
        notify("Bot created successfully.");
        await loadBots();
        switchView("bots");
    } catch (error) {
        notify(error.message);
    }
}

function updateConsoleProcessControls(status, busyAction = null) {
    const controls = document.querySelectorAll("#details-modal .console-process-controls [data-action]");
    const normalized = String(status || "").toLowerCase();
    const running = ["running", "online"].includes(normalized);
    const transitioning = ["starting", "restarting", "stopping", "provisioning", "installing"].includes(normalized);

    controls.forEach(button => {
        const action = button.dataset.action;
        const isBusy = Boolean(busyAction);
        button.disabled = isBusy || transitioning ||
            (action === "start" && running) ||
            (["stop", "restart"].includes(action) && !running);

        button.setAttribute("aria-disabled", String(button.disabled));
        button.title = action === "start"
            ? (running ? "The server is already running" : "Start the stopped server")
            : action === "stop"
                ? (running ? "Stop the running server" : "The server is not running")
                : (running ? "Restart the running server" : "Start the server first");

        if (busyAction === action) {
            button.dataset.originalLabel ||= button.textContent;
            button.textContent = action === "start" ? "Starting…" :
                action === "stop" ? "Stopping…" : "Restarting…";
        } else if (button.dataset.originalLabel) {
            button.textContent = button.dataset.originalLabel;
            delete button.dataset.originalLabel;
        }
    });
}

async function processAction(id, action) {
    if (!id || !["start", "stop", "restart"].includes(action)) return;
    if (processAction.running) {
        notify("A server operation is already being handled. Please wait.");
        return;
    }

    processAction.running = true;
    processAction.botId = id;
    processAction.action = action;
    const transitional = action === "start" ? "STARTING" : action === "stop" ? "STOPPING" : "RESTARTING";
    const statusElement = $("#console-process-status");
    if (statusElement) {
        statusElement.textContent = "● " + transitional;
        statusElement.classList.remove("online");
        statusElement.classList.add("offline");
    }
    updateConsoleProcessControls(transitional, action);

    try {
        const result = await api(`/bots/${encodeURIComponent(id)}/${action}`, {
            method: "POST"
        });
        notify(result.message || `${action[0].toUpperCase() + action.slice(1)} request accepted.`);

        // Lifecycle endpoints acknowledge immediately. Poll the lightweight status
        // endpoint while the operation runs; never keep the user waiting on a long
        // dependency installation HTTP request.
        const deadline = Date.now() + 5 * 60 * 1000;
        let finalStatus = transitional.toLowerCase();
        while (Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 900));
            const statusResult = await api(`/bots/${encodeURIComponent(id)}/status`);
            finalStatus = String(statusResult.process?.status || "unknown").toLowerCase();

            if (activeBotId === id && !$("#details-modal").classList.contains("hidden")) {
                await loadBotLogs();
                const current = $("#console-process-status");
                if (current) {
                    current.textContent = "● " + finalStatus.toUpperCase();
                    current.classList.toggle("online", finalStatus === "running");
                    current.classList.toggle("offline", finalStatus !== "running");
                }
                const stillTransitioning = ["starting", "restarting", "stopping"].includes(finalStatus);
                updateConsoleProcessControls(finalStatus, stillTransitioning ? action : null);
            }

            if (!["starting", "restarting", "stopping"].includes(finalStatus)) break;
        }

        if (["starting", "restarting", "stopping"].includes(finalStatus)) {
            notify("The operation is still running. You can keep using the console; status will continue updating.");
        } else if (finalStatus === "running" && action !== "stop") {
            notify("Server is running.");
        } else if (finalStatus === "stopped" && action === "stop") {
            notify("Server stopped.");
        } else if (finalStatus === "unavailable") {
            notify("Application execution is disabled locally. Your server files remain available; Docker on an isolated Linux host is required to run applications.", "info", "server");
        } else if (["crashed", "failed", "unknown"].includes(finalStatus)) {
            notify("Server operation did not complete successfully. Check the console logs.", "error", "server");
        }

        await loadBots();
        if (activeBotId === id && !$("#details-modal").classList.contains("hidden")) {
            await Promise.all([loadBotLogs(), loadBotConsoleResources()]);
        }
    } catch (error) {
        notify(error.message || `Unable to ${action} server.`);
        if (activeBotId === id && !$("#details-modal").classList.contains("hidden")) {
            await loadBotConsoleResources();
        }
    } finally {
        if (processAction.botId === id) {
            processAction.running = false;
            processAction.botId = null;
            processAction.action = null;
        }
        if (activeBotId === id && !$("#details-modal").classList.contains("hidden")) {
            await loadBotConsoleResources();
        }
    }
}

async function deleteBot(id) {
    if (!confirm("Delete this bot and its deployment history?")) return;

    try {
        await api(`/bots/${encodeURIComponent(id)}`, {
            method: "DELETE"
        });

        notify("Bot deleted.");
        await loadBots();
    } catch (error) {
        notify(error.message);
    }
}

let uploadInProgress = false;

function showUploadProgress(file, percent, status, phase = "uploading", loaded = 0) {
    let panel = document.getElementById("upload-progress-panel");

    if (!panel) {
        panel = document.createElement("div");
        panel.id = "upload-progress-panel";
        panel.className = "upload-progress-panel";
        document.body.appendChild(panel);
    }

    const formatSize = bytes => `${(bytes / 1048576).toFixed(2)} MB`;
    const processing = phase === "processing";
    const successful = phase === "success";
    const failed = phase === "failed";

    const displayPercent = successful ? 100 : Math.min(99, Math.max(0, percent || 0));

    panel.innerHTML = `
        <div class="upload-progress-header">
            <strong>${successful ? "Deployment complete" : failed ? "Upload failed" : "Uploading deployment"}</strong>
            <button type="button" id="close-upload-progress"
                aria-label="Close upload status">×</button>
        </div>

        <div class="upload-progress-filename">${escapeHTML(file.name)}</div>

        <div class="upload-progress-track ${processing ? "processing" : ""} ${failed ? "failed" : ""}">
            <div class="upload-progress-fill"
                style="width:${processing ? 35 : displayPercent}%"></div>
        </div>

        <div class="upload-progress-info">
            <span>${escapeHTML(status)}</span>
            <strong>${processing ? "..." : successful ? "100%" : failed ? "Failed" : `${displayPercent}%`}</strong>
        </div>

        <div class="upload-progress-size">
            ${formatSize(loaded)} / ${formatSize(file.size)}
        </div>
    `;

    panel.classList.add("visible");

    document.getElementById("close-upload-progress")
        .addEventListener("click", () => {
            if (!uploadInProgress) panel.remove();
            else notify("Please wait until the upload finishes.");
        });
}

async function uploadBot(id, selectedFiles) {
    if (!selectedFiles || !selectedFiles.length || uploadInProgress) return;
    let file;
    try {
        file = await createUploadArchive(selectedFiles, "bot-source.zip");
        if (file.size > 20 * 1024 * 1024) {
            throw new Error("The generated upload archive exceeds the 20 MB bot upload limit.");
        }
    } catch (error) {
        notify(error.message);
        return;
    }

    const form = new FormData();
    form.append("file", file);

    uploadInProgress = true;

    const xhr = new XMLHttpRequest();
    let uploadedBytes = 0;

    showUploadProgress(file, 0, "Preparing upload...", "uploading", 0);

    xhr.open("POST", `${API}/bots/${encodeURIComponent(id)}/upload`);

    if (token) {
        xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    }

    xhr.upload.addEventListener("progress", event => {
        if (!event.lengthComputable) return;

        uploadedBytes = event.loaded;

        if (event.loaded >= event.total) {
            showUploadProgress(
                file, 99,
                "Upload received. Server is processing the archive...",
                "processing", uploadedBytes
            );
            return;
        }

        const percent = event.total
            ? event.loaded / event.total * 100
            : 0;

        showUploadProgress(
            file, percent,
            "Transferring ZIP archive...",
            "uploading", uploadedBytes
        );
    });

    xhr.addEventListener("load", async () => {
        let result;

        try {
            result = JSON.parse(xhr.responseText || "{}");
        } catch {
            result = {};
        }

        if (xhr.status < 200 || xhr.status >= 300 || result.success === false) {
            uploadInProgress = false;

            const message = result.message || `Upload failed (${xhr.status}).`;

            showUploadProgress(file, 0, message, "failed", uploadedBytes);
            notify(message);
            return;
        }

        if (!result.deployment) {
            uploadInProgress = false;

            showUploadProgress(
                file, 0,
                "Server response did not include deployment confirmation.",
                "failed", uploadedBytes
            );

            notify("Deployment confirmation missing from server response.");
            return;
        }

        showUploadProgress(
            file, 100,
            "Server confirmed deployment successfully!",
            "success", file.size
        );

        notify(`Deployment version ${result.deployment.version} uploaded successfully.`, "success", "deployment");

        try {
            await loadBots();
        } catch (error) {
            console.error("[UPLOAD REFRESH]", error);
        }

        uploadInProgress = false;

        setTimeout(() => {
            document.getElementById("upload-progress-panel")?.remove();
        }, 5000);
    });

    xhr.addEventListener("error", () => {
        uploadInProgress = false;

        showUploadProgress(
            file, 0,
            "Network error. Upload could not be completed.",
            "failed", uploadedBytes
        );

        notify("Network error during upload. Check your connection.");
    });

    xhr.addEventListener("abort", () => {
        uploadInProgress = false;

        showUploadProgress(
            file, 0, "Upload cancelled.", "failed", uploadedBytes
        );

        notify("Upload cancelled.");
    });

    xhr.addEventListener("timeout", () => {
        uploadInProgress = false;

        showUploadProgress(
            file, 0, "Upload timed out.", "failed", uploadedBytes
        );

        notify("Upload timed out. Please try again.");
    });

    xhr.timeout = 180000;

    try {
        xhr.send(form);
    } catch (error) {
        uploadInProgress = false;

        showUploadProgress(
            file, 0, error.message, "failed", uploadedBytes
        );

        notify(error.message);
    }
}

async function rollbackBot(botId, deploymentId) {
    if (!confirm("Restore this deployment? The current bot files will be replaced.")) return;

    try {
        const result = await api(
            `/bots/${encodeURIComponent(botId)}/rollback/${encodeURIComponent(deploymentId)}`,
            { method: "POST" }
        );

        notify(result.message || "Deployment restored successfully.", "success", "deployment");
        await loadBots();
        await loadDetails();
        await loadAllDeployments();
    } catch (error) {
        notify(error.message);
    }
}

async function openDetails(id, mode = "logs", options = {}) {
    if (
        terminalAbortController &&
        (activeBotId !== id || (detailMode === "terminal" && mode !== "terminal"))
    ) {
        terminalAbortController.abort();
    }
    if (terminalSocket && (activeBotId !== id || (detailMode === "terminal" && mode !== "terminal"))) {
        closeBotTerminal();
    }
    if (activeBotId !== id || $("#details-modal").classList.contains("hidden")) {
        detailModeHistory = [];
    }
    if (!options.skipHistory) pushNexhostNavigationState();
    if (activeBotId !== id) {
        terminalCommandHistory = [];
        terminalHistoryIndex = 0;
    }
    activeBotId = id;
    detailMode = mode;
    saveRefreshWorkspace();

    const bot = bots.find(item => item.id === id);
    $("#details-title").textContent = bot ? bot.name : "Server details";
    $("#details-modal").classList.remove("hidden");

    document.querySelectorAll(".detail-tab").forEach(button => {
        const active = button.dataset.detail === mode;
        button.classList.toggle("active", active);
        button.setAttribute("aria-selected", String(active));
    });

    await loadDetails();
}

function renderLogLines(logText) {
    return String(logText || "")
        .split(/\r?\n/)
        .map(line => {
            const safeLine = escapeHTML(line);
            let className = "";

            if (/\b(error|fatal|exception|uncaught)\b/i.test(line)) {
                className = "log-error";
            } else if (/\b(warn|warning)\b/i.test(line)) {
                className = "log-warning";
            }

            return `<span class="${className}">${safeLine}</span>`;
        })
        .join("\n");
}

async function copyConsoleOutput(output) {
    if (!output) {
        notify("Console output is not available.");
        return;
    }
    const text = output.textContent || "";
    if (!text.trim()) {
        notify("There are no console logs to copy.");
        return;
    }
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
        } else {
            const field = document.createElement("textarea");
            field.value = text;
            field.setAttribute("readonly", "");
            field.style.position = "fixed";
            field.style.opacity = "0";
            document.body.appendChild(field);
            field.select();
            const copied = document.execCommand("copy");
            field.remove();
            if (!copied) throw new Error("Clipboard copy was blocked.");
        }
        notify("Console logs copied to clipboard.");
    } catch (error) {
        notify("Unable to copy logs. Check clipboard permission and try again.");
    }
}

function updateConsoleStartupProgress(logText) {
    const panel = $("#console-startup-progress");
    if (!panel) return;

    const lines = String(logText || "").split(/\r?\n/);
    let latest = null;
    for (let index = lines.length - 1; index >= 0; index--) {
        const match = lines[index].match(/\[NEXHOST ([A-Z]+)\]\s*(.*)$/);
        if (match) { latest = { phase: match[1].toLowerCase(), message: match[2] || "" }; break; }
    }

    if (!latest || ["stopped", "stopping"].includes(latest.phase)) {
        panel.hidden = true;
        return;
    }

    const failed = ["failed", "crashed"].includes(latest.phase);
    const unavailable = latest.phase === "unavailable";
    const running = latest.phase === "running";
    const launching = latest.phase === "starting" && /launch/i.test(latest.message);
    let activeStep = latest.phase === "dependencies" ? 1 : launching ? 2 : running ? 3 : 0;
    const labels = ["Preparing runtime and checking files", "Installing application dependencies", "Launching the application process", "Server is online"];
    const title = $("#console-startup-title");
    const detail = $("#console-startup-detail");
    const percent = $("#console-startup-percent");
    const fill = $("#console-startup-fill");
    if (title) title.textContent = unavailable ? "Execution unavailable locally" : failed ? "Startup failed" : running ? "Startup complete" : "Server startup";
    if (detail) detail.textContent = unavailable ? latest.message : failed ? latest.message.replace(/^Server (start|restart) failed:\s*/i, "") : labels[activeStep];
    if (percent) percent.textContent = unavailable ? "Unavailable" : failed ? "Failed" : ((running ? 4 : activeStep + 1) + "/4");
    if (fill) fill.style.width = unavailable ? "0%" : failed ? "100%" : (running ? "100%" : [25, 50, 75, 100][activeStep] + "%");
    panel.classList.toggle("is-failed", failed);
    panel.classList.toggle("is-complete", running);
    panel.classList.toggle("is-unavailable", unavailable);
    panel.hidden = false;

    panel.querySelectorAll("[data-progress-step]").forEach(item => {
        const step = Number(item.dataset.progressStep);
        item.classList.toggle("is-complete", !failed && !unavailable && (running || step < activeStep));
        item.classList.toggle("is-current", !failed && !unavailable && !running && step === activeStep);
        item.classList.toggle("is-pending", unavailable || (!failed && !running && step > activeStep));
        item.classList.toggle("is-error", failed && step === activeStep);
    });
}

function renderFilteredConsoleLogs() {
    const output = $("#details-content").querySelector(".log-output");
    if (!output) return;
    const query = consoleLogQuery.trim().toLowerCase();
    const filtered = String(consoleRawLogText || "").split(/\r?\n/).filter(line => {
        if (query && !line.toLowerCase().includes(query)) return false;
        if (consoleLogLevel === "errors" && !/\b(error|fatal|exception|uncaught|failed)\b/i.test(line)) return false;
        if (consoleLogLevel === "warnings" && !/\b(warn|warning)\b/i.test(line)) return false;
        if (consoleLogLevel === "platform" && !/\[NEXHOST [A-Z]+\]/.test(line)) return false;
        if (consoleLogLevel === "application" && /\[NEXHOST [A-Z]+\]/.test(line)) return false;
        return true;
    });
    output.innerHTML = renderLogLines(filtered.join("\n") || "No matching log lines.");
    if (consoleAutoFollow) output.scrollTop = output.scrollHeight;
}
async function loadBotLogs() {
    if (logRequestRunning || !activeBotId) return;

    const target = $("#details-content");
    const output = target.querySelector(".log-output");
    const botId = activeBotId;

    if (!output) return;

    logRequestRunning = true;

    try {
        const result = await api(
            `/bots/${encodeURIComponent(botId)}/logs`
        );

        if (activeBotId !== botId || detailMode !== "logs") return;

        const currentOutput = $("#details-content").querySelector(".log-output");
        if (!currentOutput) return;

        consoleRawLogText = result.logs || "No logs available.";
        renderFilteredConsoleLogs();
        updateConsoleStartupProgress(consoleRawLogText);

        const status = $("#log-refresh-status");
        if (status) {
            status.textContent = logAutoRefresh ? "AUTO-REFRESH: ON" : "AUTO-REFRESH: PAUSED";
        }
        const refreshButton = $("#console-refresh-toggle");
        if (refreshButton) refreshButton.textContent = logAutoRefresh ? "Pause" : "Resume";
        const followButton = $("#console-follow-toggle");
        if (followButton) followButton.textContent = consoleAutoFollow ? "Follow: ON" : "Follow: OFF";
    } catch (error) {
        if (activeBotId === botId) {
            const status = $("#log-refresh-status");
            if (status) status.textContent = error.message;
        }
    } finally {
        logRequestRunning = false;
    }
}


let terminalCommandRunning = false;
let terminalCommandHistory = [];
let terminalHistoryIndex = 0;
let terminalAbortController = null;
let terminalSocket = null;
let terminalSocketBotId = null;

function appendTerminalOutput(value) {
    const output = $("#bot-terminal-output");
    if (!output) return;
    const readable = String(value).replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
    output.textContent += readable;
    if (output.textContent.length > 100000) output.textContent = output.textContent.slice(-100000);
    output.scrollTop = output.scrollHeight;
}

function closeBotTerminal() {
    if (terminalSocket) {
        try {
            if (terminalSocket.readyState === WebSocket.OPEN) terminalSocket.send(JSON.stringify({ type: "close" }));
            terminalSocket.close();
        } catch {}
    }
    terminalSocket = null;
    terminalSocketBotId = null;
    terminalCommandRunning = false;
}

function connectBotTerminal(botId) {
    if (terminalSocket && terminalSocketBotId === botId &&
        [WebSocket.CONNECTING, WebSocket.OPEN].includes(terminalSocket.readyState)) return;
    closeBotTerminal();
    const input = $("#bot-terminal-command");
    const button = $("#bot-terminal-submit");
    const note = $("#bot-terminal-status-note");
    const output = $("#bot-terminal-output");
    if (!input || !button || !note || !output) return;

    const scheme = window.location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(scheme + "//" + window.location.host +
        "/api/bots/" + encodeURIComponent(botId) + "/terminal/ws");
    terminalSocket = socket;
    terminalSocketBotId = botId;
    input.disabled = true;
    button.disabled = true;
    note.textContent = "Connecting to isolated shell…";

    socket.addEventListener("open", () => {
        if (terminalSocket === socket) socket.send(JSON.stringify({ type: "auth", token }));
    });
    socket.addEventListener("message", event => {
        if (terminalSocket !== socket || activeBotId !== botId) return;
        let message;
        try { message = JSON.parse(event.data); } catch { return; }
        if (message.type === "ready") {
            note.textContent = "Connected · isolated Docker shell · /app · commands share one session";
            input.disabled = false;
            button.disabled = false;
            input.placeholder = "Type a command or answer a prompt…";
            input.focus();
        } else if (message.type === "output") {
            appendTerminalOutput(message.data || "");
        } else if (message.type === "error") {
            appendTerminalOutput("\n[terminal error] " + (message.message || "Unknown error") + "\n");
            note.textContent = message.message || "Terminal error.";
        } else if (message.type === "exit") {
            appendTerminalOutput("\n[Shell exited]\n");
        }
    });
    socket.addEventListener("close", () => {
        if (terminalSocket !== socket) return;
        terminalSocket = null;
        terminalSocketBotId = null;
        input.disabled = true;
        button.disabled = true;
        input.placeholder = "Terminal disconnected";
        if (activeBotId === botId && detailMode === "terminal") {
            note.textContent = "Terminal disconnected. Reopen the Terminal tab to start a new shell session.";
        }
    });
    socket.addEventListener("error", () => {
        if (terminalSocket === socket) note.textContent = "Terminal connection failed. Check server and proxy WebSocket support.";
    });

    if (!input.dataset.terminalKeysBound) {
        input.dataset.terminalKeysBound = "true";
        const sendKey = value => {
            if (terminalSocket?.readyState === WebSocket.OPEN) {
                terminalSocket.send(JSON.stringify({ type: "input", data: value }));
            }
        };
        input.addEventListener("keydown", event => {
            if (!terminalSocket || terminalSocket.readyState !== WebSocket.OPEN) return;
            const keyMap = {
                Enter: String.fromCharCode(13), Tab: String.fromCharCode(9),
                Backspace: String.fromCharCode(127),
                ArrowUp: "\x1b[A", ArrowDown: "\x1b[B",
                ArrowRight: "\x1b[C", ArrowLeft: "\x1b[D",
                Home: "\x1b[H", End: "\x1b[F", Delete: "\x1b[3~"
            };
            if (event.ctrlKey && event.key.length === 1) {
                const key = event.key.toLowerCase();
                if (["c", "d", "l", "z"].includes(key)) {
                    event.preventDefault();
                    sendKey(String.fromCharCode(key.charCodeAt(0) - 96));
                }
            } else if (keyMap[event.key]) {
                event.preventDefault();
                sendKey(keyMap[event.key]);
            }
        });
        input.addEventListener("input", () => {
            if (input.value) {
                sendKey(input.value);
                input.value = "";
            }
        });
    }
}

async function loadBotTerminalStatus(botId) {
    const input = $("#bot-terminal-command");
    const button = $("#bot-terminal-submit");
    const note = $("#bot-terminal-status-note");
    const output = $("#bot-terminal-output");
    if (!input || !button || !note || !output) return;
    input.disabled = true;
    button.disabled = true;
    input.placeholder = "Checking runtime…";
    note.textContent = "Checking isolated terminal availability...";
    try {
        const result = await api("/bots/" + encodeURIComponent(botId) + "/terminal/status");
        if (activeBotId !== botId || detailMode !== "terminal") return;
        if (!result.terminalAvailable) {
            input.disabled = true;
            button.disabled = true;
            input.placeholder = "Isolated terminal unavailable";
            note.textContent = result.message || "Interactive terminal requires Docker on the NEXHOST host.";
            output.textContent = "Terminal unavailable.\nThis host has not confirmed the required per-bot isolation. No host shell fallback is permitted. Your bot files are unchanged.\n";
            return;
        }
        output.textContent = "NEXHOST interactive shell\nConnecting to the bot's isolated container as an unprivileged user…\n\n";
        connectBotTerminal(botId);
    } catch (error) {
        if (activeBotId !== botId || detailMode !== "terminal") return;
        input.disabled = true;
        button.disabled = true;
        input.placeholder = "Terminal status unavailable";
        note.textContent = error.message || "Unable to check terminal availability.";
    }
}

async function submitBotTerminalCommand(event) {
    event.preventDefault();
    const input = $("#bot-terminal-command");
    if (!activeBotId) return;
    if (!terminalSocket || terminalSocket.readyState !== WebSocket.OPEN) {
        appendTerminalOutput("[error] Terminal is not connected.\n");
        return;
    }
    terminalSocket.send(JSON.stringify({ type: "input", data: String.fromCharCode(13) }));
    if (input) {
        input.value = "";
        input.focus();
    }
}

let consoleResourceRequestRunning = false;
const consoleMetricHistory = new Map();

function rememberConsoleMetrics(botId, cpu, memory) {
    if (!consoleMetricHistory.has(botId)) {
        consoleMetricHistory.set(botId, { cpu: [], memory: [] });
    }
    const history = consoleMetricHistory.get(botId);
    const timestamp = Date.now();
    if (cpu !== null) history.cpu.push({ timestamp, value: cpu });
    if (memory !== null) history.memory.push({ timestamp, value: memory });
    const cutoff = timestamp - 30 * 60 * 1000;
    for (const key of ["cpu", "memory"]) {
        history[key] = history[key].filter(point => point.timestamp >= cutoff).slice(-600);
    }
}

function consoleHistorySvg(points, stroke, suffix) {
    if (!points.length) return '<div class="console-chart-empty">Waiting for live samples…</div>';
    const values = points.map(point => point.value);
    const max = Math.max(1, ...values) * 1.15;
    const coords = values.map((value, index) => {
        const x = points.length === 1 ? 50 : 4 + (index / (points.length - 1)) * 92;
        const y = 54 - (value / max) * 46;
        return x.toFixed(1) + "," + y.toFixed(1);
    });
    const last = values[values.length - 1];
    const lastPoint = coords[coords.length - 1].split(",");
    return '<svg class="console-history-svg" viewBox="0 0 100 60" role="img" aria-label="Recent values, latest ' +
        escapeHTML(last.toFixed(2)) + " " + suffix + '">' +
        '<path d="M4 8 H96 M4 31 H96 M4 54 H96" class="console-chart-gridline"></path>' +
        '<polyline points="' + coords.join(" ") + '" fill="none" stroke="' + stroke +
        '" stroke-width="1.8" vector-effect="non-scaling-stroke" stroke-linecap="round" stroke-linejoin="round"></polyline>' +
        '<circle cx="' + lastPoint[0] + '" cy="' + lastPoint[1] + '" r="1.8" fill="' + stroke + '"></circle></svg>';
}

function renderConsoleHistory(botId) {
    const target = $("#console-history-grid");
    if (!target) return;
    const history = consoleMetricHistory.get(botId) || { cpu: [], memory: [] };
    target.innerHTML =
        '<article class="console-history-card"><div class="console-history-title">CPU usage</div>' +
        consoleHistorySvg(history.cpu, "#8b5cf6", "%") +
        '<div class="console-history-legend"><span><i class="legend-purple"></i> Live samples</span><span>' +
        history.cpu.length + ' points</span></div></article>' +
        '<article class="console-history-card"><div class="console-history-title">Memory usage</div>' +
        consoleHistorySvg(history.memory, "#a78bfa", "MiB") +
        '<div class="console-history-legend"><span><i class="legend-purple"></i> Live samples</span><span>' +
        history.memory.length + ' points</span></div></article>';
}

async function loadBotConsoleResources() {
    if (consoleResourceRequestRunning || !activeBotId || detailMode !== "logs") return;
    const botId = activeBotId;
    const grid = $("#console-resource-grid");
    if (!grid) return;
    consoleResourceRequestRunning = true;
    try {
        const result = await api("/bots/" + encodeURIComponent(botId) + "/resources");
        if (activeBotId !== botId || detailMode !== "logs") return;
        const resource = result.resources || {};
        const running = resource.running === true;
        const cpu = resource.cpuPercent != null && Number.isFinite(Number(resource.cpuPercent)) ? Number(resource.cpuPercent) : null;
        const memory = resource.memoryMB != null && Number.isFinite(Number(resource.memoryMB)) ? Number(resource.memoryMB) : null;
        rememberConsoleMetrics(botId, running ? cpu : null, running ? memory : null);
        const cpuText = running && cpu !== null ? cpu.toFixed(2) + "%" : "--";
        const memoryText = running && memory !== null ? memory.toFixed(2) + " MiB" : "--";
        const cpuWidth = cpu === null ? 0 : Math.min(100, Math.max(0, cpu));
        grid.innerHTML =
            '<article class="console-metric-card cpu"><div class="console-metric-label"><span class="console-metric-symbol">▦</span> CPU LOAD</div><strong>' + escapeHTML(cpuText) +
            '</strong><div class="console-metric-track"><div class="console-metric-fill cpu-fill" style="width:' + cpuWidth +
            '%"></div></div><div class="console-mini-spark cpu-spark"></div></article>' +
            '<article class="console-metric-card memory"><div class="console-metric-label"><span class="console-metric-symbol">▣</span> MEMORY (RSS)</div><strong>' + escapeHTML(memoryText) +
            '</strong><small>Resident memory · container limit not reported</small></article>';
        const processStatus = $("#console-process-status");
        const displayedStatus = running ? "RUNNING" : String(resource.status || "OFFLINE").toUpperCase();
        const lifecycleActionActive = processAction.running && processAction.botId === botId;
        // A late resource response must never overwrite the lifecycle poll's
        // newer STARTING / STOPPING / RESTARTING state.
        if (!lifecycleActionActive) {
            if (processStatus) {
                processStatus.textContent = "● " + displayedStatus;
                processStatus.classList.toggle("online", running);
                processStatus.classList.toggle("offline", !running);
            }
            updateConsoleProcessControls(displayedStatus);
        }
        const serverName = $("#console-server-name");
        const serverEntry = $("#console-server-entry");
        const serverPid = $("#console-server-pid");
        const serverUptime = $("#console-server-uptime");
        const selectedBot = bots.find(item => item.id === botId);
        if (serverName) serverName.textContent = selectedBot?.name || resource.name || "Bot server";
        if (serverEntry) serverEntry.textContent = selectedBot?.entry_file || "--";
        if (serverPid) serverPid.textContent = running && resource.pid != null ? String(resource.pid) : "--";
        if (serverUptime) serverUptime.textContent = running ? formatUptime(resource.uptimeSeconds) : "--";
        const updated = $("#console-resource-status");
        if (updated) updated.textContent = "Updated " + new Date().toLocaleTimeString();
        renderConsoleHistory(botId);
    } catch (error) {
        if (activeBotId === botId) {
            grid.innerHTML = '<div class="console-resource-empty">' + escapeHTML(error.message) + '</div>';
            const updated = $("#console-resource-status");
            if (updated) updated.textContent = "Metrics unavailable";
        }
    } finally {
        consoleResourceRequestRunning = false;
    }
}


async function deleteBotEnvironmentVariable(name) {
    if (!confirm(`Delete environment variable ${name}?`)) return;

    try {
        await api(
            `/bots/${encodeURIComponent(activeBotId)}/config/environment/${encodeURIComponent(name)}`,
            { method: "DELETE" }
        );

        notify("Environment variable deleted.");
        await loadDetails();
    } catch (error) {
        notify(error.message);
    }
}

async function loadBotConfig() {
    const target = $("#details-content");
    const botId = activeBotId;
    const result = await api(`/bots/${encodeURIComponent(botId)}/config`);
    if (activeBotId !== botId || detailMode !== "config") return;

    const config = result.config || result;
    const runtime = config.runtime === "python" ? "python" : "node";
    const entryFile = config.entryFile || (runtime === "python" ? "main.py" : "index.js");
    const args = Array.isArray(config.startupArgs) ? config.startupArgs.filter(argument =>
        !(typeof argument === "string" &&
          argument.trim() === (runtime === "python" ? "python " : "node ") + entryFile)
    ) : [];
    const names = config.environmentVariableNames || [];
    const history = config.history || [];
    const restartRequired = Boolean(config.restartRequired);

    const historyLabel = item => ({
        runtime: "Runtime settings saved",
        startup_arguments: "Startup arguments saved",
        environment_variables: "Environment variables saved",
        environment_variable_deleted: "Environment variable deleted"
    })[item.changeType] || "Configuration updated";

    target.innerHTML = `
        <div class="config-workspace">
            <header class="config-intro">
                <div>
                    <span class="eyebrow">APPLICATION SETTINGS</span>
                    <h3>Configuration</h3>
                    <p class="muted">Changes are saved as a staged configuration. A running process keeps its current settings until you restart it.</p>
                </div>
                <span class="config-state ${restartRequired ? "pending" : "saved"}">${restartRequired ? "Restart required" : "Settings applied"}</span>
            </header>

            ${restartRequired ? `
                <div class="config-notice warning">
                    <strong>Pending restart</strong>
                    <p>Saved settings will be used the next time this application starts. Open Console and restart it when you're ready.</p>
                </div>
            ` : `
                <div class="config-notice">
                    <strong>Configuration is up to date</strong>
                    <p>There are no saved changes waiting for a restart.</p>
                </div>
            `}

            <section class="settings-section config-card">
                <div class="config-section-title">
                    <span class="config-icon">⌘</span>
                    <div><h3>Runtime & startup</h3><p class="muted">Choose how your application is launched.</p></div>
                </div>
                <form id="runtime-config-form">
                    <div class="config-form-grid">
                        <div>
                            <label for="config-runtime">Runtime</label>
                            <select id="config-runtime" required>
                                <option value="node" ${runtime === "node" ? "selected" : ""}>Node.js</option>
                                <option value="python" ${runtime === "python" ? "selected" : ""}>Python</option>
                            </select>
                        </div>
                        <div>
                            <label for="config-entry-file">Entry file</label>
                            <input id="config-entry-file" required maxlength="255"
                                value="${escapeHTML(config.entryFile || (runtime === "python" ? "main.py" : "index.js"))}"
                                placeholder="${runtime === "python" ? "main.py" : "index.js"}">
                        </div>
                        <div id="node-version-field" class="${runtime === "node" ? "" : "hidden"}">
                            <label for="config-node-version">Node.js version</label>
                            <select id="config-node-version">
                                ${["18", "20", "22", "24"].map(v => `<option value="${v}" ${String(config.nodeVersion || "22") === v ? "selected" : ""}>Node.js ${v}</option>`).join("")}
                            </select>
                        </div>
                        <div id="python-version-field" class="${runtime === "python" ? "" : "hidden"}">
                            <label for="config-python-version">Python version</label>
                            <select id="config-python-version">
                                ${["3.10", "3.11", "3.12", "3.13"].map(v => `<option value="${v}" ${String(config.pythonVersion || "3.12") === v ? "selected" : ""}>Python ${v}</option>`).join("")}
                            </select>
                        </div>
                    </div>
                    <p class="muted config-help">Docker hosts use the selected runtime version. Local development uses the runtime installed on the host.</p>
                    <label for="startup-args">Startup arguments <span class="muted">(one argument per line)</span></label>
                    <textarea id="startup-args" rows="5" maxlength="9000" placeholder="--mode&#10;production">${escapeHTML(args.join("\n"))}</textarea>
                    <p class="muted config-help">Each line is passed as one separate argument to your application. Arguments are not run through a shell.</p>
                    <div class="config-command-preview">
                        <span class="muted">COMMAND PREVIEW</span>
                        <code id="config-command-preview">${escapeHTML(runtime === "python" ? "python main.py" : "node index.js")}</code>
                    </div>
                    <button class="primary-btn" type="submit">Save runtime & startup settings</button>
                </form>
            </section>

            <section class="settings-section config-card">
                <div class="config-section-title">
                    <span class="config-icon">⌁</span>
                    <div><h3>Environment variables</h3><p class="muted">Private application settings and secrets.</p></div>
                </div>
                <div class="config-notice">
                    Values are encrypted before storage. NEXHOST only shows variable names after saving; it never returns saved secret values. To replace a value, enter the same variable name with its new value.
                </div>
                <form id="environment-config-form">
                    <div class="config-form-grid">
                        <div>
                            <label for="environment-name">Variable name</label>
                            <input id="environment-name" required maxlength="128"
                                pattern="[A-Za-z_][A-Za-z0-9_]*" placeholder="API_KEY" autocomplete="off">
                        </div>
                        <div>
                            <label for="environment-value">Variable value</label>
                            <input id="environment-value" type="password" required maxlength="8192"
                                autocomplete="new-password" placeholder="Enter a value">
                        </div>
                    </div>
                    <button class="primary-btn" type="submit">Save variable</button>
                </form>
                <div class="env-import-row">
                    <div><strong>Import a .env file</strong><p class="muted">Import up to 64 KEY=value entries. Existing names are replaced.</p></div>
                    <label class="small-btn env-import-label" for="env-file-import">Choose .env file</label>
                    <input id="env-file-import" class="hidden" type="file" accept=".env,text/plain">
                </div>
                <h4>Saved variables <span class="muted">(${names.length})</span></h4>
                <div class="environment-list">
                    ${names.length ? names.map(name => `
                        <div class="deployment-row">
                            <div><strong>${escapeHTML(name)}</strong><small class="muted">Encrypted · value hidden</small></div>
                            <button class="small-btn danger" data-action="env-delete" data-name="${escapeHTML(name)}">Delete</button>
                        </div>
                    `).join("") : `<p class="muted">No variables configured yet.</p>`}
                </div>
            </section>

            <section class="settings-section config-card">
                <div class="config-section-title">
                    <span class="config-icon">↻</span>
                    <div><h3>Configuration history</h3><p class="muted">Recent changes. Secret values are never recorded.</p></div>
                </div>
                <div class="config-history">
                    ${history.length ? history.map(item => `
                        <article class="config-history-item">
                            <span class="config-history-dot"></span>
                            <div><strong>${escapeHTML(historyLabel(item))}</strong>
                                <small class="muted">${escapeHTML(new Date(item.createdAt).toLocaleString())}</small>
                                <p class="muted">${escapeHTML((item.summary?.changedNames || []).join(", ") || (item.summary?.argumentCount != null ? item.summary.argumentCount + " arguments" : item.summary?.entryFile || item.summary?.runtime || "Settings updated"))}</p>
                            </div>
                        </article>
                    `).join("") : `<p class="muted">Configuration changes will appear here.</p>`}
                </div>
            </section>
        </div>
    `;

    const runtimeSelect = $("#config-runtime");
    const entryInput = $("#config-entry-file");
    const updateRuntimeFields = () => {
        const isPython = runtimeSelect.value === "python";
        $("#node-version-field").classList.toggle("hidden", isPython);
        $("#python-version-field").classList.toggle("hidden", !isPython);
        entryInput.placeholder = isPython ? "main.py" : "index.js";
        const command = isPython ? "python " : "node ";
        const entry = entryInput.value || (isPython ? "main.py" : "index.js");
        const argsText = $("#startup-args").value.split(/\r?\n/)
            .map(value => value.trim()).filter(Boolean)
            .filter(value => value !== command.trim() + " " + entry);
        $("#config-command-preview").textContent =
            command + entry +
            (argsText.length ? " " + argsText.map(value => JSON.stringify(value)).join(" ") : "");
    };
    runtimeSelect.addEventListener("change", () => {
        const isPython = runtimeSelect.value === "python";
        if (isPython && !/\.py$/i.test(entryInput.value)) entryInput.value = "main.py";
        if (!isPython && !/\.(?:js|cjs|mjs)$/i.test(entryInput.value)) entryInput.value = "index.js";
        updateRuntimeFields();
    });
    entryInput.addEventListener("input", updateRuntimeFields);
    $("#startup-args").addEventListener("input", updateRuntimeFields);
    updateRuntimeFields();
}

async function importEnvironmentFile(file) {
    if (!file) return;
    if (file.size > 256 * 1024) {
        notify(".env file is too large. Maximum size is 256 KB.");
        return;
    }

    try {
        const content = await file.text();
        const variables = {};
        for (const [index, rawLine] of content.split(/\r?\n/).entries()) {
            const line = rawLine.trim();
            if (!line || line.startsWith("#")) continue;
            const normalized = line.startsWith("export ") ? line.slice(7).trim() : line;
            const separator = normalized.indexOf("=");
            if (separator < 1) throw new Error(`Invalid .env entry on line ${index + 1}.`);
            const name = normalized.slice(0, separator).trim();
            let value = normalized.slice(separator + 1).trim();
            if ((value.startsWith('"') && value.endsWith('"')) ||
                (value.startsWith("'") && value.endsWith("'"))) {
                value = value.slice(1, -1);
            }
            if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name) || /^(PATH|HOME|TMPDIR|NODE_OPTIONS|NODE_ENV|PWD|SHELL)$/i.test(name)) {
                throw new Error(`Invalid or reserved variable name on line ${index + 1}: ${name}`);
            }
            if (Object.prototype.hasOwnProperty.call(variables, name)) {
                throw new Error(`Duplicate variable name: ${name}`);
            }
            if (value.length > 8192 || value.includes("\0")) {
                throw new Error(`Variable value on line ${index + 1} is too long or invalid.`);
            }
            variables[name] = value;
        }
        const entries = Object.entries(variables);
        if (!entries.length) throw new Error("No KEY=value entries were found in this .env file.");
        if (entries.length > 64) throw new Error("A maximum of 64 variables can be imported at once.");

        const result = await api(`/bots/${encodeURIComponent(activeBotId)}/config/environment`, {
            method: "PUT",
            body: { variables }
        });
        notify(result.message || `${entries.length} environment variables imported and encrypted.`);
        await loadDetails();
    } catch (error) {
        notify(error.message || "Unable to import .env file.");
    }
}


// Preserve the active workspace when the browser performs a pull-to-refresh reload.
const REFRESH_WORKSPACE_KEY = "nexhost_refresh_workspace";
function saveRefreshWorkspace() {
    try {
        const detailsOpen = !$("#details-modal")?.classList.contains("hidden");
        sessionStorage.setItem(REFRESH_WORKSPACE_KEY, JSON.stringify({
            view: localStorage.getItem("nexhost_current_view") || "overview",
            botId: detailsOpen ? activeBotId : null,
            detailsOpen,
            detailMode,
            detailModeHistory: detailModeHistory.slice(-20),
            fileManagerPath,
            editingFilePath,
            pageScrollY: window.scrollY || document.documentElement.scrollTop || 0,
            detailsScrollTop: detailsOpen ? ($("#details-content")?.scrollTop || 0) : 0
        }));
    } catch (_) {}
}
function readRefreshWorkspace() {
    try {
        const value = sessionStorage.getItem(REFRESH_WORKSPACE_KEY);
        sessionStorage.removeItem(REFRESH_WORKSPACE_KEY);
        return value ? JSON.parse(value) : null;
    } catch (_) {
        return null;
    }
}
let pendingRefreshWorkspace = readRefreshWorkspace();
window.addEventListener("pagehide", saveRefreshWorkspace);
window.addEventListener("beforeunload", saveRefreshWorkspace);

let fileManagerPath = "";

function fileManagerUrl(endpoint, params = {}) {
    const query = new URLSearchParams(params);
    return `/bots/${encodeURIComponent(activeBotId)}/${endpoint}${query.size ? "?" + query : ""}`;
}

function fileManagerSize(size) {
    if (size < 1024) return `${size} B`;
    if (size < 1048576) return `${(size / 1024).toFixed(1)} KB`;
    return `${(size / 1048576).toFixed(1)} MB`;
}

async function loadFileManager() {
    const target = $("#details-content");

    target.innerHTML = `
        <div class="fm-toolbar">
            <button class="small-btn" data-fm-action="refresh">Refresh</button>
            <button class="small-btn" data-fm-action="upload">Upload</button>
            <input id="fm-upload-input" class="hidden" type="file">
            <button class="small-btn" data-fm-action="create-file">+ New file</button>
            <button class="small-btn danger" data-fm-action="delete-all">Delete all files</button>
        </div>
        <div class="fm-warning">
            Changes affect your bot files directly. Restart the bot when code changes require it.
        </div>
        <div id="fm-breadcrumb" class="fm-breadcrumb"></div>
        <div id="fm-browser"><p class="muted">Loading files...</p></div>
    `;

    await refreshFileList();
}

async function refreshFileList() {
    const browser = $("#fm-browser");
    if (!browser) return;

    browser.innerHTML = `<p class="muted">Loading...</p>`;

    try {
        const result = await api(fileManagerUrl("files", {
            path: fileManagerPath
        }));

        renderFileList(result.files || []);
        renderFileBreadcrumb();
    } catch (error) {
        browser.textContent = error.message;
    }
}

function renderFileBreadcrumb() {
    const target = $("#fm-breadcrumb");
    if (!target) return;

    const parts = fileManagerPath ? fileManagerPath.split("/") : [];

    target.innerHTML = `
        <button class="fm-crumb" data-fm-action="breadcrumb" data-path="">Root</button>
        ${parts.map((part, index) => `
            <span>/</span>
            <button class="fm-crumb"
                data-fm-action="breadcrumb"
                data-path="${escapeHTML(parts.slice(0, index + 1).join("/"))}">
                ${escapeHTML(part)}
            </button>
        `).join("")}
    `;
}


function renderFileList(files) {
    const target = $("#fm-browser");
    if (!target) return;

    if (!files.length) {
        target.innerHTML = `<p class="muted">This folder is empty.</p>`;
        return;
    }

    target.innerHTML = `
        <div class="fm-file-list">
            ${files.map(file => `
                <div class="fm-file-row">
                    <button class="fm-file-open"
                        data-fm-action="${file.type === "directory" ? "open-folder" : "open-file"}"
                        data-name="${escapeHTML(file.name)}">
                        <span class="fm-file-icon" aria-hidden="true">${file.type === "directory" ? '<svg viewBox="0 0 24 24"><path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h5l2 2h8A1.5 1.5 0 0 1 21 9.5v8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z"/></svg>' : '<svg viewBox="0 0 24 24"><path d="M6 3.75h8l4 4v12.5H6z"/><path d="M14 3.75v4h4M9 13h6M9 16h6"/></svg>'}</span>
                        <span>${escapeHTML(file.name)}</span>
                    </button>
                    <span class="fm-file-size">
                        ${file.type === "directory" ? "Folder" : fileManagerSize(file.size)}
                    </span>
                    <span class="fm-file-date">
                        ${escapeHTML(new Date(file.modifiedAt).toLocaleString())}
                    </span>
                    <span class="fm-file-actions">
                        <button class="small-btn" data-fm-action="rename" data-name="${escapeHTML(file.name)}">Rename</button>
                        <button class="small-btn danger" data-fm-action="delete" data-name="${escapeHTML(file.name)}" data-type="${file.type}">Delete</button>
                    </span>
                </div>
            `).join("")}
        </div>
    `;
}

let editingFilePath = "";

async function openFileEditor(path) {
    try {
        const result = await api(fileManagerUrl("file", { path }));
        editingFilePath = path;
        saveRefreshWorkspace();

        $("#fm-browser").innerHTML = `
            <div class="fm-editor-toolbar">
                <strong>${escapeHTML(path)}</strong>
                <button class="small-btn" data-fm-action="editor-back">Back</button>
                <button class="small-btn" data-fm-action="editor-save">Save</button>
            </div>
            <textarea id="fm-editor" spellcheck="false">${escapeHTML(result.file.content)}</textarea>
        `;
    } catch (error) {
        notify(error.message);
    }
}

async function saveFileEditor() {
    const editor = $("#fm-editor");
    if (!editor || !editingFilePath) return;

    try {
        await api(fileManagerUrl("file"), {
            method: "PUT",
            body: JSON.stringify({
                path: editingFilePath,
                content: editor.value
            })
        });

        notify("File saved successfully.");
    } catch (error) {
        notify(error.message);
    }
}

async function loadBotOverview() {
    const target = $("#details-content");
    const botId = activeBotId;
    const bot = bots.find(item => item.id === botId);
    if (!bot) {
        target.innerHTML = '<div class="empty-state">Server runtime details are not available yet. Refresh My Servers after provisioning completes.</div>';
        return;
    }

    target.innerHTML = '<p class="muted">Loading server overview…</p>';
    const [resourceResult, deploymentResult] = await Promise.allSettled([
        api("/bots/" + encodeURIComponent(botId) + "/resources"),
        api("/bots/" + encodeURIComponent(botId) + "/deployments")
    ]);
    if (activeBotId !== botId || detailMode !== "overview") return;

    const resource = resourceResult.status === "fulfilled"
        ? (resourceResult.value.resources || {})
        : {};
    const deployments = deploymentResult.status === "fulfilled" &&
        Array.isArray(deploymentResult.value.deployments)
        ? deploymentResult.value.deployments.slice().sort((a, b) =>
            String(b.created_at || "").localeCompare(String(a.created_at || "")))
        : [];
    const running = resource.running === true;
    const status = running ? "running" : (resource.status || bot.status || "unknown");
    const cpu = resource.cpuPercent != null && Number.isFinite(Number(resource.cpuPercent))
        ? Number(resource.cpuPercent) : null;
    const memory = resource.memoryMB != null && Number.isFinite(Number(resource.memoryMB))
        ? Number(resource.memoryMB) : null;
    const cpuWidth = cpu == null ? 0 : Math.min(100, Math.max(0, cpu));
    const latest = deployments[0] || null;
    const capacity = servers.find(item => item.id === botId) || {};
    const cpuLimit = capacity.cpu_limit != null ? String(capacity.cpu_limit) + " vCPU" : "Not available";
    const memoryLimit = capacity.memory_limit_mb != null
        ? (Number(capacity.memory_limit_mb) >= 1024 ? (Number(capacity.memory_limit_mb) / 1024).toFixed(1) + " GB" : String(capacity.memory_limit_mb) + " MB")
        : "Not available";
    const storageLimit = capacity.storage_limit_bytes != null ? formatUsageBytes(capacity.storage_limit_bytes) : "Not available";
    const sourceLabel = bot.source_type === "github" ? "GitHub" :
        bot.source_type === "zip" ? "File upload" : "No source connected";
    const created = bot.created_at ? new Date(bot.created_at) : null;
    const createdLabel = created && !Number.isNaN(created.getTime())
        ? created.toLocaleString() : "Not available";
    const deploymentMarkup = latest
        ? '<div class="server-overview-deployment"><div><strong>Version ' +
            escapeHTML(latest.version ?? "—") + '</strong><span class="muted">' +
            escapeHTML(latest.created_at || "Date unavailable") + '</span></div>' +
            statusBadge(latest.status || "unknown") + '</div>'
        : '<p class="muted">' + (deploymentResult.status === "rejected"
            ? "Deployment history is temporarily unavailable."
            : "No deployments have been recorded yet.") + '</p>';

    target.innerHTML = `
        <div class="server-overview">
            <div class="server-overview-heading">
                <div>
                    <span class="eyebrow">SERVER CONTROL PANEL</span>
                    <h2>${escapeHTML(bot.name || "Server")}</h2>
                    <p class="muted">Monitor this server and open its management tools.</p>
                </div>
                <div class="server-overview-status">${statusBadge(status)}</div>
            </div>
            <div class="server-overview-metrics">
                <article class="server-overview-metric">
                    <span>CPU usage</span><strong>${cpu == null ? "Not available" : cpu.toFixed(2) + "%"}</strong>
                    <div class="server-overview-track"><span style="width:${cpuWidth}%"></span></div>
                </article>
                <article class="server-overview-metric">
                    <span>Memory usage</span><strong>${memory == null ? "Not available" : memory.toFixed(2) + " MB"}</strong>
                    <small>Resident memory; container limit is not reported by this metric.</small>
                </article>
                <article class="server-overview-metric">
                    <span>Process ID</span><strong>${running && resource.pid != null ? escapeHTML(resource.pid) : "—"}</strong>
                    <small>${running && resource.uptimeSeconds != null ? "Uptime " + escapeHTML(formatUptime(resource.uptimeSeconds)) : "No active process reported"}</small>
                </article>
            </div>
            <section class="server-overview-section">
                <div class="server-overview-section-heading"><h3>Server information</h3><span class="muted">Configuration summary</span></div>
                <div class="server-overview-info-grid">
                    <div><span>Runtime</span><strong>${bot.runtime === "python" ? "Python" : "Node.js"}</strong></div>
                    <div><span>CPU capacity</span><strong>${escapeHTML(cpuLimit)}</strong></div>
                    <div><span>Memory capacity</span><strong>${escapeHTML(memoryLimit)}</strong></div>
                    <div><span>Storage capacity</span><strong>${escapeHTML(storageLimit)}</strong></div>
                    <div><span>Entry file</span><strong>${escapeHTML(bot.entry_file || "Not configured")}</strong></div>
                    <div><span>Application source</span><strong>${escapeHTML(sourceLabel)}</strong></div>
                    <div><span>Branch</span><strong>${escapeHTML(bot.source_branch || bot.last_git_branch || "—")}</strong></div>
                    <div><span>Created</span><strong>${escapeHTML(createdLabel)}</strong></div>
                    <div><span>Resource sampling</span><strong>${resourceResult.status === "fulfilled" ? "Available" : "Temporarily unavailable"}</strong></div>
                </div>
            </section>
            <section class="server-overview-section">
                <div class="server-overview-section-heading"><h3>Latest deployment</h3><button class="text-btn" type="button" data-detail="deployments">View history</button></div>
                ${deploymentMarkup}
            </section>
            <section class="server-overview-section">
                <div class="server-overview-section-heading"><h3>Manage server</h3><span class="muted">Open a control area</span></div>
                <div class="server-overview-actions">
                    <button class="primary-btn" type="button" data-detail="logs">Open Console</button>
                    <button class="secondary-btn" type="button" data-detail="files">Manage Files</button>
                    <button class="secondary-btn" type="button" data-detail="deployments">Deployments</button>
                </div>
            </section>
            ${resourceResult.status === "rejected" ? '<p class="muted">Live resource measurements could not be loaded. Other server information is shown where available.</p>' : ""}
        </div>
    `;
}


async function loadStartupSettings() {
    const target = $("#details-content"), botId = activeBotId;
    const result = await api(`/bots/${encodeURIComponent(botId)}/config`);
    if (activeBotId !== botId || detailMode !== "startup" || !target) return;
    const config = result.config || result, runtime = config.runtime === "python" ? "python" : "node";
    const entryFile = config.entryFile || (runtime === "python" ? "main.py" : "index.js");
    const server = bots.find(item => item.id === botId) || {};
    const status = String(server.status || (config.isRunning ? "running" : "stopped")).toLowerCase();
    const restartRequired = Boolean(config.restartRequired);
    target.innerHTML = `
      <div class="startup-workspace">
        <header class="startup-intro"><div><span class="eyebrow">APPLICATION LAUNCH SETTINGS</span><h3>Startup</h3><p class="muted">Choose the runtime and exact application file NEXHOST should execute.</p></div><span class="config-state ${restartRequired ? "pending" : "saved"}">${restartRequired ? "Restart required" : "Saved settings"}</span></header>
        <div class="startup-status-card"><span class="startup-status-dot ${status === "running" ? "is-running" : status === "crashed" ? "is-failed" : ""}"></span><div><strong>Server status: ${escapeHTML(status)}</strong><small>${restartRequired ? "Restart the server to apply saved startup settings." : "Saved settings will be used at the next launch."}</small></div></div>
        <form id="server-startup-form" class="startup-settings-card">
          <div class="config-form-grid">
            <div><label for="startup-runtime">Runtime</label><select id="startup-runtime" required><option value="node" ${runtime === "node" ? "selected" : ""}>Node.js</option><option value="python" ${runtime === "python" ? "selected" : ""}>Python</option></select></div>
            <div id="startup-node-version-field" class="${runtime === "node" ? "" : "hidden"}"><label for="startup-node-version">Node.js version</label><select id="startup-node-version">${["18","20","22","24"].map(v => `<option value="${v}" ${String(config.nodeVersion || "22") === v ? "selected" : ""}>Node.js ${v}</option>`).join("")}</select></div>
            <div id="startup-python-version-field" class="${runtime === "python" ? "" : "hidden"}"><label for="startup-python-version">Python version</label><select id="startup-python-version">${["3.10","3.11","3.12","3.13"].map(v => `<option value="${v}" ${String(config.pythonVersion || "3.12") === v ? "selected" : ""}>Python ${v}</option>`).join("")}</select></div>
          </div>
          <label for="startup-entry-file">Startup file</label><input id="startup-entry-file" required maxlength="255" value="${escapeHTML(entryFile)}" placeholder="src/main.py" autocomplete="off">
          <p class="muted startup-help">Enter a filename or relative path, such as <code>bot.py</code> or <code>src/main.py</code>. Folder paths are supported. The exact file must exist inside this server.</p>
          <div class="startup-command-preview"><span class="eyebrow">AUTOMATIC COMMAND PREVIEW</span><code id="startup-command-preview">${escapeHTML(runtime === "python" ? "python -u " + entryFile : "node " + entryFile)}</code></div>
          <button class="primary-btn" type="submit">Save startup settings</button>
        </form>
        <section class="startup-dependencies-card"><h3>Dependencies</h3><p class="muted">NEXHOST checks for application dependency files and installs detected dependencies automatically when you start or restart this server.</p><div class="startup-dependency-row"><strong>Node.js</strong><span>package.json</span></div><div class="startup-dependency-row"><strong>Python</strong><span>requirements.txt</span></div></section>
        <div class="startup-warning"><strong>Missing startup file?</strong><p>If the selected file does not exist when the server starts, NEXHOST stops startup and shows the exact missing path. It never silently switches to another file.</p></div>
      </div>`;
    const runtimeSelect=$("#startup-runtime"), entryInput=$("#startup-entry-file");
    const updatePreview=()=>{const rt=runtimeSelect.value, entry=entryInput.value.trim()||(rt==="python"?"main.py":"index.js");$("#startup-node-version-field")?.classList.toggle("hidden",rt!=="node");$("#startup-python-version-field")?.classList.toggle("hidden",rt!=="python");const preview=$("#startup-command-preview");if(preview)preview.textContent=rt==="python"?"python -u "+entry:"node "+entry;};
    runtimeSelect.addEventListener("change",updatePreview);entryInput.addEventListener("input",updatePreview);
}

async function loadDetails() {
    const target = $("#details-content");
    if (!target) {
        console.error("[SERVER WORKSPACE] Details content container is missing.");
        return;
    }
    target.innerHTML = `<p class="muted">Loading...</p>`;

    try {
        if (detailMode === "overview") {
            await loadBotOverview();
        } else if (detailMode === "startup") {
            await loadStartupSettings();
        } else if (detailMode === "logs") {
            const botId = escapeHTML(activeBotId);
            target.innerHTML = `
                <div class="console-screen">
                <header class="console-workspace-header">
                    <div class="console-workspace-brand"><strong>NEXHOST</strong><span>Control Panel</span></div>
                    <div class="console-workspace-actions"><span class="console-header-live"><i></i> LIVE MONITORING</span><button type="button" class="console-screen-close" data-close="details-modal" aria-label="Close console">×</button></div>
                </header>
                <section class="console-server-overview">
                    <div class="console-server-identity">
                        <div class="console-server-title-row">
                            <h2 id="console-server-name">Loading server...</h2>
                            <span id="console-process-status" class="console-live-state">CHECKING</span>
                        </div>
                        <div class="console-server-meta">
                            <span>APPLICATION SERVER</span>
                            <span>Entry: <strong id="console-server-entry">--</strong></span>
                            <span>PID: <strong id="console-server-pid">--</strong></span>
                            <span>Uptime: <strong id="console-server-uptime">--</strong></span>
                        </div>
                    </div>
                    <div class="console-process-controls">
                        <button type="button" class="console-start-btn" data-action="start" data-id="${botId}">▶ Start</button>
                        <button type="button" class="console-restart-btn" data-action="restart" data-id="${botId}">↻ Restart</button>
                        <button type="button" class="console-stop-btn" data-action="stop" data-id="${botId}">■ Stop</button>
                    </div>
                </section>
                <section id="console-startup-progress" class="console-startup-progress" aria-live="polite" hidden>
                    <div class="console-startup-progress-heading">
                        <div><strong id="console-startup-title">Startup progress</strong><span id="console-startup-detail">Waiting for server activity</span></div>
                        <span id="console-startup-percent">0%</span>
                    </div>
                    <div class="console-startup-track"><span id="console-startup-fill"></span></div>
                    <ol class="console-startup-steps">
                        <li data-progress-step="0"><i></i><span>Prepare runtime</span></li>
                        <li data-progress-step="1"><i></i><span>Install dependencies</span></li>
                        <li data-progress-step="2"><i></i><span>Launch application</span></li>
                        <li data-progress-step="3"><i></i><span>Server online</span></li>
                    </ol>
                </section>
                <div class="console-live-grid">
                <section class="console-terminal-card console-live-output">
                    <div class="console-terminal-heading">
                        <span><i class="console-terminal-dot"></i> LIVE CONSOLE</span>
                        <span id="log-refresh-status">● AUTO-REFRESH: ON</span>
                        <div class="log-controls">
                            <button id="console-refresh-toggle" class="small-btn" data-log-action="refresh-toggle" aria-pressed="false">Pause</button>
                            <button id="console-follow-toggle" class="small-btn" data-log-action="follow-toggle" aria-pressed="true">Follow: ON</button>
                            <button class="small-btn" data-log-action="copy" title="Copy visible console logs to clipboard">Copy logs</button>
                            <button class="small-btn" data-log-action="clear">Clear</button>
                        </div>
                    </div>
                    <div class="console-log-tools">
                        <input id="console-log-search" type="search" placeholder="Search console output…" aria-label="Search console output">
                        <select id="console-log-level" aria-label="Filter console output">
                            <option value="all">All output</option>
                            <option value="errors">Errors</option>
                            <option value="warnings">Warnings</option>
                            <option value="platform">Platform events</option>
                            <option value="application">Application output</option>
                        </select>
                    </div>
                    <pre class="log-output" aria-live="polite">Waiting for server activity...</pre>
                    <div class="console-stream-status"><i></i> Platform events and application output · Auto-follow enabled</div>
                </section>
                <aside class="console-resource-rail">
                    <div id="console-resource-grid" class="console-metric-grid">
                        <div class="console-resource-empty">Loading resource data…</div>
                    </div>
                </aside>
                </div>
                <section class="console-history-section">
                    <div class="console-history-header"><div><strong>History</strong><span>Resource samples collected during this console session</span></div><span class="console-history-note">SESSION HISTORY</span></div>
                    <div id="console-history-grid" class="console-history-grid"><div class="console-chart-empty">Collecting resource samples…</div></div>
                </section>
                <p id="console-resource-status" class="console-resource-updated">Waiting for resource data…</p>
                </div>
            `;

            await Promise.all([
                loadBotLogs(),
                loadBotConsoleResources()
            ]);
        } else if (detailMode === "terminal") {
            const bot = bots.find(item => item.id === activeBotId);
            target.innerHTML = `
                <div class="console-screen terminal-screen">
                    <header class="console-workspace-header">
                        <div class="console-workspace-brand"><strong>NEXHOST</strong><span>Container Terminal</span></div>
                        <div class="console-workspace-actions">
                            <span class="console-header-live"><i></i> DOCKER ISOLATED</span>
                            <button type="button" class="console-screen-close" data-close="details-modal" aria-label="Close terminal">×</button>
                        </div>
                    </header>
                    <section class="console-server-overview terminal-server-overview">
                        <div class="console-server-identity">
                            <div class="console-server-title-row"><h2>${escapeHTML(bot ? bot.name : "Server")}</h2><span class="console-live-state">CONTAINER TERMINAL</span></div>
                            <div class="console-server-meta"><span>SERVER CONTAINER</span><span>Working directory: <strong>/app</strong></span><span>Runs as unprivileged user</span></div>
                        </div>
                    </section>
                    <section class="console-terminal-card console-command-terminal terminal-standalone">
                        <div class="console-terminal-heading">
                            <span><i class="console-terminal-dot"></i> CONTAINER TERMINAL · /APP</span>
                            <button type="button" class="terminal-clear-btn" data-terminal-action="clear">Clear</button>
                        </div>
                        <pre id="bot-terminal-output" class="bot-terminal-output" aria-live="polite">NEXHOST isolated container terminal.
Commands run as the server's unprivileged container user.
Each command starts in /app. Use: cd folder && command

</pre>
                        <form id="bot-terminal-form" class="bot-terminal-form">
                            <label for="bot-terminal-command">/app $</label>
                            <input id="bot-terminal-command" type="text" placeholder="Checking runtime..."
                                autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="1500"
                                aria-label="Command to run inside this server container" disabled>
                            <button id="bot-terminal-submit" type="submit" disabled>Run</button>
                        </form>
                        <p id="bot-terminal-status-note" class="bot-terminal-note">Checking isolated terminal availability...</p>
                    </section>
                    <p class="console-terminal-safety">Commands execute only inside this bot's managed Docker container. Each command starts in /app.</p>
                </div>
            `;
            await loadBotTerminalStatus(activeBotId);
        } else if (detailMode === "deployments") {
            const gitServer = servers.find(item => item.id === activeBotId) || {};
            if (gitServer.source_type === "github" && typeof window.loadGitWorkspace === "function") {
                await window.loadGitWorkspace(target);
                return;
            }
            const result = await api(
                `/bots/${encodeURIComponent(activeBotId)}/deployments`
            );

            const serverSource = servers.find(item => item.id === activeBotId) || {};
            const githubSource = serverSource.source_type === "github";
            target.innerHTML = `
                <div class="deployments-history-heading">
                    <h3>Deployments</h3>
                    <p class="muted">Review deployment records and manage the connected GitHub branch.</p>
                </div>
                ${githubSource ? `
                    <section class="server-overview-section deployment-settings-panel">
                        <div class="server-overview-section-heading"><h3>Git deployment settings</h3><span class="muted">Saved to this server</span></div>
                        <form id="server-git-branch-form" class="server-git-branch-form">
                            <label for="server-git-branch">GitHub branch</label>
                            <div class="server-git-branch-controls">
                                <input id="server-git-branch" name="branch" maxlength="120" value="${escapeHTML(serverSource.source_branch || "main")}" required>
                                <button class="primary-btn" type="submit">Save branch</button>
                            </div>
                            <p class="muted">NEXHOST verifies that the branch exists before saving it. Redeployment is manual and requires the server to be stopped.</p>
                        </form>
                        <button class="secondary-btn" type="button" data-redeploy-latest="${escapeHTML(activeBotId)}">↻ Redeploy latest commit</button>
                    </section>
                ` : `
                    <section class="server-overview-section">
                        <h3>Git deployment settings</h3>
                        <p class="muted">Connect a GitHub repository to enable branch selection and latest-commit redeployment.</p>
                        <button class="primary-btn" type="button" data-server-connect-github="${escapeHTML(activeBotId)}">Connect GitHub repository</button>
                    </section>
                `}
            ` + (result.deployments.length
                ? result.deployments.map(deployment => `
                    <div class="deployment-row">
                        <div>
                            <strong>Version ${escapeHTML(deployment.version)}</strong>
                            <div class="bot-meta">${escapeHTML(deployment.created_at)}</div>
                            ${deployment.source_type === "git" ? `
                                <div class="bot-meta">
                                    GitHub: ${escapeHTML(deployment.repo_url || "")}
                                </div>
                                <div class="bot-meta">
                                    Branch: ${escapeHTML(deployment.branch || "")}
                                </div>
                                <div class="bot-meta">
                                    Commit: ${escapeHTML(deployment.commit_sha || "")}
                                </div>
                            ` : ""}
                        </div>
                        ${statusBadge(deployment.status)}
                        <button class="small-btn" data-action="rollback"
                            data-id="${escapeHTML(activeBotId)}"
                            data-deployment-id="${escapeHTML(deployment.id)}">
                            Rollback
                        </button>
                    </div>
                `).join("")
                : `<p class="muted">No deployments found.</p>`);
        } else if (detailMode === "files") {
            await loadFileManager();
        

    }
    } catch (error) {
        target.textContent = error.message;
    }
}

async function loadAllDeployments() {
    const target = $("#deployment-list");
    target.innerHTML = `<p class="muted">Loading...</p>`;

    try {
        const results = await Promise.all(
            bots.map(async bot => {
                const result = await api(`/bots/${encodeURIComponent(bot.id)}/deployments`);
                return result.deployments.map(deployment => ({
                    ...deployment,
                    botName: bot.name,
                    botId: bot.id
                }));
            })
        );

        const deployments = results.flat().sort((a, b) =>
            String(b.created_at).localeCompare(String(a.created_at))
        );

        target.innerHTML = deployments.length
            ? deployments.map(item => `
                <div class="deployment-row">
                    <div>
                        <strong>${escapeHTML(item.botName)} — Version ${escapeHTML(item.version)}</strong>
                        <div class="bot-meta">${escapeHTML(item.created_at)}</div>
                    </div>
                    ${statusBadge(item.status)}
                    <button class="small-btn" data-action="rollback"
                        data-id="${escapeHTML(item.botId)}"
                        data-deployment-id="${escapeHTML(item.id)}">
                        Rollback
                    </button>
                </div>
            `).join("")
            : `<p class="muted">No deployments yet.</p>`;
    } catch (error) {
        target.textContent = error.message;
    }
}

async function checkSession() {
    if (!token) {
        showAuth();
        showAuthPanel("login");
        return;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);

    try {
        const result = await api("/auth/me", { signal: controller.signal });
        if (!result?.user) {
            throw new Error("The session response did not include an account.");
        }

        currentUser = result.user;
        loadResourceHistory();
        await showDashboard();
    } catch (error) {
        // A network/database restart must not leave the initial loading screen
        // visible indefinitely or erase a still-valid token.
        if (error.name === "AbortError") {
            console.error("[SESSION] Restore request timed out.");
            showAuth();
            showAuthPanel("login");
            $("#auth-error").textContent =
                "NEXHOST could not restore your session. The server may still be starting. Please sign in again or reload this page.";
            return;
        }

        if (error.status === 401 || error.status === 403) {
            logout(false);
            showAuthPanel("login");
            return;
        }

        console.error("[SESSION] Restore failed:", error);
        showAuth();
        showAuthPanel("login");
        $("#auth-error").textContent =
            "Unable to restore your session. Check that the NEXHOST server is running, then try again.";
    } finally {
        clearTimeout(timeout);
        $("#session-loading")?.classList.add("hidden");
    }
}

function closeMobileNav() {
    const dashboard = $("#dashboard");
    const sidebar = $("#main-sidebar");
    const overlay = $("#mobile-nav-overlay");
    const menuButton = $("#mobile-menu-toggle");

    dashboard.classList.remove("mobile-nav-open");
    sidebar?.classList.remove("is-open");
    document.body.classList.remove("nav-open");

    if (overlay) overlay.classList.add("hidden");

    if (menuButton) {
        menuButton.setAttribute("aria-expanded", "false");
        menuButton.setAttribute("aria-label", "Open navigation");
    }
}

function toggleMobileNav() {
    const dashboard = $("#dashboard");
    const sidebar = $("#main-sidebar");
    const overlay = $("#mobile-nav-overlay");
    const menuButton = $("#mobile-menu-toggle");

    const isOpen = !dashboard.classList.contains("mobile-nav-open");
    dashboard.classList.toggle("mobile-nav-open", isOpen);
    sidebar?.classList.toggle("is-open", isOpen);
    document.body.classList.toggle("nav-open", isOpen);

    if (overlay) overlay.classList.toggle("hidden", !isOpen);

    if (menuButton) {
        menuButton.setAttribute("aria-expanded", String(isOpen));
        menuButton.setAttribute(
            "aria-label",
            isOpen ? "Close navigation" : "Open navigation"
        );
    }
}

document.addEventListener("submit", async event => {
    const startupForm = event.target.closest("#server-startup-form");
    if (startupForm) {
        event.preventDefault();
        const submit = startupForm.querySelector("button[type='submit']");
        submit.disabled = true;
        try {
            const runtime = $("#startup-runtime").value;
            const result = await api(`/bots/${encodeURIComponent(activeBotId)}/config`, {
                method: "PUT",
                body: { runtime, entryFile: $("#startup-entry-file").value.trim(),
                    nodeVersion: $("#startup-node-version").value,
                    pythonVersion: $("#startup-python-version").value, startupArgs: [] }
            });
            notify(result.message || "Startup settings saved.", "success");
            await loadBots(); await loadStartupSettings();
        } catch (error) {
            notify(error.message || "Unable to save startup settings.", "error");
        } finally { submit.disabled = false; }
        return;
    }
    const form = event.target.closest("#server-git-branch-form");
    if (!form) return;
    event.preventDefault();
    const branchInput = form.querySelector("[name='branch']");
    const saveButton = form.querySelector("button[type='submit']");
    saveButton.disabled = true;
    try {
        const result = await api("/servers/" + encodeURIComponent(activeBotId) + "/source/branch", {
            method: "PATCH",
            body: JSON.stringify({ branch: branchInput.value.trim() })
        });
        notify(result.message || "GitHub branch saved.", "success");
        await Promise.all([loadServers(), loadBots()]);
        await loadDetails();
    } catch (error) {
        notify(error.message || "Unable to save GitHub branch.", "error");
    } finally {
        saveButton.disabled = false;
    }
});

document.addEventListener("input", event => {
    if (event.target.id === "console-log-search") {
        consoleLogQuery = event.target.value || "";
        renderFilteredConsoleLogs();
    }
});

document.addEventListener("change", event => {
    if (event.target.id === "console-log-level") {
        consoleLogLevel = event.target.value || "all";
        renderFilteredConsoleLogs();
    }
});

document.addEventListener("input", event => {
    if (event.target.id === "activity-search") renderActivity();
});

document.addEventListener("change", event => {
    if (event.target.matches("#activity-server-filter, #activity-severity-filter")) renderActivity();
    if (event.target.id === "activity-limit") loadActivity();
});

document.addEventListener("click", async event => {
    if (event.target.closest("#notification-center-btn")) {
        switchView("notifications");
        return;
    }

    const readNotification = event.target.closest("[data-notification-read]");
    if (readNotification) {
        await markNotificationRead(readNotification.dataset.notificationRead);
        return;
    }

    if (event.target.closest("#mark-all-notifications-read")) {
        await markAllNotificationsRead();
        return;
    }

    if (event.target.closest("#refresh-usage-btn")) {
        await loadUsage();
        return;
    }

    if (event.target.closest("#refresh-activity-btn, #retry-activity-btn")) {
        await loadActivity();
        return;
    }

    const supportButton = event.target.closest("[data-contact-support]");
    if (supportButton) {
        event.preventDefault();
        await openSupportContact();
        return;
    }

    const menuToggle = event.target.closest("[data-server-menu-toggle]");
    if (menuToggle) {
        const menu = menuToggle.parentElement.querySelector(".server-menu");
        const open = menu?.classList.contains("hidden");
        document.querySelectorAll(".server-menu").forEach(item => item.classList.add("hidden"));
        document.querySelectorAll("[data-server-menu-toggle]").forEach(item => item.setAttribute("aria-expanded", "false"));
        if (menu && open) {
            menu.classList.remove("hidden");
            menuToggle.setAttribute("aria-expanded", "true");
        }
        return;
    }
    const renameButton = event.target.closest("[data-server-rename]");
    if (renameButton) {
        const server = servers.find(item => item.id === renameButton.dataset.serverRename);
        if (!server) return;
        const name = prompt("Enter a new server name (3–80 characters):", server.name);
        if (name === null || name.trim() === server.name) return;
        if (name.trim().length < 3 || name.trim().length > 80) {
            notify("Server name must be 3–80 characters.");
            return;
        }
        try {
            const result = await api("/servers/" + encodeURIComponent(server.id), {
                method: "PATCH",
                body: { name: name.trim() }
            });
            notify(result.message || "Server renamed.");
            await loadServers();
        } catch (error) { notify(error.message); }
        return;
    }
    if (!event.target.closest(".server-menu-wrap")) {
        document.querySelectorAll(".server-menu").forEach(item => item.classList.add("hidden"));
        document.querySelectorAll("[data-server-menu-toggle]").forEach(item => item.setAttribute("aria-expanded", "false"));
    }
    const githubButton = event.target.closest("[data-server-connect-github]");
    if (githubButton) {
        $("#connect-github-server-id").value = githubButton.dataset.serverConnectGithub;
        $("#server-source-modal").classList.remove("hidden");
        return;
    }
    const retryButton = event.target.closest("[data-server-retry]");
    if (retryButton) {
        retryServerInstallation(retryButton.dataset.serverRetry);
        return;
    }
    const redeployButton = event.target.closest("[data-redeploy-latest]");
    if (redeployButton) {
        redeployLatest(redeployButton.dataset.redeployLatest, redeployButton);
        return;
    }
    const deleteButton = event.target.closest("[data-server-delete]");
    if (deleteButton) {
        deleteServer(deleteButton.dataset.serverDelete);
        return;
    }
    const uploadTrigger = event.target.closest("[data-server-upload-trigger]");
    if (uploadTrigger) {
        uploadTrigger.closest(".server-card")?.querySelector("[data-server-source-upload]")?.click();
        return;
    }
    const serverAction = event.target.closest("[data-server-action]");
    if (serverAction) {
        runServerAction(serverAction.dataset.serverId, serverAction.dataset.serverAction);
        return;
    }
    const serverOverview = event.target.closest("[data-server-overview]");
    if (serverOverview) {
        openDetails(serverOverview.dataset.serverOverview, "overview");
        return;
    }
    const serverFiles = event.target.closest("[data-server-files]");
    if (serverFiles) {
        activeBotId = serverFiles.dataset.serverFiles;
        fileManagerPath = "";
        editingFilePath = "";
        openDetails(activeBotId, "files");
        return;
    }
    const serverConsole = event.target.closest("[data-server-console]");
    if (serverConsole) {
        activeBotId = serverConsole.dataset.serverConsole;
        openDetails(activeBotId, "logs");
        return;
    }
    if (event.target.closest("#mobile-nav-overlay")) {
        closeMobileNav();
        return;
    }

    const toggle = event.target.closest("[data-toggle-password]");
    if (toggle) {
        const field = document.getElementById(toggle.dataset.togglePassword);
        if (field) {
            const visible = field.type === "password";
            field.type = visible ? "text" : "password";
            toggle.setAttribute("aria-label", visible ? "Hide password" : "Show password");
            toggle.setAttribute("aria-pressed", String(visible));
        }
    }
    const authTab = event.target.closest("[data-auth]");
    if (authTab) setAuthMode(authTab.dataset.auth);

    const nav = event.target.closest("[data-view]");
    if (nav) switchView(nav.dataset.view, { pushHistory: true });
    if (nav) closeMobileNav();

    const close = event.target.closest("[data-close]");
    if (close) {
        // Console and Terminal are focused screens inside the server workspace.
        // Their own X controls return to the previous server section.
        if (
            close.dataset.close === "details-modal" &&
            close.classList.contains("console-screen-close") &&
            ["logs", "terminal"].includes(detailMode)
        ) {
            const previousMode = detailModeHistory.pop();
            if (previousMode && ["overview", "logs", "terminal", "files", "startup", "deployments"].includes(previousMode)) {
                detailMode = previousMode;
            } else {
                $("#details-modal").classList.add("hidden");
                detailModeHistory = [];
                saveRefreshWorkspace();
                return;
            }
            document.querySelectorAll(".detail-tab").forEach(button => {
                const active = button.dataset.detail === detailMode;
                button.classList.toggle("active", active);
                button.setAttribute("aria-selected", String(active));
            });
            loadDetails();
            saveRefreshWorkspace();
            return;
        }

        $(`#${close.dataset.close}`).classList.add("hidden");
        if (close.dataset.close === "details-modal") {
            detailModeHistory = [];
            saveRefreshWorkspace();
        }
    }

    const detailTab = event.target.closest("[data-detail]");
    if (detailTab) {
        const nextMode = detailTab.dataset.detail;
        if (nextMode !== detailMode) {
            pushNexhostNavigationState();
            detailModeHistory.push(detailMode);
        }
        detailMode = nextMode;
        document.querySelectorAll(".detail-tab").forEach(button => {
            const active = button.dataset.detail === detailMode;
            button.classList.toggle("active", active);
            button.setAttribute("aria-selected", String(active));
        });
        loadDetails();
    }


    const fmAction = event.target.closest("[data-fm-action]");
    if (fmAction) {
        const action = fmAction.dataset.fmAction;

        if (action === "refresh") {
            refreshFileList();
        } else if (action === "upload") {
            $("#fm-upload-input")?.click();
        } else if (action === "create-file") {
            const name = prompt("New file name (extensions are optional; names like .env are allowed):");
            if (name === null) return;
            const cleanName = name.trim();
            if (!cleanName) {
                notify("Enter a file name.");
                return;
            }
            const newPath = [fileManagerPath, cleanName].filter(Boolean).join("/");
            try {
                await api(fileManagerUrl("files/create"), {
                    method: "POST",
                    body: JSON.stringify({ path: newPath, content: "" })
                });
                notify("File created. You can now edit it.");
                await refreshFileList();
                await openFileEditor(newPath);
            } catch (error) {
                notify(error.message || "Unable to create file.");
            }
        } else if (action === "breadcrumb") {
            fileManagerPath = fmAction.dataset.path || "";
            saveRefreshWorkspace();
            refreshFileList();
        } else if (action === "open-folder") {
            if (!fmAction.disabled) {
                fileManagerPath = [fileManagerPath, fmAction.dataset.name]
                    .filter(Boolean).join("/");
                saveRefreshWorkspace();
                refreshFileList();
            }
        }
        else if (action === "rename") {
            const oldName = fmAction.dataset.name;
            const nextName = prompt("Enter the new file or folder name (extensions are optional; names like .env are allowed):", oldName);
            if (nextName === null || !nextName.trim() || nextName.trim() === oldName) return;
            try {
                await api(fileManagerUrl("file"), {
                    method: "PATCH",
                    body: JSON.stringify({
                        path: [fileManagerPath, oldName].filter(Boolean).join("/"),
                        newName: nextName.trim()
                    })
                });
                notify("Renamed successfully.");
                await refreshFileList();
            } catch (error) { notify(error.message); }
        } else if (action === "delete") {
            const name = fmAction.dataset.name;
            const isDirectory = fmAction.dataset.type === "directory";
            if (!confirm("Delete " + (isDirectory ? "folder and all its contents" : "file") + ' "' + name + '"?')) return;
            try {
                await api(fileManagerUrl("file", {
                    path: [fileManagerPath, name].filter(Boolean).join("/")
                }), { method: "DELETE" });
                notify("Deleted successfully.");
                await refreshFileList();
            } catch (error) { notify(error.message); }
        } else if (action === "delete-all") {
            if (!confirm("Delete ALL accessible files and folders in this server? This cannot be undone.")) return;
            try {
                await api(fileManagerUrl("files"), { method: "DELETE" });
                fileManagerPath = "";
                editingFilePath = "";
                notify("All accessible files and folders deleted.");
                await refreshFileList();
            } catch (error) { notify(error.message); }
        }
    }

    if (fmAction?.dataset.fmAction === "open-file") {
        const path = [fileManagerPath, fmAction.dataset.name]
            .filter(Boolean).join("/");
        openFileEditor(path);
    } else if (fmAction?.dataset.fmAction === "editor-save") {
        saveFileEditor();
    } else if (fmAction?.dataset.fmAction === "editor-back") {
        refreshFileList();
    }

    const terminalAction = event.target.closest("[data-terminal-action]");
    if (terminalAction?.dataset.terminalAction === "clear") {
        const terminalOutput = $("#bot-terminal-output");
        if (terminalOutput) terminalOutput.textContent = "";
    }

    const logAction = event.target.closest("[data-log-action]");
    if (logAction) {
        const action = logAction.dataset.logAction;

        if (action === "refresh-toggle") {
            logAutoRefresh = !logAutoRefresh;
            logAction.textContent = logAutoRefresh ? "Pause" : "Resume";
            logAction.setAttribute("aria-pressed", String(!logAutoRefresh));
            const status = $("#log-refresh-status");
            if (status) status.textContent = logAutoRefresh ? "AUTO-REFRESH: ON" : "AUTO-REFRESH: PAUSED";
            if (logAutoRefresh) loadBotLogs();
        } else if (action === "follow-toggle") {
            consoleAutoFollow = !consoleAutoFollow;
            logAction.textContent = consoleAutoFollow ? "Follow: ON" : "Follow: OFF";
            logAction.setAttribute("aria-pressed", String(consoleAutoFollow));
            if (consoleAutoFollow) {
                const output = $("#details-content").querySelector(".log-output");
                if (output) output.scrollTop = output.scrollHeight;
            }
        } else if (action === "copy") {
            await copyConsoleOutput($("#details-content").querySelector(".log-output"));
        } else if (action === "clear") {
            logRequestRunning = true;
            logAction.disabled = true;
            try {
                await api(`/bots/${encodeURIComponent(activeBotId)}/logs`, { method: "DELETE" });
                const output = $("#details-content").querySelector(".log-output");
                consoleRawLogText = "";
                if (output) output.textContent = "";
                const status = $("#log-refresh-status");
                if (status) status.textContent = "LOGS CLEARED";
                notify("Console logs cleared.");
            } catch (error) {
                notify(error.message || "Unable to clear console logs.");
            } finally {
                logRequestRunning = false;
                logAction.disabled = false;
            }
        }
    }

    const action = event.target.closest("[data-action]");
    if (action) {
        const { id } = action.dataset;

        if (action.dataset.action === "env-delete") {
            deleteBotEnvironmentVariable(action.dataset.name);
        } else if (["start", "stop", "restart"].includes(action.dataset.action)) {
            processAction(id, action.dataset.action);
        } else if (action.dataset.action === "rollback") {
            rollbackBot(id, action.dataset.deploymentId);
        } else if (action.dataset.action === "delete") {
            deleteBot(id);
        } else if (action.dataset.action === "details") {
            openDetails(id, "logs");
        } else if (action.dataset.action === "deployments") {
            openDetails(id, "deployments");
        } else if (action.dataset.action === "upload") {
            const card = action.closest(".bot-card");
            const input = card?.querySelector("[data-upload-id]");

            if (input) input.click();
            else notify("Unable to open the ZIP file selector.");



        }
    }
});


document.addEventListener("change", async event => {
    if (event.target.id !== "fm-upload-input") return;
    const file = event.target.files?.[0];
    if (!file) return;

    const input = event.target;
    const form = new FormData();
    form.append("file", file);
    form.append("path", fileManagerPath || "");

    const uploadButton = document.querySelector('[data-fm-action="upload"]');
    if (uploadButton) {
        uploadButton.disabled = true;
        uploadButton.textContent = "Uploading…";
    }

    try {
        const result = await api(fileManagerUrl("files/upload"), {
            method: "POST",
            body: form
        });
        notify(result.message || "File uploaded.");
        await refreshFileList();
    } catch (error) {
        notify(error.message || "Unable to upload file.");
    } finally {
        input.value = "";
        if (uploadButton) {
            uploadButton.disabled = false;
            uploadButton.textContent = "Upload";
        }
    }
});

document.addEventListener("submit", async event => {
    if (event.target.id === "bot-terminal-form") {
        await submitBotTerminalCommand(event);
        return;
    }

    if (event.target.id === "runtime-config-form") {
        event.preventDefault();
        const runtime = $("#config-runtime").value;
        const entryFile = $("#config-entry-file").value.trim();
        const startupArgs = $("#startup-args").value.split(/\r?\n/).filter(arg => arg.length > 0);
        const payload = {
            runtime,
            entryFile,
            nodeVersion: $("#config-node-version").value,
            pythonVersion: $("#config-python-version").value
        };
        try {
            await api(`/bots/${encodeURIComponent(activeBotId)}/config`, {
                method: "PUT",
                body: { ...payload, startupArgs }
            });
            notify("Runtime and startup settings saved. Restart when ready to apply them.");
            await loadDetails();
        } catch (error) {
            notify(error.message || "Unable to save runtime settings.");
        }
    }

    if (event.target.id === "environment-config-form") {
        event.preventDefault();
        const name = $("#environment-name").value.trim();
        const value = $("#environment-value").value;
        if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)) {
            notify("Enter a valid environment variable name.");
            return;
        }
        try {
            const result = await api(`/bots/${encodeURIComponent(activeBotId)}/config/environment`, {
                method: "PUT",
                body: { variables: { [name]: value } }
            });
            notify(result.message || "Variable encrypted and saved. Restart when ready.");
            await loadDetails();
        } catch (error) {
            notify(error.message);
        }
    }

});

document.addEventListener("keydown", event => {
    if (event.target.id !== "bot-terminal-command") return;

    if (event.key === "ArrowUp" && terminalCommandHistory.length) {
        event.preventDefault();
        terminalHistoryIndex = Math.max(0, terminalHistoryIndex - 1);
        event.target.value = terminalCommandHistory[terminalHistoryIndex] || "";
    } else if (event.key === "ArrowDown") {
        event.preventDefault();
        terminalHistoryIndex = Math.min(terminalCommandHistory.length, terminalHistoryIndex + 1);
        event.target.value = terminalCommandHistory[terminalHistoryIndex] || "";
    }
});

document.addEventListener("change", event => {
    if (event.target.id === "env-file-import") {
        importEnvironmentFile(event.target.files?.[0]);
        event.target.value = "";
        return;
    }
    if (event.target.matches("[data-server-source-upload]")) {
        const card = event.target.closest(".server-card");
        const server = servers.find(item => card && card.querySelector("h3")?.textContent === item.name);
        if (server) uploadServerSource(server.id, event.target.files);
        event.target.value = "";
        return;
    }
    if (event.target.matches("[data-upload-id]")) {
        uploadBot(event.target.dataset.uploadId, event.target.files);
        event.target.value = "";
    }
});

$("#auth-form").addEventListener("submit", submitAuth);
$("#verify-email-form").addEventListener("submit", submitVerifyEmail);
$("#resend-verification-code").addEventListener("click", resendVerificationCode);
$("#forgot-password-form").addEventListener("submit", submitForgotPassword);
$("#reset-password-form").addEventListener("submit", submitResetPassword);
$("#change-password-form").addEventListener("submit", submitChangePassword);
$("#delete-account-form").addEventListener("submit", submitDeleteAccount);

$("#forgot-password-link").addEventListener("click", () => {
    $("#forgot-email").value = $("#auth-email").value.trim();
    $("#forgot-error").textContent = "";
    showAuthPanel("forgot");
});

document.querySelectorAll("[data-auth-back]").forEach(button => {
    button.addEventListener("click", () => {
        setAuthMode("login");
    });
});

$("#create-server-form").addEventListener("submit", createServer);
$("#connect-github-form").addEventListener("submit", connectGitHubSource);
$("#support-ticket-form").addEventListener("submit", submitSupportTicket);
$("#refresh-support-tickets").addEventListener("click", loadSupportTickets);

document.querySelector("[data-open-server-catalogue]")?.addEventListener("click", () => {
    switchView("server-hosting");
    closeMobileNav();
});

$("#server-hosting-create-free")?.addEventListener("click", () => {
    $("#server-modal").classList.remove("hidden");
});

$("#server-type").addEventListener("change", event => {
    const requiresIngress = ["web", "api"].includes(event.target.value);
    $("#server-web-warning").classList.toggle("hidden", !requiresIngress);
});

$("#logout-btn").addEventListener("click", () => logout(true));

$("#mobile-menu-toggle").addEventListener("click", toggleMobileNav);

$("#mobile-nav-overlay").addEventListener("click", closeMobileNav);


$("#theme-select").addEventListener("change", event => {
    currentSettings.theme =
        event.target.value === "light" ? "light" : "dark";

    applySettings();
    showSettingsFeedback("Theme preview changed. Save to keep it.");
});

$("#resource-toggle").addEventListener("change", event => {
    currentSettings.resources = event.target.checked;

    applySettings();
    showSettingsFeedback(
        "Display preference changed. Save to keep it."
    );
});

$("#hosting-health-toggle").addEventListener("change", event => {
    currentSettings.hostingHealth = event.target.checked;
    applySettings();
    showSettingsFeedback("Hosting Health display updated. Save to keep it.");
});

$("#resource-history-toggle").addEventListener("change", event => {
    currentSettings.resourceHistory = event.target.checked;
    applySettings();
    showSettingsFeedback("Resource History display updated. Save to keep it.");
});

$("#compact-layout-toggle").addEventListener("change", event => {
    currentSettings.compactLayout = event.target.checked;
    applySettings();
    showSettingsFeedback("Layout preview changed. Save to keep it.");
});

$("#reduced-motion-toggle").addEventListener("change", event => {
    currentSettings.reducedMotion = event.target.checked;
    applySettings();
    showSettingsFeedback("Motion preference updated. Save to keep it.");
});

$("#notify-server-toggle").addEventListener("change", event => {
    currentSettings.notifyServer = event.target.checked;
    showSettingsFeedback("Server alert preference updated. Save to keep it.");
});
$("#notify-deployment-toggle").addEventListener("change", event => {
    currentSettings.notifyDeployment = event.target.checked;
    showSettingsFeedback("Deployment notification preference updated. Save to keep it.");
});
$("#notify-resource-toggle").addEventListener("change", event => {
    currentSettings.notifyResource = event.target.checked;
    showSettingsFeedback("Resource warning preference updated. Save to keep it.");
});

$("#save-settings").addEventListener("click", saveSettings);
$("#reset-settings").addEventListener("click", resetSettings);


const oauthParams = new URLSearchParams(window.location.hash.slice(1));
const oauthToken = oauthParams.get("oauth_token");
const oauthError = oauthParams.get("oauth_error");

if (oauthToken || oauthError) {
    window.history.replaceState(
        null,
        "",
        window.location.pathname + window.location.search
    );
}

if (oauthToken) {
    token = oauthToken;
    localStorage.setItem(TOKEN_KEY, token);
}

loadSavedSettings();

if (oauthToken) {
    checkSession();
    notify("Signed in successfully.");
} else if (oauthError) {
    showAuth();
    showAuthPanel("login");
    notify(oauthError);
} else if (new URLSearchParams(window.location.search).has("token")) {
    showAuth();
    showAuthPanel("reset");
} else {
    checkSession();
}

setInterval(() => {
    if (token && !$("#dashboard").classList.contains("hidden")) {
        loadBots();
        loadServers();
        loadServerUptime();
    }
}, 5000);

setInterval(() => {
    if (token && !$("#dashboard").classList.contains("hidden")) {
        loadDashboardExtras();
    }
}, 60000);


setInterval(() => {
    if (token && !$("#dashboard").classList.contains("hidden")) {
        loadResources();

        if (
            !$("#details-modal").classList.contains("hidden") &&
            detailMode === "logs"
        ) {
            if (logAutoRefresh) loadBotLogs();
            loadBotConsoleResources();
        }
    }
}, 3000);



/* NEXHOST PRIVATE OWNER DASHBOARD */

function paymentReconciliationMethodLabel(method) {
    return ({ bank: "Bank", crypto: "Crypto", mtn_momo: "MTN MoMo", orange_money: "Orange Money" })[method] || method || "—";
}

async function loadPaymentReconciliation() {
    const target = $("#payment-reconciliation-list");
    if (!target) return;
    target.innerHTML = '<tr><td colspan="8">Loading payment orders…</td></tr>';
    const method = $("#payment-reconciliation-method")?.value || "all";
    const status = $("#payment-reconciliation-status")?.value || "all";
    try {
        const result = await api("/billing/admin/reconciliation?method=" + encodeURIComponent(method) + "&status=" + encodeURIComponent(status));
        const orders = Array.isArray(result.orders) ? result.orders : [];
        if (!orders.length) {
            target.innerHTML = '<tr><td colspan="8">No payment orders match these filters.</td></tr>';
            return;
        }
        target.innerHTML = orders.map(order => {
            const verified = order.verified_at ? new Date(order.verified_at).toLocaleString() : "Not verified";
            return "<tr><td><code>" + escapeHTML(order.id) + "</code></td><td><code>" + escapeHTML(order.owner_id) + "</code></td><td>" + escapeHTML(order.plan_name) + "</td><td>" + escapeHTML(billingMoney(order.amount_minor, order.currency)) + "</td><td>" + escapeHTML(paymentReconciliationMethodLabel(order.payment_method)) + "</td><td><span class=\"billing-order-status " + escapeHTML(order.status) + "\">" + escapeHTML(order.status) + "</span></td><td>" + escapeHTML(order.provider_reference || "—") + "</td><td>" + escapeHTML(verified) + "</td></tr>";
        }).join("");
    } catch (error) {
        target.innerHTML = '<tr><td colspan="8">Unable to load payment orders: ' + escapeHTML(error.message) + '</td></tr>';
    }
}

document.addEventListener("click", event => {
    if (event.target.closest("#payment-reconciliation-refresh")) loadPaymentReconciliation();
});
document.addEventListener("change", event => {
    if (event.target.matches("#payment-reconciliation-method, #payment-reconciliation-status")) loadPaymentReconciliation();
});

async function loadOwnerDashboard() {
    if (!currentUser || currentUser.role !== "admin") {
        switchView("overview");
        return;
    }

    const customerList = $("#owner-customers-list");
    const ticketList = $("#owner-tickets-list");
    const restrictedList = $("#owner-restricted-emails-list");

    customerList.innerHTML = '<tr><td colspan="7">Loading registered users...</td></tr>';
    ticketList.innerHTML = '<tr><td colspan="6">Loading tickets...</td></tr>';
    if (restrictedList) restrictedList.innerHTML = '<tr><td colspan="5">Loading restricted addresses...</td></tr>';

    try {
        const result = await api("/support/owner/dashboard");
        const stats = result.statistics || {};

        $("#owner-total").textContent = stats.total_tickets || 0;
        $("#owner-open").textContent = stats.open_tickets || 0;
        $("#owner-progress").textContent = stats.in_progress_tickets || 0;
        $("#owner-resolved").textContent = stats.resolved_tickets || 0;
        $("#owner-closed").textContent = stats.closed_tickets || 0;
        $("#owner-customers").textContent = stats.total_customers || 0;

        const dateText = value => {
            if (!value) return "Unavailable";
            const date = new Date(value.replace(" ", "T") + "Z");
            return Number.isNaN(date.getTime())
                ? escapeHTML(value)
                : escapeHTML(date.toLocaleDateString());
        };

        if (!result.customers || !result.customers.length) {
            customerList.innerHTML =
                '<tr><td colspan="7">No registered accounts yet.</td></tr>';
        } else {
            customerList.innerHTML = result.customers.map(customer => {
                const isSelf = customer.id === currentUser.id;
                const isAdmin = customer.role === "admin";
                const banned = Boolean(customer.banned_at);
                const actions = isSelf
                    ? '<span class="muted">Current account</span>'
                    : isAdmin
                        ? '<span class="muted">Admin protected</span>'
                        : banned
                            ? `<button class="small-btn" data-owner-unban="${escapeHTML(customer.id)}">Unban</button> <button class="small-btn danger" data-owner-delete="${escapeHTML(customer.id)}" data-owner-email="${escapeHTML(customer.email)}">Delete</button>`
                            : `<button class="small-btn" data-owner-ban="${escapeHTML(customer.id)}">Ban</button> <button class="small-btn danger" data-owner-delete="${escapeHTML(customer.id)}" data-owner-email="${escapeHTML(customer.email)}">Delete</button>`;
                return `
                    <tr>
                        <td>${escapeHTML(customer.username || "—")}</td>
                        <td>${escapeHTML(customer.email)}</td>
                        <td>${escapeHTML(customer.role)}</td>
                        <td>${dateText(customer.created_at)}</td>
                        <td>${Number(customer.ticket_count) || 0}</td>
                        <td>${banned ? '<span class="status stopped">Banned</span>' : '<span class="status running">Active</span>'}</td>
                        <td>${actions}</td>
                    </tr>
                `;
            }).join("");
        }

        if (restrictedList) {
            if (!result.restrictedEmails || !result.restrictedEmails.length) {
                restrictedList.innerHTML = '<tr><td colspan="5">No email addresses are currently restricted.</td></tr>';
            } else {
                restrictedList.innerHTML = result.restrictedEmails.map(item => `
                    <tr>
                        <td>${escapeHTML(item.email)}</td>
                        <td>${escapeHTML(item.action === "delete" ? "Deleted account" : "Banned account")}</td>
                        <td>${escapeHTML(item.reason || "Possible violation of NEXHOST Terms of Service or platform safety requirements.")}</td>
                        <td>${dateText(item.created_at)}</td>
                        <td><button class="small-btn" data-owner-grant="${escapeHTML(item.email)}">Grant access</button></td>
                    </tr>
                `).join("");
            }
        }

        if (!result.recentTickets || !result.recentTickets.length) {
            ticketList.innerHTML =
                '<tr><td colspan="6">No support tickets yet.</td></tr>';
        } else {
            ticketList.innerHTML = result.recentTickets.map(ticket => `
                <tr>
                    <td>${escapeHTML(ticket.user_email)}</td>
                    <td>${escapeHTML(ticket.subject)}</td>
                    <td>${escapeHTML(ticket.priority)}</td>
                    <td>${supportStatusBadge(ticket.status)}</td>
                    <td>${Number(ticket.message_count) || 0}</td>
                    <td>
                        <select data-owner-status aria-label="Ticket status">
                            <option value="open" ${ticket.status === "open" ? "selected" : ""}>Open</option>
                            <option value="in_progress" ${ticket.status === "in_progress" ? "selected" : ""}>In Progress</option>
                            <option value="resolved" ${ticket.status === "resolved" ? "selected" : ""}>Resolved</option>
                            <option value="closed" ${ticket.status === "closed" ? "selected" : ""}>Closed</option>
                        </select>
                        <button class="secondary-btn"
                            data-owner-update="${escapeHTML(ticket.id)}">
                            Save
                        </button>
                    </td>
                </tr>
            `).join("");
        }

    } catch (error) {
        console.error("[OWNER DASHBOARD]", error);

        customerList.innerHTML =
            '<tr><td colspan="7">Unable to load registered users.</td></tr>';

        ticketList.innerHTML =
            '<tr><td colspan="6">Unable to load tickets. Refresh to retry.</td></tr>';
        if (restrictedList) restrictedList.innerHTML = '<tr><td colspan="5">Unable to load restricted addresses.</td></tr>';
    }
}

async function banOwnerCustomer(userId) {
    if (!confirm("Ban this user, revoke their sessions, and stop their hosted servers?")) return;
    const reason = prompt("Reason for restricting this account (included in the notification email):", "Possible violation of NEXHOST Terms of Service.");
    if (reason === null) return;
    try {
        const result = await api(`/support/owner/users/${encodeURIComponent(userId)}/ban`, {
            method: "POST",
            body: JSON.stringify({ reason })
        });
        notify((result.message || "User banned.") + (result.emailSent ? " Notification email sent." : " Warning: notification email could not be sent."));
        await loadOwnerDashboard();
    } catch (error) {
        notify(error.message);
    }
}

async function unbanOwnerCustomer(userId) {
    if (!confirm("Unban this user and allow them to sign in again?")) return;
    try {
        const result = await api(`/support/owner/users/${encodeURIComponent(userId)}/unban`, { method: "POST" });
        notify((result.message || "User unbanned.") + (result.emailSent ? " Restoration email sent." : " Warning: restoration email could not be sent."));
        await loadOwnerDashboard();
    } catch (error) {
        notify(error.message);
    }
}

async function deleteOwnerCustomer(userId, email) {
    const reason = prompt("Reason for deleting this account (included in the notification email):", "Possible violation of NEXHOST Terms of Service.");
    if (reason === null) return;
    const confirmation = prompt(`Permanently delete ${email} and all hosted servers and account data? Type DELETE to confirm:`);
    if (confirmation !== "DELETE") return;
    if (!confirm("This permanently deletes the account and hosted resources and blocks this email address from registering again. Continue?")) return;
    try {
        const result = await api(`/support/owner/users/${encodeURIComponent(userId)}`, { method: "DELETE", body: JSON.stringify({ confirmation: "DELETE", reason }) });
        notify((result.message || "User account deleted.") + (result.emailSent ? " Notification email sent." : " Warning: notification email could not be sent."));
        await loadOwnerDashboard();
    } catch (error) {
        notify(error.message);
    }
}

async function grantOwnerEmailAccess(email) {
    if (!confirm(`Grant ${email} access to NEXHOST again? This removes the registration block.`)) return;
    try {
        const result = await api("/support/owner/restricted-emails/grant", {
            method: "POST",
            body: JSON.stringify({ email })
        });
        notify((result.message || "Email access granted.") + (result.emailSent ? " Notification email sent." : " Warning: notification email could not be sent."));
        await loadOwnerDashboard();
    } catch (error) {
        notify(error.message);
    }
}

async function updateOwnerTicketStatus(ticketId, status) {
    try {
        await api(`/support/${encodeURIComponent(ticketId)}/status`, {
            method: "PATCH",
            body: JSON.stringify({ status })
        });

        notify("Ticket status updated.");
        await loadOwnerDashboard();
    } catch (error) {
        notify(error.message);
    }
}

document.addEventListener("click", event => {
    const ban = event.target.closest("[data-owner-ban]");
    if (ban) { banOwnerCustomer(ban.dataset.ownerBan); return; }
    const unban = event.target.closest("[data-owner-unban]");
    if (unban) { unbanOwnerCustomer(unban.dataset.ownerUnban); return; }
    const remove = event.target.closest("[data-owner-delete]");
    if (remove) { deleteOwnerCustomer(remove.dataset.ownerDelete, remove.dataset.ownerEmail); return; }
    const grant = event.target.closest("[data-owner-grant]");
    if (grant) { grantOwnerEmailAccess(grant.dataset.ownerGrant); return; }

    const refresh = event.target.closest("[data-owner-refresh]");

    if (refresh) {
        loadOwnerDashboard();
        return;
    }

    const updateButton = event.target.closest("[data-owner-update]");

    if (updateButton) {
        const row = updateButton.closest("tr");
        const status = row?.querySelector("[data-owner-status]")?.value;

        if (status) {
            updateOwnerTicketStatus(updateButton.dataset.ownerUpdate, status);
        }
    }
});

/* Console and file navigation shortcuts */
document.addEventListener("click", event => {
    const button = event.target.closest("[data-open-bot-view]");
    if (!button) return;

    closeMobileNav();
    const selectedBot = bots.find(item => item.id === activeBotId) || bots[0];
    if (!selectedBot) {
        switchView("bots");
        notify("Create a server before opening its console or files.");
        return;
    }

    document.querySelectorAll(".nav-item").forEach(item => {
        item.classList.toggle("active", item === button);
    });
    openDetails(selectedBot.id, button.dataset.openBotView);
});


document.addEventListener("click", event => {
    const card = event.target.closest("[data-server-card]");
    if (!card || event.target.closest("button, a, input, select, textarea")) return;
    const id = card.dataset.serverCard;
    if (id && bots.some(bot => bot.id === id)) openDetails(id, "overview");
});
document.addEventListener("keydown", event => {
    const card = event.target.closest("[data-server-card]");
    if (!card || !["Enter", " "].includes(event.key)) return;
    event.preventDefault();
    const id = card.dataset.serverCard;
    if (id && bots.some(bot => bot.id === id)) openDetails(id, "overview");
});
