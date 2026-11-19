const activeBots = new Set();

module.exports = function botLifecycleLock(req, res, next) {
    const id = req.params.id;
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

    if (typeof id !== "string" || !uuid.test(id)) {
        return res.status(400).json({ success: false, message: "Invalid bot ID." });
    }

    if (activeBots.has(id)) {
        return res.status(409).json({
            success: false,
            message: "Another operation is already running for this bot."
        });
    }

    activeBots.add(id);
    let released = false;

    function release() {
        if (released) return;
        released = true;
        activeBots.delete(id);
    }

    res.once("finish", release);
    res.once("close", release);
    next();
};
