const activeBots = new Set();

function acquireBotLock(id) {
    if (activeBots.has(id)) return null;

    activeBots.add(id);
    let released = false;

    return function release() {
        if (released) return;
        released = true;
        activeBots.delete(id);
    };
}

function botLifecycleLock(req, res, next) {
    const id = req.params.id;
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

    if (typeof id !== "string" || !uuid.test(id)) {
        return res.status(400).json({ success: false, message: "Invalid bot ID." });
    }

    const release = acquireBotLock(id);
    if (!release) {
        return res.status(409).json({
            success: false,
            message: "Another operation is already running for this bot."
        });
    }

    res.once("finish", release);
    res.once("close", release);
    next();
}

botLifecycleLock.acquire = acquireBotLock;

// Operations that carry on after their HTTP response. Requests are still let through,
// so a stop can cancel a start, but background jobs must wait.
const background = new Set();
botLifecycleLock.markBackground = id => background.add(id);
botLifecycleLock.clearBackground = id => background.delete(id);
botLifecycleLock.isBusy = id => background.has(id) || activeBots.has(id);

module.exports = botLifecycleLock;