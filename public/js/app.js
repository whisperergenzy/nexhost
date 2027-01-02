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
let logRequestRunning = false;
// The server log text last drawn in the console; used to skip redundant redraws.
let consoleRenderedLogText = null;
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
    if (type === "success") {
        showSuccessPop(message);
        return;
    }
    const isInfo = type === "info";
    const toastType = isInfo ? "toast-info" : "toast-error";
    toast.className = `toast ${toastType}`;
    const icon = isInfo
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
    $("#oauth-options").classList.toggle("hidden", !login);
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
    $("#auth-terms-field").classList.toggle("hidden", !registering);
    $("#auth-password-confirm-field").classList.toggle("hidden", !registering);
    $("#auth-email-label").textContent = registering ? "Email address" : "Email or username";
    $("#auth-email").placeholder = registering ? "you@example.com" : "you@example.com or username";
    $("#auth-email").type = registering ? "email" : "text";
    $("#auth-email").autocomplete = registering ? "email" : "username";
    $("#auth-username").required = registering;
    $("#auth-password-confirm").required = registering;
    $("#auth-password").autocomplete = registering ? "new-password" : "current-password";
    $("#forgot-password-link").classList.toggle("hidden", registering);
    $("#oauth-divider-label").textContent = registering ? "OR SIGN UP WITH" : "OR CONTINUE WITH";
    document.querySelectorAll("[data-oauth-label]").forEach(label => {
        const provider = label.dataset.oauthLabel;
        label.textContent = (registering ? "Sign up with " : "Continue with ") + provider;
        label.closest("a")?.setAttribute("aria-label", label.textContent);
    });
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
    if (authMode === "register" && !$("#auth-terms").checked) {
        $("#auth-error").textContent = "Please accept the Terms, Privacy Policy and Acceptable Use Policy to create an account.";
        return;
    }

    $("#auth-submit").disabled = true;
    $("#auth-error").textContent = "";

    try {
        const payload = authMode === "register"
            ? { username, email: identifier, password, acceptTerms: $("#auth-terms").checked }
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
        notify("Welcome back.");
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
    message.textContent = "Stopping hosted bots and deleting account data…";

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
    theme: "system",
    resources: true,
    hostingHealth: true,
    resourceHistory: true,
    compactLayout: false,
    reducedMotion: false,
    petals: true,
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
                theme: ["dark", "light", "system"].includes(parsed.theme) ? parsed.theme : "system",
                resources: parsed.resources !== false,
                hostingHealth: parsed.hostingHealth !== false,
                resourceHistory: parsed.resourceHistory !== false,
                compactLayout: parsed.compactLayout === true,
                reducedMotion: parsed.reducedMotion === true,
                petals: parsed.petals !== false,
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

const systemThemeQuery = window.matchMedia ? window.matchMedia("(prefers-color-scheme: light)") : null;

function effectiveTheme(choice) {
    if (choice === "system") return systemThemeQuery && systemThemeQuery.matches ? "light" : "dark";
    return choice === "light" ? "light" : "dark";
}

const followSystemTheme = () => { if (currentSettings && currentSettings.theme === "system") applySettings(); };
if (systemThemeQuery) {
    if (systemThemeQuery.addEventListener) systemThemeQuery.addEventListener("change", followSystemTheme);
    else if (systemThemeQuery.addListener) systemThemeQuery.addListener(followSystemTheme);
}

function applySettings() {
    const theme = effectiveTheme(currentSettings.theme);
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "light" ? "#f4f7fb" : "#0b0f14");
    document.body.classList.toggle("compact-dashboard", currentSettings.compactLayout);
    document.documentElement.classList.toggle("reduce-motion", currentSettings.reducedMotion);
    // Falling petals are decorative motion, so "Reduce Animations" switches them off too.
    window.NexhostPetals?.set(currentSettings.petals && !currentSettings.reducedMotion);
    const petalsHint = $("#petals-hint");
    if (petalsHint) petalsHint.hidden = !(currentSettings.petals && currentSettings.reducedMotion);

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
    $("#petals-toggle").checked = currentSettings.petals;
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
        "server-hosting": "Create a Server",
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

    container.innerHTML = '<p class="muted">Loading tickets…</p>';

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
    feedback.className = "settings-feedback";
    feedback.textContent = "Submitting ticket…";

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
        feedback.className = "settings-feedback success";
        feedback.textContent = result.message || "Support ticket submitted successfully.";

        await loadSupportTickets();
        notify("Support ticket submitted.");
    } catch (error) {
        feedback.className = "settings-feedback error";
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

// Shared text for what a premium server includes, so buyers see the same capacity everywhere.
function serverSpecsText(item) {
    const parts = [];
    const cpu = Number(item.cpu_cores);
    const memory = Number(item.memory_mb);
    const storage = Number(item.included_storage_bytes);
    if (Number.isFinite(cpu)) parts.push(cpu + " vCPU");
    if (Number.isFinite(memory)) parts.push(formatUsageBytes(memory * 1024 * 1024) + " RAM");
    if (Number.isFinite(storage)) parts.push(formatUsageBytes(storage) + " storage");
    return parts.join(", ");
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
        return '<article class="panel billing-plan-card' + (selected ? ' server-plan-selected' : '') + '"><span class="eyebrow">' + escapeHTML("PREMIUM SERVER · " + String(product.name || "").toUpperCase()) + '</span><h3>' + escapeHTML(product.name) + '</h3><p class="muted">' + escapeHTML(product.description || "") + '</p><strong class="billing-plan-price">' + escapeHTML(billingMoney(product.amount_minor, product.currency)) + '</strong><span class="billing-plan-interval">per server / month</span><ul>' + features.map(x => '<li>' + escapeHTML(x) + '</li>').join("") + '</ul><button class="' + (selected ? 'secondary-btn' : 'primary-btn') + '" type="button" data-select-server-product="' + escapeHTML(product.id) + '"' + (serverPurchaseBusy ? ' disabled' : '') + '>' + (selected ? 'Selected · Configure below' : 'Choose this server') + '</button></article>';
    }).join("");
}

