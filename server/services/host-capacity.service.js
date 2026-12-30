const os = require("node:os");
const fs = require("node:fs/promises");
const storage = require("../../storage/paths");
const { query } = require("../../database/postgres");
const scheduler = require("./workload-scheduler.service");

const DEFAULTS = Object.freeze({
    cpuRejectPercent: 80,
    memoryRejectPercent: 85,
    diskRejectPercent: 85,
    memoryReserveMb: 512
});

function setting(name, fallback, min, max) {
    const raw = process.env[name];
    const value = raw == null || raw === "" ? fallback : Number(raw);
    if (!Number.isFinite(value) || value < min || value > max) {
        throw new Error(`${name} must be between ${min} and ${max}.`);
    }
    return value;
}

async function readText(file) {
    try { return (await fs.readFile(file, "utf8")).trim(); }
    catch { return null; }
}

async function readCgroup() {
    const [cpuMax, memoryMax, memoryCurrent] = await Promise.all([
        readText("/sys/fs/cgroup/cpu.max"),
        readText("/sys/fs/cgroup/memory.max"),
        readText("/sys/fs/cgroup/memory.current")
    ]);
    const [quota, period] = String(cpuMax || "").split(/\s+/).map(Number);
    const cpuLimit = quota > 0 && period > 0 ? quota / period : os.cpus().length;
    const memoryLimit = memoryMax && memoryMax !== "max" ? Number(memoryMax) : os.totalmem();
    const memoryUsage = memoryCurrent == null ? null : Number(memoryCurrent);
    return {
        cpuLimit: Number.isFinite(cpuLimit) && cpuLimit > 0 ? Math.min(cpuLimit, os.cpus().length) : os.cpus().length,
        memoryLimitBytes: Number.isFinite(memoryLimit) && memoryLimit > 0 ? Math.min(memoryLimit, os.totalmem()) : os.totalmem(),
        memoryUsageBytes: Number.isFinite(memoryUsage) && memoryUsage >= 0 ? memoryUsage : null
    };
}

function parsePressureAvg10(source) {
    if (!source) return null;
    const line = source.split(/\r?\n/).find(value => value.startsWith("some "));
    const match = line && line.match(/\bavg10=([0-9.]+)/);
    return match ? Number(match[1]) : null;
}

async function getSnapshot() {
    const [cgroup, ioPressureSource, memoryPressureSource] = await Promise.all([
        readCgroup(),
        readText("/proc/pressure/io"),
        readText("/proc/pressure/memory")
    ]);
    const ioPressureAvg10 = parsePressureAvg10(ioPressureSource);
    const memoryPressureAvg10 = parsePressureAvg10(memoryPressureSource);
    const memoryTotalBytes = cgroup.memoryLimitBytes;
    const memoryUsedBytes = cgroup.memoryUsageBytes == null
        ? Math.max(0, memoryTotalBytes - os.freemem())
        : Math.min(memoryTotalBytes, cgroup.memoryUsageBytes);
    const cpuCount = Math.max(1, cgroup.cpuLimit);
    // Linux load average is a host-level pressure estimate, not an exact CPU
    // utilization reading. Keep the field explicitly labelled as estimated.
    const load = os.loadavg()[0] || 0;
    const cpuLoadPercent = Math.min(100, Math.max(0, load / cpuCount * 100));
    let disk = null;
    try {
        const stat = await fs.statfs(storage.root);
        const totalBytes = Number(stat.blocks) * Number(stat.bsize);
        const availableBytes = Number(stat.bavail) * Number(stat.bsize);
        disk = {
            totalBytes,
            availableBytes,
            usedBytes: Math.max(0, totalBytes - availableBytes),
            usedPercent: totalBytes > 0 ? Math.max(0, Math.min(100, (totalBytes - availableBytes) / totalBytes * 100)) : null
        };
    } catch { /* Disk metrics may be unavailable on unsupported filesystems. */ }

    const thresholds = {
        cpuRejectPercent: setting("NEXHOST_HOST_CPU_REJECT_PERCENT", DEFAULTS.cpuRejectPercent, 50, 99),
        memoryRejectPercent: setting("NEXHOST_HOST_MEMORY_REJECT_PERCENT", DEFAULTS.memoryRejectPercent, 50, 99),
        diskRejectPercent: setting("NEXHOST_HOST_DISK_REJECT_PERCENT", DEFAULTS.diskRejectPercent, 50, 99),
        memoryReserveMb: setting("NEXHOST_HOST_MEMORY_RESERVE_MB", DEFAULTS.memoryReserveMb, 128, 1048576)
    };
    const memoryUsedPercent = memoryTotalBytes > 0 ? memoryUsedBytes / memoryTotalBytes * 100 : 100;
    const reasons = [];
    if (cpuLoadPercent >= thresholds.cpuRejectPercent) reasons.push("Host CPU pressure is above the safe start threshold.");
    if (memoryUsedPercent >= thresholds.memoryRejectPercent) reasons.push("Host memory usage is above the safe start threshold.");
    if (disk && disk.usedPercent >= thresholds.diskRejectPercent) reasons.push("Host storage usage is above the safe start threshold.");
    if (ioPressureAvg10 != null && ioPressureAvg10 >= setting("NEXHOST_HOST_IO_PRESSURE_REJECT_PERCENT", 25, 1, 99)) {
        reasons.push("Host disk I/O pressure is above the safe start threshold.");
    }
    return {
        sampledAt: new Date().toISOString(),
        cpu: { logicalCores: os.cpus().length, effectiveCores: Number(cpuCount.toFixed(2)), loadAverage1m: Number(load.toFixed(2)), estimatedLoadPercent: Number(cpuLoadPercent.toFixed(1)) },
        memory: { totalMb: Math.round(memoryTotalBytes / 1048576), usedMb: Math.round(memoryUsedBytes / 1048576), availableMb: Math.max(0, Math.floor((memoryTotalBytes - memoryUsedBytes) / 1048576)), usedPercent: Number(memoryUsedPercent.toFixed(1)) },
        disk: disk ? { ...disk, ioPressureAvg10 } : null,
        pressure: { ioAvg10: ioPressureAvg10, memoryAvg10: memoryPressureAvg10 },
        thresholds,
        acceptingNewStarts: reasons.length === 0,
        reasons
    };
}

