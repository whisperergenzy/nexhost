require("dotenv").config();

const {
    initializeDatabase,
    closeDatabase
} = require("../database/postgres");

const { cleanupExpiredSessions } = require("./services/auth.service");

const app = require("./app");
const ingressService = require("./services/ingress.service");
const ingressProxy = require("./ingress/proxy");
const attachInteractiveTerminal = require("./services/interactive-terminal.service");
const manager = require("./services/process-manager");
const serverProvisioningWorker = require("./services/server-provisioning.worker");
const serverUptimeMonitor = require("./services/server-uptime-monitor");
const gitDeploy = require("./services/git-deploy.service");
const serverLifecycle = require("./services/server-lifecycle.service");

const {
    startSupportEmailListener,
    stopSupportEmailListener
} = require("./services/support-email-listener");

const PORT = process.env.PORT || 3000;

let server;
let shuttingDown = false;
let restoring = Promise.resolve();

async function startServer() {
    await initializeDatabase();
    console.log("[NEXHOST] PostgreSQL initialized.");

    await cleanupExpiredSessions();
    console.log("[NEXHOST] Expired sessions cleaned.");

    await manager.recoverStaleBots();
    // Git deployments run inside this process, so any still marked in flight
    // at boot were interrupted by the previous shutdown.
    const interrupted = await require("../database/postgres").query(`
        UPDATE deployments
        SET status = 'failed', finished_at = CURRENT_TIMESTAMP,
            error_message = 'The deployment was interrupted by a server restart.'
        WHERE source_type = 'git' AND status IN ('queued', 'installing', 'starting')
    `);
    if (interrupted.rowCount) {
        console.log(`[NEXHOST] Closed ${interrupted.rowCount} interrupted Git deployment(s).`);
    }
    await serverProvisioningWorker.start();
    await serverUptimeMonitor.start();
    await serverLifecycle.start();
    require("./services/mobile-money-checkout.service").startReconciliation();
    gitDeploy.startAutoDeployPolling();
    console.log("[NEXHOST] Server provisioning and uptime monitors started.");

    startSupportEmailListener();

    server = app.listen(PORT, "0.0.0.0", () => {
        console.log(`
╔══════════════════════════════════╗
║          NEXHOST v0.3.0          ║
║                                  ║
║       Hosting Engine Ready       ║
║                                  ║
║  Server: http://127.0.0.1:${PORT}  ║
╚══════════════════════════════════╝
        `);
    });
    server.on("upgrade", (req, socket, head) => {
        if (ingressService.isAppHost(req.headers.host)) ingressProxy.handleUpgrade(req, socket, head);
    });
    attachInteractiveTerminal(server);

    restoring = require("./services/workload-restore.service").restoreWorkloads({ isStopping: () => shuttingDown })
        .then(result => console.log(`[NEXHOST] Restarted ${result.restarted} workload(s), ${result.failed} failed.`))
        .catch(error => console.error("[NEXHOST] Workload restore failed:", error.message));
}

async function shutdown(signal) {
    if (shuttingDown) return;

    shuttingDown = true;

    console.log(`\n[NEXHOST] ${signal} received. Shutting down...`);

    if (server) {
        server.close();

        if (typeof server.closeAllConnections === "function") {
            server.closeAllConnections();
        }
    }

    serverProvisioningWorker.stop();
    serverUptimeMonitor.stop();
    serverLifecycle.stop();
    gitDeploy.stopAutoDeployPolling();

    try {
        await stopSupportEmailListener();
    } catch (error) {
        console.error("[NEXHOST] Support email shutdown error:", error);
    }

    // Let a start that is already under way finish, so stopAll() sees its container.
    await restoring;

    try {
        const result = await manager.stopAll();

        console.log(
            `[NEXHOST] Bot shutdown complete. Stopped: ${result.stopped}, Failed: ${result.failed}`
        );
    } catch (error) {
        console.error("[NEXHOST] Shutdown error:", error);
    }

    try {
        await closeDatabase();
        console.log("[NEXHOST] Database connection closed.");
    } catch (error) {
        console.error("[NEXHOST] Database close error:", error);
    }

    process.exit(0);
}

startServer().catch(error => {
    console.error("[NEXHOST] Startup failed:", error);
    process.exitCode = 1;
});

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