function renderServerSubscriptions() {
    const target = $("#billing-server-subscription-list");
    if (!target) return;
    if (!billingServerSubscriptions.length) {
        target.innerHTML = '<p class="muted">No paid server subscriptions yet. Your Free Trial servers remain separate from premium server billing.</p>';
        return;
    }
    target.innerHTML = billingServerSubscriptions.map(subscription => {
        const end = subscription.current_period_end ? new Date(subscription.current_period_end).toLocaleDateString() : "—";
        const renewal = subscription.auto_renew ? "Automatic renewal on" : "Automatic renewal off";
        const sid = escapeHTML(subscription.server_id);
        const lapsed = ["grace_period", "past_due", "suspended", "cancelled"].includes(subscription.status);
        const purge = subscription.purge_after ? new Date(subscription.purge_after).toLocaleDateString() : "";
        const graceEnd = subscription.grace_period_end ? new Date(subscription.grace_period_end).toLocaleString() : "";
        let notice = "";
        if (subscription.status === "grace_period" || subscription.status === "past_due") notice = "Expired. It keeps running until " + graceEnd + ", then stops. Renew now.";
        else if (subscription.status === "suspended" || subscription.status === "cancelled") notice = "Stopped. Files and backups are kept until " + (purge || "7 days after it stopped") + ", then deleted. Renew to restore it.";
        const current = billingServerProducts.find(item => item.id === subscription.product_id);
        const upgrades = subscription.status === "active" && current
            ? billingServerProducts.filter(item => item.currency === subscription.currency && Number(item.amount_minor) > Number(current.amount_minor) && Number(item.memory_mb) >= Number(current.memory_mb))
            : [];
        const yearly = subscription.billing_interval === "yearly";
        const upgradeMarkup = upgrades.length
            ? '<div class="billing-server-upgrade"><select data-upgrade-product="' + sid + '" aria-label="Upgrade to">' + upgrades.map(item => '<option value="' + escapeHTML(item.id) + '">' + escapeHTML(item.name) + '</option>').join("") + '</select><button class="secondary-btn" type="button" data-server-upgrade="' + sid + '">Upgrade (pay the difference)</button></div>'
            : "";
        return '<article class="billing-server-subscription-row"><div><strong>' + escapeHTML(subscription.server_name || "Server") + '</strong><p class="muted">' + escapeHTML((subscription.product_name || subscription.product_id) + ' · ' + serverSpecsText(subscription)) + ' · ' + escapeHTML(billingMoney(subscription.amount_minor, subscription.currency)) + (yearly ? ' / year' : ' / month') + ' · ' + escapeHTML(subscription.status) + '</p><p class="muted">Paid through ' + escapeHTML(end) + ' · ' + renewal + (subscription.cancel_at_period_end ? ' · Cancels at period end' : '') + '</p>' + (notice ? '<p class="billing-server-lapse-note' + (lapsed ? '' : ' hidden') + '">' + escapeHTML(notice) + '</p>' : '') + '<div class="billing-server-renew-actions"><button class="primary-btn" type="button" data-server-renew="' + sid + '" data-interval="monthly">Renew 1 month</button><button class="secondary-btn" type="button" data-server-renew="' + sid + '" data-interval="yearly">Renew 1 year (10% off)</button></div>' + upgradeMarkup + '</div><label class="billing-renew-toggle"><input type="checkbox" data-server-auto-renew="' + sid + '"' + (subscription.auto_renew ? ' checked' : '') + '> Auto-renew</label></article>';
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
    const interval = $("#server-purchase-interval")?.value === "yearly" ? "yearly" : "monthly";
    if (!product) return;
    if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{2,47}$/.test(name)) {
        notify("Enter a server name of 3–80 characters. Use letters, numbers, spaces, underscores or hyphens.", "error");
        $("#server-purchase-name")?.focus();
        return;
    }
    if (!/^[A-Z]{2}$/.test(selection.country)) {
        notify("Enter a valid two-letter country code.", "error");
        return;
    }
    const payload = { productId, serverName: name, applicationType, runtime, paymentMethod: selection.method, countryCode: selection.country, currency: selection.currency, autoRenew, interval };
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
            panel.innerHTML = order.bankInstructions ? bankTransferDetailsHtml(order)
            : order.cryptoInstructions ? cryptoTransferDetailsHtml(order)
            : '<strong>Server order recorded — payment is not available yet.</strong><p>Order reference: <code>' + escapeHTML(order.id || "unavailable") + '</code></p><p>Server: ' + escapeHTML(order.plan_name || product.name) + ' · ' + escapeHTML(billingMoney(order.amount_minor, order.currency)) + '</p><p>Payment status: Pending — no payment was taken.</p><p>' + escapeHTML(result.checkout?.message || "The server will be provisioned only after verified payment settlement.") + '</p><div class="billing-heading-actions"><button class="secondary-btn" type="button" data-view="billing">View in Billing</button><button id="server-purchase-another" class="primary-btn" type="button">Choose another server</button></div>';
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

async function createFollowUpOrder(serverId, kind, extra, button) {
    const selection = serverPurchaseSelection();
    if (!/^[A-Z]{2}$/.test(selection.country)) { notify("Enter a valid two-letter country code.", "error"); return; }
    const subscription = billingServerSubscriptions.find(item => item.server_id === serverId);
    const currency = kind === "upgrade-orders" && subscription ? subscription.currency : selection.currency;
    if (button) button.disabled = true;
    try {
        const body = { ...extra, paymentMethod: selection.method, countryCode: selection.country, currency, idempotencyKey: "fu-" + (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2)) };
        const result = await api("/billing/servers/" + encodeURIComponent(serverId) + "/" + kind, { method: "POST", body });
        const order = result.order || {};
        notify("Order recorded for " + billingMoney(order.amount_minor, order.currency) + ". Reference " + (order.id || "unavailable") + ". No payment was taken; it applies only after a provider verifies payment.");
    } catch (error) {
        notify(error.message || "Unable to create the order.", "error");
    } finally {
        if (button) button.disabled = false;
    }
}

function backupSize(bytes) { return formatUsageBytes(Number(bytes) || 0); }

async function loadBackupsPanel(botId, notice = "") {
    const panel = $("#server-backups-panel");
    if (!panel) return;
    let data;
    try { data = await api("/servers/" + encodeURIComponent(botId) + "/backups"); }
    catch (error) { if (activeBotId === botId) panel.innerHTML = '<div class="server-overview-section-heading"><h3>Backups</h3></div><p class="muted">Backups are unavailable right now.</p>'; return; }
    if (activeBotId !== botId || !$("#server-backups-panel")) return;
    const heading = '<div class="server-overview-section-heading"><h3>Backups</h3><span class="muted">Last ' + data.keep + ' are kept</span></div>';
    const rows = (data.backups || []).map(item => '<li class="backup-row"><div><strong>' + escapeHTML(new Date(item.created_at).toLocaleString()) + '</strong><span class="muted"> · ' + (item.kind === "automatic" ? "Automatic" : "Manual") + ' · ' + escapeHTML(backupSize(item.size_bytes)) + '</span></div><div class="backup-actions"><button class="small-btn" type="button" data-backup-download="' + escapeHTML(item.id) + '">Download</button>' + (data.paid ? '<button class="small-btn" type="button" data-backup-restore="' + escapeHTML(item.id) + '">Restore</button>' : '') + '<button class="small-btn danger" type="button" data-backup-delete="' + escapeHTML(item.id) + '">Delete</button></div></li>').join("");
    if (!data.paid && !rows) {
        panel.innerHTML = heading + '<p class="muted">Backups come with paid servers: a daily automatic backup plus a Back up now button. Upgrade this server to use them.</p>';
        return;
    }
    panel.innerHTML = heading + (data.paid ? '<div class="server-overview-actions"><button class="secondary-btn" type="button" data-backup-create="' + escapeHTML(botId) + '">Back up now</button></div>' : '<p class="muted">This server is not currently paid, so new backups are paused. You can still download the ones below.</p>') + (rows ? '<ul class="backup-list">' + rows + '</ul>' : '<p class="muted">No backups yet. A daily one is made automatically.</p>') + '<p class="backup-message muted" role="status">' + escapeHTML(notice) + '</p>';
}

async function backupAction(button, work, doneMessage) {
    const botId = activeBotId;
    button.disabled = true;
    try { await work(botId); await loadBackupsPanel(botId, doneMessage); }
    catch (error) { await loadBackupsPanel(botId, error.message || "That did not work."); }
}

async function downloadBackup(botId, backupId) {
    const response = await fetch(API + "/servers/" + encodeURIComponent(botId) + "/backups/" + encodeURIComponent(backupId) + "/download", { headers: { Authorization: "Bearer " + token } });
    if (!response.ok) throw new Error("The backup could not be downloaded.");
    const blob = await response.blob();
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = "backup-" + backupId.slice(0, 8) + ".tar.gz";
    document.body.appendChild(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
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

// A value shown in full, wrapping onto as many lines as needed, with a Copy button.
function copyRowHtml(label, value) {
    const text = String(value || "");
    return '<div class="copy-row"><span class="copy-label">' + escapeHTML(label) + '</span>' +
        '<code class="copy-value">' + escapeHTML(text) + '</code>' +
        '<button type="button" class="secondary-btn copy-btn" data-copy-value="' + escapeHTML(text) + '">Copy</button></div>';
}

async function copyText(text, button) {
    try {
        await navigator.clipboard.writeText(text);
    } catch {
        const area = document.createElement("textarea");
        area.value = text;
        area.setAttribute("readonly", "");
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        document.execCommand("copy");
        area.remove();
    }
    const original = button.textContent;
    button.textContent = "Copied";
    setTimeout(() => { button.textContent = original; }, 1500);
}

// Bank details come from the server only when bank transfer is configured.
function bankTransferDetailsHtml(order) {
    const details = order.bankInstructions || {};
    const amount = billingMoney(order.amount_minor, order.currency);
    return '<div class="billing-instruction-callout"><strong>Pay by bank transfer</strong>' +
        '<p>Transfer exactly ' + escapeHTML(amount) + ' to the account below. Use the payment reference so NEXHOST can match your transfer.</p>' +
        '<ul><li>Bank: ' + escapeHTML(details.bankName || "") + '</li>' +
        '<li>Account name: ' + escapeHTML(details.accountName || "") + '</li>' +
        '<li>Account number: ' + escapeHTML(details.accountNumber || "") + '</li>' +
        (details.swift ? '<li>SWIFT / BIC: ' + escapeHTML(details.swift) + '</li>' : '') + '</ul>' +
        copyRowHtml("Account number", details.accountNumber) +
        copyRowHtml("Payment reference", order.id) +
        '<form id="bank-transfer-form" data-order-id="' + escapeHTML(order.id || "") + '">' +
        '<label>Transfer reference from your bank<input name="transferReference" required minlength="4" maxlength="180" autocomplete="off"></label>' +
        '<button class="secondary-btn" type="submit">I have sent the transfer</button></form>' +
        '<p class="muted">Your server is provisioned only after NEXHOST confirms the transfer.</p></div>';
}

// Crypto orders are priced in USD and paid in a USD-pegged stablecoin, 1:1.
function cryptoTransferDetailsHtml(order) {
    const details = order.cryptoInstructions || {};
    const amount = billingMoney(order.amount_minor, "USD");
    return '<div class="billing-instruction-callout"><strong>Pay with cryptocurrency</strong>' +
        '<p>Send exactly ' + escapeHTML(amount) + ' worth of ' + escapeHTML(details.asset || "") + ' (1:1) on the ' + escapeHTML(details.network || "") + ' network only. Sending on another network can lose your funds.</p>' +
        '<p>Network: <strong>' + escapeHTML(details.network || "") + '</strong></p>' +
        copyRowHtml("Receiving wallet", details.wallet) +
        copyRowHtml("Order reference", order.id) +
        '<form id="crypto-transaction-form" data-order-id="' + escapeHTML(order.id || "") + '">' +
        '<label>Transaction hash from your wallet<input name="transactionHash" required minlength="20" maxlength="120" autocomplete="off" spellcheck="false"></label>' +
        '<button class="secondary-btn" type="submit">I have sent the payment</button></form>' +
        '<p class="muted">Your server is provisioned only after NEXHOST confirms the transaction on the blockchain.</p></div>';
}

function submittedPaymentHtml(order, bank) {
    const when = order.submitted_at ? new Date(order.submitted_at).toLocaleString() : "";
    return '<div class="billing-instruction-callout"><strong>Payment submitted</strong>' +
        '<p>' + (bank ? "Your transfer reference" : "Your transaction hash") + ' was received on ' + escapeHTML(when) + '. NEXHOST is checking it now. Your server is provisioned only after confirmation.</p>' +
        copyRowHtml(bank ? "Transfer reference" : "Transaction hash", order.submitted_reference) +
        '<p class="muted">You do not need to send anything else. If you sent the wrong reference or hash, contact support.</p></div>';
}

async function submitCryptoTransaction(event) {
    event.preventDefault();
    const form = event.target;
    const button = form.querySelector("button[type='submit']");
    button.disabled = true;
    try {
        const result = await api("/billing/orders/" + encodeURIComponent(form.dataset.orderId) + "/crypto-transaction-hash", {
            method: "POST",
            body: { transactionHash: form.elements.transactionHash.value.trim() }
        });
notify(result.message || "Transaction hash received.");
        await loadBilling();
    } catch (error) {
        button.disabled = false;
        notify(error.message || "Unable to record the transaction hash.", "error");
    }
}

async function submitCryptoConfirmation(event) {
    event.preventDefault();
    const form = event.target;
    const orderId = form.elements.orderId.value.trim();
    try {
        const result = await api("/billing/admin/orders/" + encodeURIComponent(orderId) + "/crypto-transaction-confirmation", {
            method: "POST",
            body: {
                transactionHash: form.elements.transactionHash.value.trim(),
                observedAmountMinor: Number(form.elements.observedAmountMinor.value),
                note: form.elements.note.value.trim()
            }
        });
        form.reset();
        notify(result.message || "Crypto payment confirmed.", "success");
        loadPaymentReconciliation();
    } catch (error) {
        notify(error.message || "Unable to confirm the crypto payment.", "error");
    }
}

async function submitBankTransfer(event) {
    event.preventDefault();
    const form = event.target;
    const button = form.querySelector("button[type='submit']");
    button.disabled = true;
    try {
        const result = await api("/billing/orders/" + encodeURIComponent(form.dataset.orderId) + "/bank-transfer-reference", {
            method: "POST",
            body: { transferReference: form.elements.transferReference.value.trim() }
        });
notify(result.message || "Reference received.");
        await loadBilling();
    } catch (error) {
        button.disabled = false;
        notify(error.message || "Unable to record the transfer reference.", "error");
    }
}

async function submitBankConfirmation(event) {
    event.preventDefault();
    const form = event.target;
    const orderId = form.elements.orderId.value.trim();
    try {
        const result = await api("/billing/admin/orders/" + encodeURIComponent(orderId) + "/bank-transfer-confirmation", {
            method: "POST",
            body: {
                transferReference: form.elements.transferReference.value.trim(),
                observedAmountMinor: Number(form.elements.observedAmountMinor.value),
                observedCurrency: form.elements.observedCurrency.value.trim().toUpperCase(),
                note: form.elements.note.value.trim()
            }
        });
        form.reset();
        notify(result.message || "Bank transfer confirmed.", "success");
        loadPaymentReconciliation();
    } catch (error) {
        notify(error.message || "Unable to confirm the bank transfer.", "error");
    }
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
    content.innerHTML = order.submitted_reference && order.status === "pending"
        ? submittedPaymentHtml(order, bank)
        : bank && order.bankInstructions
        ? bankTransferDetailsHtml(order)
        : order.payment_method === "crypto" && order.cryptoInstructions
        ? cryptoTransferDetailsHtml(order)
        : bank
        ? '<div class="billing-instruction-callout"><strong>Bank transfer is not accepting deposits yet.</strong><p>NEXHOST has recorded your order, but verified business bank details and reconciliation are not configured. Do not transfer money to any account claiming to belong to NEXHOST.</p></div><ol><li>Keep this order reference: <strong>' + escapeHTML(reference) + '</strong>.</li><li>Wait until NEXHOST publishes verified bank details and confirms this order is payable.</li><li>After a future transfer, NEXHOST will reconcile the incoming deposit against the exact amount and reference. A receipt alone will not activate your plan.</li></ol>'
        : '<div class="billing-instruction-callout"><strong>Crypto payments are not accepting transfers yet.</strong><p>No official NEXHOST wallet address, supported asset, or blockchain network has been configured. Do not send cryptocurrency to any address provided outside the verified NEXHOST dashboard.</p></div><ol><li>Keep this order reference: <strong>' + escapeHTML(reference) + '</strong>.</li><li>Wait for NEXHOST to publish the supported asset, exact network, and verified payment destination.</li><li>Future payments will require independent on-chain or processor verification and the required confirmations. A submitted transaction hash alone will not activate your plan.</li></ol>';
    panel.classList.remove("hidden");
    panel.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
}

function renderBilling() {
    const subscriptionName = $("#billing-subscription-name");
    const subscriptionDetail = $("#billing-subscription-detail");
    const subscriptionStatus = $("#billing-subscription-status");
    const hasPremiumServers = billingServerSubscriptions.some(item => item.status === "active");
    if (subscriptionName) {
        subscriptionName.textContent = billingSubscription?.plan_name
            || (hasPremiumServers ? "No plan subscription" : "No active subscription");
    }
    if (subscriptionDetail) {
        if (billingSubscription) {
            const end = billingSubscription.ends_at ? new Date(billingSubscription.ends_at).toLocaleDateString() : "No expiry date";
            subscriptionDetail.textContent = "Plan period: " + end;
        } else {
            subscriptionDetail.textContent = hasPremiumServers
                ? "Your premium servers are billed per server and listed below."
                : "You are on the Free Trial tier: up to 2 servers, 1 running server at a time, a quarter of a vCPU and 256 MB RAM per server, and 1 GB storage.";
        }
    }
    if (subscriptionStatus) {
        subscriptionStatus.textContent = billingSubscription?.status || "Not subscribed";
        subscriptionStatus.className = "billing-status-pill " + (billingSubscription?.status || "inactive");
    }

    const ordersTarget = $("#billing-order-list");
    if (ordersTarget) {
        if (!billingOrders.length) {
            ordersTarget.innerHTML = '<tr><td colspan="6">No payment orders yet.</td></tr>';
        } else {
            ordersTarget.innerHTML = billingOrders.map(order => {
                const date = order.created_at ? new Date(order.created_at).toLocaleString() : "—";
                const resumable = ["bank", "crypto"].includes(order.payment_method) && order.status === "pending";
                const action = !resumable ? ""
                    : order.submitted_reference
                    ? '<span class="muted">Awaiting confirmation</span>'
                    : '<button type="button" class="secondary-btn small" data-resume-billing-order="' + escapeHTML(order.id) + '">Complete payment</button>';
                const balanceAction = canPayFromBalance(order) && !order.submitted_reference
                    ? ' <button type="button" class="primary-btn small" data-pay-from-balance="' + escapeHTML(order.id) + '">Pay from balance</button>'
                    : "";
                return "<tr><td>" + escapeHTML(order.plan_name) + "</td><td>" +
                    escapeHTML(billingMoney(order.amount_minor, order.currency)) + "</td><td>" +
                    escapeHTML(billingMethodLabel(order.payment_method)) + "</td><td><span class=\"billing-order-status " +
                    escapeHTML(order.status) + "\">" + escapeHTML(order.status) +
                    "</span></td><td>" + escapeHTML(date) + "</td><td>" + action + balanceAction + "</td></tr>";
            }).join("");
        }
    }
    renderBillingInstructions(selectedBillingOrder);
}

let accountBalances = [];

function canPayFromBalance(order) {
    if (order.status !== "pending" || !["server_purchase", "renewal", "server_upgrade"].includes(order.order_type)) return false;
    if (order.expires_at && new Date(order.expires_at) <= new Date()) return false;
    return accountBalances.some(item => String(item.currency).trim() === String(order.currency).trim() &&
        Number(item.balance_minor) >= Number(order.amount_minor));
}

async function payOrderFromBalance(button) {
    const order = billingOrders.find(item => item.id === button.dataset.payFromBalance);
    if (!order) return;
    if (!window.confirm("Pay " + billingMoney(order.amount_minor, order.currency) + " from your balance?")) return;
    button.disabled = true;
    try {
        const result = await api("/billing/orders/" + encodeURIComponent(order.id) + "/pay-with-balance", { method: "POST" });
        notify(result.message || "Paid from your balance.", "success");
        if (selectedBillingOrder?.id === order.id) selectedBillingOrder = null;
        await loadBilling();
    } catch (error) {
        notify(error.message || "Unable to pay from the balance.", "error");
        button.disabled = false;
    }
}

function renderAccountBalance(data) {
    accountBalances = Array.isArray(data?.balances) ? data.balances : [];
    const target = $("#account-balance-summary");
    if (!target) return;
    const balances = Array.isArray(data?.balances) ? data.balances : [];
    if (!balances.length) {
        target.textContent = "No balance yet. Top up below, then NEXHOST confirms it.";
        return;
    }
    target.textContent = balances.map(item => billingMoney(item.balance_minor, item.currency)).join(" · ");
}

async function loadAccountBalance() {
    try {
        renderAccountBalance(await api("/billing/balance"));
    } catch {
        const target = $("#account-balance-summary");
        if (target) target.textContent = "Balance is unavailable right now.";
    }
}

async function submitBalanceTopup(event) {
    event.preventDefault();
    const form = event.target;
    const button = form.querySelector("button[type='submit']");
    const currency = form.elements.currency.value;
    const amount = Number(form.elements.amount.value);
    // USD uses cents. XAF has no minor unit, so the amount is whole francs.
    const amountMinor = currency === "USD" ? Math.round(amount * 100) : Math.round(amount);
    const idempotencyKey = (globalThis.crypto?.randomUUID?.() || ("topup-" + Date.now() + "-" + Math.random().toString(36).slice(2))).replace(/[^A-Za-z0-9._:-]/g, "").slice(0, 128);
    button.disabled = true;
    try {
        const result = await api("/billing/balance/topups", {
            method: "POST",
            body: { amountMinor, currency, paymentMethod: form.elements.paymentMethod.value, idempotencyKey }
        });
        selectedBillingOrder = result.order;
        notify("Top-up order created. Complete the payment below.");
        form.reset();
        await loadBilling();
        renderBillingInstructions(selectedBillingOrder);
    } catch (error) {
        notify(error.message || "Unable to create the top-up order.", "error");
    } finally {
        button.disabled = false;
    }
}

async function loadBilling() {
    try {
        const [orders, subscription] = await Promise.all([
            api("/billing/orders"), api("/billing/subscription")
        ]);
        await loadServerBilling();
        billingOrders = Array.isArray(orders.orders) ? orders.orders : [];
        await loadAccountBalance();
        billingSubscription = subscription.subscription || null;
        if (selectedBillingOrder) {
            selectedBillingOrder = billingOrders.find(order => order.id === selectedBillingOrder.id) || selectedBillingOrder;
        }
        renderBilling();
    } catch (error) {
        notify(error.message || "Unable to load billing.", "error");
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
    const balancePay = event.target.closest("[data-pay-from-balance]");
    if (balancePay) { await payOrderFromBalance(balancePay); return; }
    const resumeOrder = event.target.closest("[data-resume-billing-order]");
    if (resumeOrder) {
        const order = billingOrders.find(item => item.id === resumeOrder.dataset.resumeBillingOrder);
        if (order) {
            selectedBillingOrder = order;
            renderBillingInstructions(order);
        }
        return;
    }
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
    const renewButton = event.target.closest("[data-server-renew]");
    if (renewButton) { await createFollowUpOrder(renewButton.dataset.serverRenew, "renewal-orders", { interval: renewButton.dataset.interval }, renewButton); return; }
    const upgradeButton = event.target.closest("[data-server-upgrade]");
    if (upgradeButton) {
        const select = document.querySelector('[data-upgrade-product="' + CSS.escape(upgradeButton.dataset.serverUpgrade) + '"]');
        if (select?.value) await createFollowUpOrder(upgradeButton.dataset.serverUpgrade, "upgrade-orders", { productId: select.value }, upgradeButton);
        return;
    }
    const backupCreate = event.target.closest("[data-backup-create]");
    if (backupCreate) { await backupAction(backupCreate, id => api("/servers/" + encodeURIComponent(id) + "/backups", { method: "POST" }), "Backup created."); return; }
    const backupDownload = event.target.closest("[data-backup-download]");
    if (backupDownload) { backupDownload.disabled = true; try { await downloadBackup(activeBotId, backupDownload.dataset.backupDownload); } catch (error) { notify(error.message, "error"); } backupDownload.disabled = false; return; }
    const backupRestore = event.target.closest("[data-backup-restore]");
    if (backupRestore) {
        if (!window.confirm("Restore this backup? Files changed since then will be replaced. The server must be stopped.")) return;
        await backupAction(backupRestore, id => api("/servers/" + encodeURIComponent(id) + "/backups/" + encodeURIComponent(backupRestore.dataset.backupRestore) + "/restore", { method: "POST" }), "Backup restored.");
        return;
    }
    const backupDelete = event.target.closest("[data-backup-delete]");
    if (backupDelete) {
        if (!window.confirm("Delete this backup?")) return;
        await backupAction(backupDelete, id => api("/servers/" + encodeURIComponent(id) + "/backups/" + encodeURIComponent(backupDelete.dataset.backupDelete), { method: "DELETE" }), "Backup deleted.");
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
    if (!resourceSnapshots.length) target.innerHTML = "";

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
                <div class="server-card-footer">
                    <span class="server-card-open-hint">Open server <span aria-hidden="true">→</span></span>
                    ${server.public_url && status === "running" ? '<a class="small-btn server-site-link" href="' + escapeHTML(server.public_url) + '" target="_blank" rel="noopener noreferrer" data-stop-card aria-label="Open ' + escapeHTML(server.name) + ' website">Open site ↗</a>' : ""}
                    <div class="server-card-actions">
                        <button class="small-btn" type="button" data-server-rename="${escapeHTML(server.id)}" aria-label="Rename ${escapeHTML(server.name)}">✎ Rename</button>
                        <button class="small-btn server-delete-btn" type="button" data-server-delete="${escapeHTML(server.id)}" aria-label="Delete ${escapeHTML(server.name)}">🗑 Delete</button>
                    </div>
                </div>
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
    if (!activityEvents.length) target.innerHTML = "";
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
    const server = servers.find(item => item.id === serverId) || bots.find(item => item.id === serverId);
    const name = server?.name || "this server";
    const typed = prompt(
        `Delete "${name}" and all of its files, configuration and deployment history?\n` +
        `This cannot be undone. A running server will be stopped.\n\nType the server name to confirm:`
    );
    if (typed === null) return;
    if (server && typed.trim() !== server.name) {
        notify("The name you typed does not match. The server was not deleted.", "error");
        return;
    }
    try {
        const result = await api("/servers/" + encodeURIComponent(serverId), { method: "DELETE" });
        notify(result.message || "Server deleted.");
        if (activeBotId === serverId) {
            $("#details-modal")?.classList.add("hidden");
            activeBotId = null;
            detailModeHistory = [];
        }
        await Promise.all([loadServers(), loadBots()]);
    } catch (error) {
        notify(error.message, "error");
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
            notifyPersistent("Your Free Trial server allowance is used. Choose Premium Starter below to create another server. " + error.message);
        } else {
            notify(error.message, "error");
        }
        await loadServers();
    } finally {
        button.disabled = false;
        button.textContent = "Create Server";
    }
}

let cloneWatchToken = 0;

function setCloneProgress({ percent = 0, title, message, state = "running" } = {}) {
    const box = $("#connect-github-progress");
    if (!box) return;
    const value = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
    box.classList.remove("hidden");
    box.dataset.state = state;
    if (title) $("#clone-progress-title").textContent = title;
    $("#clone-progress-percent").textContent = value + "%";
    $("#clone-progress-fill").style.width = value + "%";
    $("#clone-progress-track").setAttribute("aria-valuenow", String(value));
    if (message !== undefined) $("#clone-progress-message").textContent = message;
}

function resetConnectGitHubForm() {
    cloneWatchToken++;
    $("#connect-github-progress")?.classList.add("hidden");
    $("#connect-github-form")?.classList.remove("hidden");
}

// Opens the repository form either to connect a first repository (clone) or to
// change the repository of a server that already has one (change and deploy).
function openGitHubSourceModal(serverId, changing) {
    resetConnectGitHubForm();
    $("#connect-github-server-id").value = serverId;
    $("#connect-github-form").dataset.mode = changing ? "change" : "connect";
    $("#connect-github-title").textContent = changing ? "Change Repository" : "Connect Application Source";
    $("#connect-github-intro").textContent = changing
        ? "The latest commit of the new repository is deployed straight away, and files from the current repository are removed. If you use deploy-on-push, add the webhook to the new repository."
        : "Connect a GitHub repository or upload one or more application files. Uploaded files are packaged automatically; the server stays stopped until you press Start.";
    $("#connect-github-submit").textContent = changing ? "Change and Deploy" : "Clone Repository";
    $("#connect-github-error")?.classList.add("hidden");
    $("#server-source-modal").classList.remove("hidden");
}

// Follows a clone job until the server is ready, then opens the Git Deployments tab.
async function watchGitHubClone(serverId) {
    const watch = ++cloneWatchToken;
    const modal = $("#server-source-modal");
    const failed = message => {
        $("#connect-github-progress").classList.add("hidden");
        $("#connect-github-form").classList.remove("hidden");
        const errorBox = $("#connect-github-error");
        errorBox.textContent = message || "The repository could not be cloned.";
        errorBox.classList.remove("hidden");
    };
    const deadline = Date.now() + 15 * 60 * 1000;
    let misses = 0;
    while (watch === cloneWatchToken && Date.now() < deadline) {
        let server;
        try {
            server = (await api("/servers/" + encodeURIComponent(serverId))).server;
            misses = 0;
        } catch (error) {
            if (++misses >= 5) { failed("Lost connection while cloning. Check the server list for its status."); return; }
            await new Promise(resolve => setTimeout(resolve, 2000));
            continue;
        }
        if (watch !== cloneWatchToken) return;
        const windowOpen = !modal.classList.contains("hidden");
        if (server.status === "failed") {
            await Promise.all([loadServers(), loadBots()]);
            if (windowOpen) failed(server.failure_message || server.status_message);
            else notify(server.failure_message || "Repository clone failed.", "error");
            return;
        }
        if (["ready", "stopped", "running"].includes(server.status)) {
            setCloneProgress({ percent: 100, title: "Repository cloned", message: "Opening Git Deployments…", state: "done" });
            await Promise.all([loadServers(), loadBots()]);
            await new Promise(resolve => setTimeout(resolve, 600));
            if (watch !== cloneWatchToken) return;
            const stillOpen = !modal.classList.contains("hidden");
            modal.classList.add("hidden");
            resetConnectGitHubForm();
            notify("Repository cloned. The server stays stopped until you press Start.");
            // Only take the user to the deployment info if they were still waiting here.
            if (stillOpen) await openDetails(serverId, "deployments");
            return;
        }
        setCloneProgress({
            percent: Math.max(2, server.progress),
            title: "Cloning repository…",
            message: server.status_message || (server.status === "queued" ? "Waiting for a free worker…" : "Working…")
        });
        await new Promise(resolve => setTimeout(resolve, 1000));
    }
    if (watch === cloneWatchToken) failed("Cloning is taking longer than expected. Check the server list for its status.");
}

async function connectGitHubSource(event) {
    event.preventDefault();
    const button = $("#connect-github-submit");
    const serverId = $("#connect-github-server-id").value;
    const changing = $("#connect-github-form").dataset.mode === "change";
    const errorBox = $("#connect-github-error");
    const showError = message => { if (errorBox) { errorBox.textContent = message || ""; errorBox.classList.toggle("hidden", !message); } };
    showError("");
    button.disabled = true;
    button.textContent = changing ? "Changing repository…" : "Checking repository…";
    const body = JSON.stringify({
        sourceUrl: $("#connect-github-url").value.trim(),
        sourceBranch: $("#connect-github-branch").value.trim() || "main",
        sourceToken: $("#connect-github-token").value
    });
    try {
        if (changing) {
            const result = await api("/bots/" + encodeURIComponent(serverId) + "/git/repository", { method: "PUT", body });
            $("#connect-github-token").value = "";
            $("#server-source-modal").classList.add("hidden");
            resetConnectGitHubForm();
            notify(result.message || "Repository changed.", "success");
            await openDetails(serverId, "deployments");
            return;
        }
        await api("/servers/" + encodeURIComponent(serverId) + "/source/github", { method: "POST", body });
        // Repository accepted: clear the secret from the form and follow the clone.
        $("#connect-github-token").value = "";
        $("#connect-github-form").classList.add("hidden");
        setCloneProgress({ percent: 2, title: "Cloning repository…", message: "Queued…" });
        loadServers();
        watchGitHubClone(serverId);
    } catch (error) {
        // Keep the form open and explain the problem next to the field that needs fixing.
        showError(error.message);
        const field = { token: "#connect-github-token", url: "#connect-github-url", branch: "#connect-github-branch" }[error.data?.field];
        if (field) $(field)?.focus();
    } finally {
        button.disabled = false;
        button.textContent = changing ? "Change and Deploy" : "Clone Repository";
    }
}

const CONSOLE_STATE_LABELS = {
    running: "Running", online: "Running", stopped: "Stopped", offline: "Stopped",
    crashed: "Crashed", failed: "Failed", unavailable: "Unavailable",
    starting: "Starting…", restarting: "Restarting…", stopping: "Stopping…",
    provisioning: "Setting up…", installing: "Setting up…", unknown: "Unknown"
};

// Single place that decides how the console looks for a server state: the
// status pill, which of Start / Restart / Stop can be pressed, and the label of
// the button that is currently working.
function setConsoleState(status, busyAction = null) {
    const normalized = String(status || "unknown").toLowerCase();
    const running = ["running", "online"].includes(normalized);
    const transitioning = ["starting", "restarting", "stopping", "provisioning", "installing"].includes(normalized);
    const root = document.querySelector("#details-modal .cx");
    if (root) root.dataset.state = running ? "running" : transitioning ? "busy" : ["crashed", "failed"].includes(normalized) ? "error" : "stopped";

    const pill = $("#console-process-status");
    if (pill) pill.textContent = CONSOLE_STATE_LABELS[normalized] || "Unknown";

    document.querySelectorAll("#details-modal .cx-controls [data-action]").forEach(button => {
        const action = button.dataset.action;
        // Stop stays available while starting, so a start that is stuck can be cancelled.
        const stopAllowed = running || normalized === "starting";
        button.disabled = Boolean(busyAction) || (action === "stop"
            ? !stopAllowed
            : transitioning || (action === "start" && running) || (action === "restart" && !running));
        button.setAttribute("aria-busy", String(busyAction === action));
        const label = button.querySelector(".cx-btn-label");
        if (label) {
            label.textContent = busyAction === action
                ? ({ start: "Starting…", restart: "Restarting…", stop: "Stopping…" })[action]
                : ({ start: "Start", restart: "Restart", stop: "Stop" })[action];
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
    const transitional = action === "start" ? "starting" : action === "stop" ? "stopping" : "restarting";

    // Immediate, local feedback: the button, status and log react in the same
    // frame as the click, before any network round-trip.
    setConsoleState(transitional, action);
    appendConsoleLine("[NEXHOST " + transitional.toUpperCase() + "] " +
        (action === "start" ? "Starting the server…" : action === "stop" ? "Stopping the server…" : "Restarting the server…"));

    try {
        const result = await api(`/bots/${encodeURIComponent(id)}/${action}`, { method: "POST" });
        if (result.message) notify(result.message);

        // Lifecycle endpoints acknowledge immediately; follow the lightweight
        // status endpoint (and the log) until the operation has finished.
        const deadline = Date.now() + 5 * 60 * 1000;
        let finalStatus = transitional;
        while (Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 600));
            const statusResult = await api(`/bots/${encodeURIComponent(id)}/status`);
            finalStatus = String(statusResult.process?.status || "unknown").toLowerCase();
            const stillTransitioning = ["starting", "restarting", "stopping"].includes(finalStatus);

            if (activeBotId === id && !$("#details-modal").classList.contains("hidden")) {
                await loadBotLogs();
                setConsoleState(finalStatus, stillTransitioning ? action : null);
            }
            if (!stillTransitioning) break;
        }

        if (["starting", "restarting", "stopping"].includes(finalStatus)) {
            notify("The operation is still running. You can keep using the console; status will continue updating.");
        } else if (finalStatus === "running" && action !== "stop") {
            notify("Server is running.", "success");
        } else if (finalStatus === "stopped" && action === "stop") {
            notify("Server stopped.", "success");
        } else if (finalStatus === "unavailable") {
            notify("Application execution is disabled locally. Your server files remain available; Docker on an isolated Linux host is required to run applications.", "info", "server");
        } else if (["crashed", "failed", "unknown"].includes(finalStatus)) {
            notify("Server operation did not complete successfully. Check the console logs.", "error", "server");
        }

        await loadBots();
    } catch (error) {
        notify(error.message || `Unable to ${action} server.`, "error");
    } finally {
        if (processAction.botId === id) {
            processAction.running = false;
            processAction.botId = null;
            processAction.action = null;
        }
        if (activeBotId === id && !$("#details-modal").classList.contains("hidden")) {
            // Re-read the real state so the buttons always match the server,
            // whether the action succeeded or was rejected.
            await Promise.all([loadBotLogs(), loadBotConsoleResources()]);
        }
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

            if (/\b(error|fatal|exception|uncaught|failed)\b/i.test(line)) {
                className = "log-error";
            } else if (/\b(warn|warning)\b/i.test(line)) {
                className = "log-warning";
            } else if (/\[NEXHOST [A-Z]+\]|^\[APPLICATION OUTPUT\]/.test(line)) {
                className = "log-platform";
            }

            return `<span class="${className}">${safeLine}</span>`;
        })
        .join("\n");
}

async function copyConsoleOutput(output) {
    const text = output && !output.classList.contains("is-empty") ? (output.textContent || "") : "";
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
        notify("Console logs copied to clipboard.", "success");
    } catch (error) {
        notify("Unable to copy logs. Check clipboard permission and try again.", "error");
    }
}

function consoleLogElement() {
    return document.querySelector("#details-content .cx-log");
}

function isConsoleLogEmpty(text) {
    const value = String(text || "").trim();
    return !value || value === "Waiting for server activity..." || value === "No logs available.";
}

// Draws the log. It keeps following new output while the reader is at the
// bottom, leaves the scroll position alone once they scroll up to read, and
// never redraws while they are selecting text to copy.
function renderConsoleLog(text) {
    const output = consoleLogElement();
    if (!output || consoleRenderedLogText === text) return;
    const selection = window.getSelection?.();
    if (selection && !selection.isCollapsed && output.contains(selection.anchorNode)) return;

    const follow = consoleRenderedLogText === null ||
        output.scrollHeight - output.scrollTop - output.clientHeight < 48;
    const empty = isConsoleLogEmpty(text);
    output.classList.toggle("is-empty", empty);
    output.innerHTML = empty
        ? '<span class="cx-placeholder">No output yet. Press Start to launch your server and its logs will appear here.</span>'
        : renderLogLines(text);
    consoleRenderedLogText = text;
    if (follow) output.scrollTop = output.scrollHeight;
}

// Shows a line immediately (before the server has recorded it); the next log
// refresh replaces it with the recorded version.
function appendConsoleLine(line) {
    const output = consoleLogElement();
    if (!output) return;
    if (output.classList.contains("is-empty")) {
        output.classList.remove("is-empty");
        output.textContent = "";
    }
    const span = document.createElement("span");
    span.className = "log-platform";
    span.textContent = (output.textContent ? "\n" : "") + line;
    output.appendChild(span);
    output.scrollTop = output.scrollHeight;
    consoleRenderedLogText = null;
}

async function loadBotLogs() {
    if (logRequestRunning || !activeBotId) return;
    const botId = activeBotId;
    if (!consoleLogElement()) return;

    logRequestRunning = true;
    try {
        const result = await api(`/bots/${encodeURIComponent(botId)}/logs`);
        if (activeBotId !== botId || detailMode !== "logs") return;
        renderConsoleLog(result.logs || "");
    } catch (error) {
        if (activeBotId === botId && detailMode === "logs" && consoleRenderedLogText === null) {
            const output = consoleLogElement();
            if (output) {
                output.classList.add("is-empty");
                output.innerHTML = '<span class="cx-placeholder">' + escapeHTML(error.message || "Unable to load logs.") + '</span>';
            }
        }
    } finally {
        logRequestRunning = false;
    }
}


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
async function loadBotConsoleResources() {
    if (consoleResourceRequestRunning || !activeBotId || detailMode !== "logs") return;
    const botId = activeBotId;
    if (!$("#console-process-status")) return;
    consoleResourceRequestRunning = true;
    try {
        const result = await api("/bots/" + encodeURIComponent(botId) + "/resources");
        if (activeBotId !== botId || detailMode !== "logs") return;
        const resource = result.resources || {};
        const running = resource.running === true;
        const cpu = resource.cpuPercent != null && Number.isFinite(Number(resource.cpuPercent)) ? Number(resource.cpuPercent) : null;
        const memory = resource.memoryMB != null && Number.isFinite(Number(resource.memoryMB)) ? Number(resource.memoryMB) : null;

        // A late resource response must never overwrite the newer STARTING /
        // STOPPING / RESTARTING state that the lifecycle action is showing.
        if (!(processAction.running && processAction.botId === botId)) {
            setConsoleState(running ? "running" : String(resource.status || "stopped"));
        }

        const selectedBot = bots.find(item => item.id === botId);
        const name = $("#console-server-name");
        if (name) name.textContent = selectedBot?.name || resource.name || "Server";
        const meta = $("#console-server-meta");
        if (meta) {
            meta.textContent = running
                ? ["Up " + formatUptime(resource.uptimeSeconds),
                    cpu !== null ? "CPU " + cpu.toFixed(1) + "%" : null,
                    memory !== null ? "Memory " + Math.round(memory) + " MB" : null].filter(Boolean).join("  ·  ")
                : "Not running";
        }
    } catch (error) {
        const meta = $("#console-server-meta");
        if (activeBotId === botId && meta) meta.textContent = error.message || "Status unavailable";
        // Keep the buttons usable from the last known state if live status fails.
        if (activeBotId === botId && !(processAction.running && processAction.botId === botId)) {
            setConsoleState(bots.find(item => item.id === botId)?.status || "stopped");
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
            <section class="server-overview-section hidden" id="web-address-section" aria-live="polite"></section>
            <section class="server-overview-section" id="server-backups-panel">
                <div class="server-overview-section-heading"><h3>Backups</h3></div>
                <p class="muted">Loading backups…</p>
            </section>
            <section class="server-overview-section">
                <div class="server-overview-section-heading"><h3>Server settings</h3><span class="muted">Name and removal</span></div>
                <div class="server-overview-actions">
                    <button class="secondary-btn" type="button" data-server-rename="${botId}">✎ Rename server</button>
                    <button class="danger-btn" type="button" data-server-delete="${botId}">🗑 Delete server</button>
                </div>
                <p class="muted server-settings-note">Deleting a server permanently removes its files, configuration and deployment history.</p>
            </section>
            <section class="server-overview-section" id="server-backups-panel"><div class="server-overview-section-heading"><h3>Backups</h3></div><p class="muted">Loading backups…</p></section>
            ${resourceResult.status === "rejected" ? '<p class="muted">Live resource measurements could not be loaded. Other server information is shown where available.</p>' : ""}
        </div>
    `;
    loadWebAddressPanel(botId);
    loadBackupsPanel(botId);
}

async function loadWebAddressPanel(botId, notice = "") {
    const section = $("#web-address-section");
    if (!section) return;
    let info;
    try {
        info = (await api("/servers/" + encodeURIComponent(botId) + "/ingress")).ingress;
    } catch { return; }
    if (activeBotId !== botId || !$("#web-address-section")) return;
    // Hidden entirely when the platform has no apps domain, or for bots/workers.
    if (!info || !info.available || info.reason === "type") { section.classList.add("hidden"); return; }
    section.classList.remove("hidden");
    if (!info.eligible) {
        section.innerHTML = '<div class="server-overview-section-heading"><h3>Web address</h3><span class="muted">Paid servers</span></div>' +
            '<p class="muted">A public web address comes with every paid server level. Upgrade this server to publish it on the internet.</p>';
        return;
    }
    const address = info.url
        ? '<a href="' + escapeHTML(info.url) + '" target="_blank" rel="noopener noreferrer">' + escapeHTML(info.url) + '</a>'
        : '<span class="muted">Your address is created the first time you start this server.</span>';
    section.innerHTML = '<div class="server-overview-section-heading"><h3>Web address</h3><span class="muted">' + (info.publicEnabled ? "Public" : "Private") + '</span></div>' +
        '<p class="web-address-url">' + (info.publicEnabled ? address : '<span class="muted">The public address is switched off.</span>') + '</p>' +
        '<form id="web-address-form" class="web-address-form">' +
          '<label class="web-address-switch"><input type="checkbox" id="web-address-enabled"' + (info.publicEnabled ? " checked" : "") + '> Public address</label>' +
          '<label for="web-address-port">Application port</label>' +
          '<div class="web-address-row"><input id="web-address-port" type="number" min="1024" max="65535" inputmode="numeric" value="' + escapeHTML(String(info.appPort)) + '"><button class="secondary-btn" type="submit">Save</button></div>' +
          '<p class="muted startup-help">NEXHOST sets the <code>PORT</code> environment variable to this number. Make your app listen on <code>0.0.0.0</code> and that port. Restart the server after changing it.</p>' +
          '<p class="muted startup-help" id="web-address-message" role="status"></p>' +
        '</form>';
    if (notice) $("#web-address-message").textContent = notice;
    $("#web-address-form").addEventListener("submit", async event => {
        event.preventDefault();
        const message = $("#web-address-message");
        try {
            const result = await api("/servers/" + encodeURIComponent(botId) + "/ingress", {
                method: "PATCH",
                body: JSON.stringify({ appPort: Number($("#web-address-port").value), publicEnabled: $("#web-address-enabled").checked })
            });
            await loadWebAddressPanel(botId, result.message || "Saved.");
        } catch (error) { message.textContent = error.message || "Unable to save."; }
    });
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
            consoleRenderedLogText = null;
            target.innerHTML = `
                <div class="console-screen cx" data-state="stopped">
                    <header class="cx-header">
                        <div class="cx-heading">
                            <h2 id="console-server-name">Loading…</h2>
                            <span id="console-process-status" class="cx-state" role="status">Checking</span>
                        </div>
                        <button type="button" class="console-screen-close cx-close" data-close="details-modal" aria-label="Close console">×</button>
                    </header>
                    <p id="console-server-meta" class="cx-meta">Checking status…</p>

                    <div class="cx-controls" role="group" aria-label="Server controls">
                        <button type="button" class="cx-btn cx-start" data-action="start" data-id="${botId}" disabled>
                            <svg class="cx-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 4.5v15l12-7.5z" fill="currentColor"></path></svg><span class="cx-btn-label">Start</span>
                        </button>
                        <button type="button" class="cx-btn cx-restart" data-action="restart" data-id="${botId}" disabled>
                            <svg class="cx-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.6-5.9M20 4v5h-5"></path></svg><span class="cx-btn-label">Restart</span>
                        </button>
                        <button type="button" class="cx-btn cx-stop" data-action="stop" data-id="${botId}" disabled>
                            <svg class="cx-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor"></rect></svg><span class="cx-btn-label">Stop</span>
                        </button>
                    </div>

                    <section class="cx-terminal" aria-label="Server console">
                        <div class="cx-terminal-bar">
                            <span class="cx-live"><i aria-hidden="true"></i>Live</span>
                            <div class="cx-terminal-actions">
                                <button type="button" class="cx-tool" data-log-action="copy">Copy logs</button>
                                <button type="button" class="cx-tool" data-log-action="clear">Clear</button>
                            </div>
                        </div>
                        <pre class="log-output cx-log is-empty" role="log" aria-live="off" aria-label="Server console output" tabindex="0"><span class="cx-placeholder">Loading console output…</span></pre>
                    </section>
                </div>
            `;

            // Show what is already known straight away; the status request refines it.
            const knownBot = bots.find(item => item.id === activeBotId);
            const knownName = $("#console-server-name");
            if (knownName && knownBot) knownName.textContent = knownBot.name;
            if (processAction.running && processAction.botId === activeBotId) {
                setConsoleState({ start: "starting", stop: "stopping", restart: "restarting" }[processAction.action], processAction.action);
            } else {
                setConsoleState(knownBot?.status || "stopped");
            }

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
                ${githubSource ? "" : `
                    <section class="server-overview-section">
                        <h3>Git deployment settings</h3>
                        <p class="muted">Connect a GitHub repository to enable Git deployments, commit history and rollback.</p>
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
        const server = servers.find(item => item.id === renameButton.dataset.serverRename) ||
            bots.find(item => item.id === renameButton.dataset.serverRename);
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
            await Promise.all([loadServers(), loadBots()]);
            if (activeBotId === server.id) {
                const title = $("#details-title");
                if (title) title.textContent = name.trim();
            }
        } catch (error) { notify(error.message, "error"); }
        return;
    }
    if (!event.target.closest(".server-menu-wrap")) {
        document.querySelectorAll(".server-menu").forEach(item => item.classList.add("hidden"));
        document.querySelectorAll("[data-server-menu-toggle]").forEach(item => item.setAttribute("aria-expanded", "false"));
    }
    const copyButton = event.target.closest("[data-copy-value]");
    if (copyButton) {
        copyText(copyButton.dataset.copyValue, copyButton);
        return;
    }
    const githubButton = event.target.closest("[data-server-connect-github]");
    if (githubButton) {
        openGitHubSourceModal(githubButton.dataset.serverConnectGithub, false);
        return;
    }
    const changeGithubButton = event.target.closest("[data-server-change-github]");
    if (changeGithubButton) {
        openGitHubSourceModal(changeGithubButton.dataset.serverChangeGithub, true);
        return;
    }
    const retryButton = event.target.closest("[data-server-retry]");
    if (retryButton) {
        retryServerInstallation(retryButton.dataset.serverRetry);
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

    if (event.target.closest("[data-scroll-premium]")) {
        setTimeout(() => $("#premium-servers")?.scrollIntoView({ behavior: "smooth", block: "start" }), 80);
    }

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

        if (action === "copy") {
            await copyConsoleOutput(consoleLogElement());
        } else if (action === "clear") {
            if (logAction.disabled) return;
            logAction.disabled = true;
            logRequestRunning = true;
            try {
                await api(`/bots/${encodeURIComponent(activeBotId)}/logs`, { method: "DELETE" });
                consoleRenderedLogText = null;
                renderConsoleLog("");
                notify("Console logs cleared.", "success");
            } catch (error) {
                notify(error.message || "Unable to clear console logs.", "error");
            } finally {
                logRequestRunning = false;
                logAction.disabled = false;
            }
        }
        return;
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
        } else if (action.dataset.action === "details") {
            openDetails(id, "logs");
        } else if (action.dataset.action === "deployments") {
            openDetails(id, "deployments");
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
    if (event.target.id === "bank-transfer-form") {
        await submitBankTransfer(event);
        return;
    }
    if (event.target.id === "admin-refund-form") {
        await submitAdminRefund(event);
        return;
    }
    if (event.target.id === "bank-confirm-form") {
        await submitBankConfirmation(event);
        return;
    }
    if (event.target.id === "balance-topup-form") {
        await submitBalanceTopup(event);
        return;
    }
    if (event.target.id === "crypto-transaction-form") {
        await submitCryptoTransaction(event);
        return;
    }
    if (event.target.id === "crypto-confirm-form") {
        await submitCryptoConfirmation(event);
        return;
    }
    if (event.target.id === "bot-terminal-form") {
        await submitBotTerminalCommand(event);
        return;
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
$("#connect-github-form").addEventListener("input", () => {
    const box = $("#connect-github-error");
    if (box) box.classList.add("hidden");
});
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
    currentSettings.theme = ["light", "system"].includes(event.target.value) ? event.target.value : "dark";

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

$("#petals-toggle").addEventListener("change", event => {
    currentSettings.petals = event.target.checked;
    applySettings();
    showSettingsFeedback(event.target.checked && currentSettings.reducedMotion
        ? "Petals are on but paused while Reduce Animations is on."
        : "Falling petals " + (event.target.checked ? "on" : "off") + ". Save to keep it.");
});

$("#reduced-motion-toggle").addEventListener("change", event => {
    currentSettings.reducedMotion = event.target.checked;
    applySettings();
    showSettingsFeedback(event.target.checked && currentSettings.petals
        ? "Reduce Animations is on, so falling petals are paused. Save to keep it."
        : "Motion preference updated. Save to keep it.");
});

$("#petals-hint-action").addEventListener("click", () => {
    currentSettings.reducedMotion = false;
    $("#reduced-motion-toggle").checked = false;
    applySettings();
    showSettingsFeedback("Reduce Animations is off, petals are back. Save to keep it.");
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
    }
}, 5000);

setInterval(() => {
    if (token && !$("#dashboard").classList.contains("hidden")) {
        loadDashboardExtras();
    }
}, 60000);


// The console log is always live: no pausing, refreshed while the console is open.
setInterval(() => {
    if (document.hidden || !token || detailMode !== "logs") return;
    if ($("#details-modal").classList.contains("hidden")) return;
    loadBotLogs();
}, 1500);

setInterval(() => {
    if (token && !$("#dashboard").classList.contains("hidden")) {
        loadResources();

        if (
            !$("#details-modal").classList.contains("hidden") &&
            detailMode === "logs"
        ) {
            loadBotConsoleResources();
        }
    }
}, 3000);



/* NEXHOST PRIVATE OWNER DASHBOARD */

function paymentReconciliationMethodLabel(method) {
    return ({ bank: "Bank", crypto: "Crypto", mtn_momo: "MTN MoMo", orange_money: "Orange Money" })[method] || method || "—";
}

function adminLedgerKind(kind) {
    return { topup: "Top-up", debit: "Renewal", refund: "Refund" }[kind] || kind;
}

async function loadAdminBalances() {
    const balanceTarget = $("#admin-balance-list");
    const ledgerTarget = $("#admin-ledger-list");
    if (!balanceTarget || !ledgerTarget) return;
    try {
        const result = await api("/billing/admin/balances");
        const balances = Array.isArray(result.balances) ? result.balances : [];
        const ledger = Array.isArray(result.ledger) ? result.ledger : [];
        balanceTarget.innerHTML = balances.length
            ? balances.map(item => "<tr><td>" + escapeHTML(item.email) + "<br><code>" + escapeHTML(item.owner_id) + "</code></td><td>" + escapeHTML(item.currency) + "</td><td>" + escapeHTML(billingMoney(item.balance_minor, item.currency)) + "</td><td>" + escapeHTML(new Date(item.updated_at).toLocaleString()) + "</td></tr>").join("")
            : '<tr><td colspan="4">No account balances yet.</td></tr>';
        ledgerTarget.innerHTML = ledger.length
            ? ledger.map(item => {
                const amount = Number(item.amount_minor);
                const shown = (amount < 0 ? "-" : "+") + billingMoney(Math.abs(amount), item.currency);
                return "<tr><td>" + escapeHTML(new Date(item.created_at).toLocaleString()) + "</td><td>" + escapeHTML(item.email) + "</td><td>" + escapeHTML(adminLedgerKind(item.kind)) + "</td><td>" + escapeHTML(shown) + "</td><td><code>" + escapeHTML(item.reference_id || "") + "</code></td><td>" + escapeHTML(item.actor_id || "—") + "</td><td>" + escapeHTML(item.note || "") + "</td></tr>";
            }).join("")
            : '<tr><td colspan="7">No balance activity yet.</td></tr>';
    } catch (error) {
        balanceTarget.innerHTML = '<tr><td colspan="4">Unable to load balances: ' + escapeHTML(error.message) + '</td></tr>';
    }
}

async function submitAdminRefund(event) {
    event.preventDefault();
    const form = event.target;
    const button = form.querySelector("button[type='submit']");
    const currency = form.elements.currency.value;
    const amount = Number(form.elements.amount.value);
    const amountMinor = currency === "USD" ? Math.round(amount * 100) : Math.round(amount);
    button.disabled = true;
    try {
        await api("/billing/admin/balances/refunds", {
            method: "POST",
            body: {
                ownerId: form.elements.ownerId.value.trim(),
                currency,
                amountMinor,
                reference: form.elements.reference.value.trim(),
                note: form.elements.note.value.trim()
            }
        });
        notify("Refund credited to the balance.");
        form.reset();
        await loadAdminBalances();
    } catch (error) {
        notify(error.message || "Unable to credit the refund.", "error");
    } finally {
        button.disabled = false;
    }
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

async function loadAdminHostCapacity() {
    const fields = {
        cpu: $("#owner-host-cpu"), memory: $("#owner-host-memory"),
        disk: $("#owner-host-disk"), running: $("#owner-host-running"),
        reservations: $("#owner-host-reservations"), queue: $("#owner-host-queues"),
        recommendation: $("#owner-host-recommendation")
    };
    try {
        const result = await api("/support/owner/host-capacity");
        const capacity = result.capacity || {};
        fields.cpu.textContent = capacity.cpu ? `${capacity.cpu.estimatedLoadPercent}% estimated load · ${capacity.cpu.effectiveCores} effective cores` : "Unavailable";
        fields.memory.textContent = capacity.memory ? `${capacity.memory.usedMb} / ${capacity.memory.totalMb} MB · ${capacity.memory.usedPercent}% used` : "Unavailable";
        fields.disk.textContent = capacity.disk ? `${(capacity.disk.usedBytes / 1073741824).toFixed(2)} / ${(capacity.disk.totalBytes / 1073741824).toFixed(2)} GB · ${capacity.disk.usedPercent.toFixed(1)}% used · I/O pressure ${capacity.disk.ioPressureAvg10 == null ? "n/a" : capacity.disk.ioPressureAvg10.toFixed(1) + "%"}` : "Unavailable";
        fields.running.textContent = String(capacity.workloads?.runningServers ?? "—");
        fields.reservations.textContent = String(capacity.workloads?.reservedStarts ?? "—");
        const queues = capacity.workloads?.queues || {};
        fields.queue.textContent = Object.entries(queues).map(([name, q]) => `${name}: ${q.running} running / ${q.waiting} waiting (limit ${q.concurrency})`).join(" · ") || "No queue data";
        const reasons = capacity.reasons || [];
        const recommendations = capacity.recommendations || [];
        fields.recommendation.textContent = reasons.length ? reasons.join(" ") + " " + recommendations.join(" ") : recommendations.join(" ") || "Host capacity is within configured admission thresholds.";
        fields.recommendation.dataset.status = capacity.acceptingNewStarts ? "healthy" : "restricted";
    } catch (error) {
        fields.recommendation.textContent = "Host capacity metrics unavailable: " + error.message;
    }
}

async function loadOwnerDashboard() {
    if (!currentUser || currentUser.role !== "admin") {
        switchView("overview");
        return;
    }

    const customerList = $("#owner-customers-list");
    const ticketList = $("#owner-tickets-list");
    const restrictedList = $("#owner-restricted-emails-list");

    customerList.innerHTML = '<tr><td colspan="7">Loading registered users...</td></tr>';
    ticketList.innerHTML = '<tr><td colspan="6">Loading tickets…</td></tr>';
    if (restrictedList) restrictedList.innerHTML = '<tr><td colspan="5">Loading restricted addresses...</td></tr>';

    loadPaymentReconciliation();
    loadAdminBalances();
    loadAdminServerOverview();
    loadAdminRefunds();
    loadAdminHostCapacity();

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
    const approveRefund = event.target.closest("[data-refund-approve]");
    if (approveRefund) { reviewOwnerRefund(approveRefund.dataset.refundApprove, "approved"); return; }
    const rejectRefund = event.target.closest("[data-refund-reject]");
    if (rejectRefund) { reviewOwnerRefund(rejectRefund.dataset.refundReject, "rejected"); return; }
    if (event.target.closest("#owner-server-refresh")) { loadAdminServerOverview(); return; }
    if (event.target.closest("#owner-refund-refresh")) { loadAdminRefunds(); return; }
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


document.addEventListener("click", event => {
    const card = event.target.closest("[data-server-card]");
    if (!card || event.target.closest("button, a, input, select, textarea")) return;
    const id = card.dataset.serverCard;
    if (id && bots.some(bot => bot.id === id)) openDetails(id, "overview");
});
document.addEventListener("keydown", event => {
    const card = event.target.closest("[data-server-card]");
    if (!card || event.target !== card || !["Enter", " "].includes(event.key)) return;
    event.preventDefault();
    const id = card.dataset.serverCard;
    if (id && bots.some(bot => bot.id === id)) openDetails(id, "overview");
});

async function loadAdminServerOverview() {
    const target = $("#owner-servers-list");
    const summary = $("#owner-server-summary");
    if (!target) return;
    target.innerHTML = '<tr><td colspan="10">Loading platform servers...</td></tr>';
    try {
        const result = await api("/billing/admin/servers");
        const stats = result.statistics || {};
        if (summary) {
            summary.textContent = `Total: ${Number(stats.total_servers) || 0} · Running: ${Number(stats.running_servers) || 0} · Stopped: ${Number(stats.stopped_servers) || 0} · Awaiting source: ${Number(stats.awaiting_source_servers) || 0} · Failed: ${Number(stats.failed_servers) || 0} · Provisioning: ${Number(stats.provisioning_servers) || 0}`;
        }
        const servers = Array.isArray(result.servers) ? result.servers : [];
        if (!servers.length) {
            target.innerHTML = '<tr><td colspan="10">No servers have been created.</td></tr>';
            return;
        }
        const dateText = value => {
            if (!value) return "—";
            const date = new Date(value);
            return Number.isNaN(date.getTime()) ? "—" : escapeHTML(date.toLocaleDateString());
        };
        target.innerHTML = servers.map(server => {
            const resources = server.cpu_cores || server.memory_mb
                ? `${Number(server.cpu_cores) || 0} vCPU / ${Number(server.memory_mb) || 0} MB`
                : "Free allowance";
            const storage = server.included_storage_bytes
                ? `${(Number(server.included_storage_bytes) / (1024 ** 3)).toFixed(1)} GiB`
                : "Free allowance";
            return `<tr>
                <td><strong>${escapeHTML(server.name || "Unnamed")}</strong><br><small>${escapeHTML(server.id)}</small></td>
                <td>${escapeHTML(server.owner_email || server.owner_id)}</td>
                <td>${escapeHTML(server.application_type || "—")}</td>
                <td>${escapeHTML(server.runtime || "—")}</td>
                <td><span class="status ${server.status === "running" ? "running" : server.status === "failed" ? "stopped" : ""}">${escapeHTML(server.status || "unknown")}</span></td>
                <td>${escapeHTML(server.product_name || "Free")}</td>
                <td>${escapeHTML(server.subscription_status || "free")}</td>
                <td>${resources}</td>
                <td>${storage}</td>
                <td>${dateText(server.created_at)}</td>
            </tr>`;
        }).join("");
    } catch (error) {
        target.innerHTML = '<tr><td colspan="10">Unable to load platform servers: ' + escapeHTML(error.message) + '</td></tr>';
        if (summary) summary.textContent = "Server statistics are unavailable.";
    }
}

async function loadAdminRefunds() {
    const target = $("#owner-refunds-list");
    if (!target) return;
    target.innerHTML = '<tr><td colspan="9">Loading refund requests...</td></tr>';
    const status = $("#owner-refund-status")?.value || "all";
    try {
        const result = await api("/billing/admin/refunds?status=" + encodeURIComponent(status));
        const refunds = Array.isArray(result.refunds) ? result.refunds : [];
        if (!refunds.length) {
            target.innerHTML = '<tr><td colspan="9">No refund requests match this filter.</td></tr>';
            return;
        }
        target.innerHTML = refunds.map(refund => {
            const reviewable = ["requested", "under_review"].includes(refund.status);
            const actions = reviewable
                ? `<button class="small-btn" data-refund-approve="${escapeHTML(refund.id)}">Approve</button> <button class="small-btn danger" data-refund-reject="${escapeHTML(refund.id)}">Reject</button>`
                : '<span class="muted">No action available</span>';
            const requested = refund.created_at ? new Date(refund.created_at).toLocaleString() : "—";
            return `<tr>
                <td><code>${escapeHTML(refund.id)}</code></td>
                <td>${escapeHTML(refund.user_email || refund.user_id)}${refund.paid_from_balance ? "<br><strong>Paid from balance: refund to balance only</strong>" : ""}</td>
                <td><code>${escapeHTML(refund.order_id)}</code><br>${escapeHTML(refund.plan_name || "—")}</td>
                <td>${escapeHTML(billingMoney(refund.amount_minor, refund.currency))}</td>
                <td>${escapeHTML(refund.reason || "—")}</td>
                <td><span class="billing-order-status ${escapeHTML(refund.status)}">${escapeHTML(refund.status)}</span></td>
                <td>${escapeHTML(refund.review_note || "—")}</td>
                <td>${escapeHTML(requested)}</td>
                <td>${actions}</td>
            </tr>`;
        }).join("");
    } catch (error) {
        target.innerHTML = '<tr><td colspan="9">Unable to load refund requests: ' + escapeHTML(error.message) + '</td></tr>';
    }
}

async function reviewOwnerRefund(refundId, status) {
    const action = status === "approved" ? "approve" : "reject";
    if (!confirm(`Are you sure you want to ${action} this refund request? This does not transfer money.`)) return;
    const note = prompt("Enter a review note (at least 5 characters):");
    if (note === null) return;
    if (note.trim().length < 5) {
        notify("Please enter a review note of at least 5 characters.");
        return;
    }
    try {
        const result = await api(`/billing/admin/refunds/${encodeURIComponent(refundId)}`, {
            method: "PATCH",
            body: JSON.stringify({ status, note: note.trim() })
        });
        notify(result.moneyTransferred === false
            ? "Refund request reviewed. No money was transferred."
            : "Refund request updated.");
        await loadAdminRefunds();
    } catch (error) {
        notify(error.message);
    }
}