async function assertCanStart({ memoryLimit, cpuLimit } = {}) {
    const snapshot = await getSnapshot();
    const requestedMemoryMb = typeof memoryLimit === "string"
        ? Number(memoryLimit.replace(/m$/i, ""))
        : Number(memoryLimit || 0);
    const reserveMb = snapshot.thresholds.memoryReserveMb;
    if (!snapshot.acceptingNewStarts) {
        const error = new Error("The hosting machine is temporarily at capacity. Your server has not been stopped. Please try again later.");
        error.code = "HOST_CAPACITY_EXHAUSTED";
        error.details = snapshot.reasons;
        throw error;
    }
    if (Number.isFinite(requestedMemoryMb) && requestedMemoryMb > 0 &&
        snapshot.memory.availableMb < requestedMemoryMb + reserveMb) {
        const error = new Error("The hosting machine does not have enough available memory to safely start this server. Please try again later.");
        error.code = "HOST_CAPACITY_EXHAUSTED";
        throw error;
    }
    const requestedCpu = Number(cpuLimit || 0);
    if (Number.isFinite(requestedCpu) && requestedCpu > snapshot.cpu.effectiveCores) {
        const error = new Error("This server's CPU allocation exceeds the machine's available CPU capacity.");
        error.code = "HOST_CAPACITY_EXHAUSTED";
        throw error;
    }
    return snapshot;
}

async function getAdminOverview() {
    const snapshot = await getSnapshot();
    const [running, reserved, queued] = await Promise.all([
        query("SELECT COUNT(*)::int AS count FROM bots WHERE status='running'"),
        query("SELECT COUNT(*)::int AS count FROM bot_runtime_reservations"),
        query("SELECT COUNT(*)::int AS count FROM server_provisioning_jobs WHERE status IN ('queued','provisioning','installing')")
    ]);
    return {
        ...snapshot,
        workloads: {
            runningServers: Number(running.rows[0]?.count || 0),
            reservedStarts: Number(reserved.rows[0]?.count || 0),
            provisioningJobs: Number(queued.rows[0]?.count || 0),
            queues: scheduler.getStats()
        },
        recommendations: snapshot.reasons.length
            ? ["New starts are being rejected until host pressure falls.", "Consider adding CPU, RAM or storage based on the saturated resource."]
            : snapshot.memory.usedPercent >= 75 || snapshot.cpu.estimatedLoadPercent >= 70 || (snapshot.disk?.usedPercent || 0) >= 75
                ? ["Host capacity is approaching its configured safety thresholds. Review sustained trends before upgrading."]
                : []
    };
}

module.exports = { getSnapshot, assertCanStart, getAdminOverview };
