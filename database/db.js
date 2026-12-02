// Compatibility entry point for older internal imports. SQLite is retained
// only by the explicit read-only migration/recovery tooling; it is never opened
// by the running application.
module.exports = require("./postgres");
