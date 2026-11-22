const test = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { TABLES, inspectSource, normalizeImportedRow } = require("../database/migrate-sqlite-to-postgres");

function fixture() {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY)");
    for (let v = 1; v <= 13; v++) db.prepare("INSERT INTO schema_migrations VALUES (?)").run(v);
    for (const table of TABLES) {
        db.exec(`CREATE TABLE "${table.name}" (${table.columns.map(c => `"${c}"`).join(", ")})`);
    }
    const user = TABLES.find(t => t.name === "users");
    db.prepare(`INSERT INTO users (${user.columns.map(c => `"${c}"`).join(", ")})
      VALUES (${user.columns.map(() => "?").join(", ")})`).run(
        "fixture-user", "fixture", "fixture@example.test", "password-hash", "user",
        0, 0, "2026-01-01 00:00:00", "2026-01-01 00:00:00");
    const env = TABLES.find(t => t.name === "bot_environment_variables");
    db.prepare(`INSERT INTO bot_environment_variables (
      ${env.columns.map(c => `"${c}"`).join(", ")})
      VALUES (${env.columns.map(() => "?").join(", ")})`).run(
        "fixture-bot", "NULLABLE_SAMPLE", null, null, "ciphertext-fixture", null);
    return db;
}

test("SQLite inspection fingerprints fixture rows with nullable encrypted-config fields", () => {
    const db = fixture();
    try {
        const result = inspectSource(db);
        assert.equal(result.counts.users, 1);
        assert.equal(result.counts.bot_environment_variables, 1);
        assert.equal(result.totalRows, 2);
        assert.match(result.fingerprint, /^[a-f0-9]{64}$/);
    } finally { db.close(); }
});

test("SQLite inspection fingerprint changes when source values change", () => {
    const db = fixture();
    try {
        const before = inspectSource(db).fingerprint;
        db.prepare("UPDATE users SET email = ? WHERE id = ?").run("updated@example.test", "fixture-user");
        assert.notEqual(inspectSource(db).fingerprint, before);
    } finally { db.close(); }
});

test("SQLite inspection rejects missing migration version", () => {
    const db = fixture();
    try {
        db.prepare("DELETE FROM schema_migrations WHERE version = 13").run();
        assert.throws(() => inspectSource(db), /missing one or more migrations/);
    } finally { db.close(); }
});

test("import row normalization preserves nulls and normalizes timestamps and integers", () => {
    const table = { columns: ["created_at", "revoked_at", "attempts", "uid", "ciphertext"] };
    const normalized = normalizeImportedRow(table, {
        created_at: "2026-01-02 03:04:05",
        revoked_at: null,
        attempts: "4",
        uid: 17,
        ciphertext: "encrypted-data"
    });
    assert.deepEqual(normalized, [
        "2026-01-02T03:04:05.000Z", null, 4, 17, "encrypted-data"
    ]);
});

test("import row normalization leaves invalid timestamp text and unsafe integers unchanged", () => {
    const table = { columns: ["created_at", "attempts"] };
    const normalized = normalizeImportedRow(table, {
        created_at: "not-a-timestamp",
        attempts: "9007199254740993"
    });
    assert.deepEqual(normalized, ["not-a-timestamp", "9007199254740993"]);
});
