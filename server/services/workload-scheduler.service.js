const DEFAULT_LIMITS = Object.freeze({ install: 2, build: 1, start: 3, restart: 2, stop: 5 });
const queues = new Map();
const active = new Map();

function limitFor(name) {
    const key = "NEXHOST_" + name.toUpperCase() + "_CONCURRENCY";
    const raw = process.env[key];
    const value = raw == null || raw === "" ? DEFAULT_LIMITS[name] : Number(raw);
    if (!Number.isSafeInteger(value) || value < 1 || value > 32) {
        throw new Error(`${key} must be an integer between 1 and 32.`);
    }
    return value;
}

function state(name) {
    if (!queues.has(name)) queues.set(name, { pending: [], running: 0 });
    return queues.get(name);
}

function drain(name) {
    const queue = state(name);
    const limit = limitFor(name);
    while (queue.running < limit && queue.pending.length) {
        const item = queue.pending.shift();
        clearTimeout(item.timer);
        queue.running++;
        active.set(name, queue.running);
        Promise.resolve().then(item.task).then(item.resolve, item.reject).finally(() => {
            queue.running--;
            active.set(name, queue.running);
            drain(name);
        });
    }
}

// maxWaitMs limits how long a task may wait for a free slot. Without it, a task
// queued behind a stuck one waits forever and the server looks frozen.
function run(name, task, { maxWaitMs = 0 } = {}) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_LIMITS, name) || typeof task !== "function") {
        return Promise.reject(new Error("Unsupported workload queue."));
    }
    return new Promise((resolve, reject) => {
        const queue = state(name);
        const item = { task, resolve, reject, queuedAt: Date.now(), timer: null };
        if (maxWaitMs > 0) {
            item.timer = setTimeout(() => {
                const index = queue.pending.indexOf(item);
                if (index === -1) return;
                queue.pending.splice(index, 1);
                const error = new Error("Timed out waiting for a free worker. Try again in a few minutes.");
                error.code = "WORKLOAD_WAIT_TIMEOUT";
                reject(error);
            }, maxWaitMs);
        }
        queue.pending.push(item);
        drain(name);
    });
}

function getStats() {
    return Object.fromEntries(Object.keys(DEFAULT_LIMITS).map(name => {
        const queue = state(name);
        return [name, { running: queue.running, waiting: queue.pending.length, concurrency: limitFor(name) }];
    }));
}

module.exports = { run, getStats };
