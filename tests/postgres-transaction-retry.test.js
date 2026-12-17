const test = require("node:test");
const assert = require("node:assert/strict");

const enabled = process.env.POSTGRES_INTEGRATION === "true" &&
    typeof process.env.DATABASE_URL === "string" &&
    process.env.DATABASE_URL.trim();

function coded(code) {
    const error = new Error("simulated " + code);
    error.code = code;
    return error;
}

test("transaction error classification", () => {
    process.env.DATABASE_URL = process.env.DATABASE_URL || "postgres://u@127.0.0.1:1/none";
    const { isRetryableTransactionError } = require("../database/postgres");
    assert.equal(isRetryableTransactionError(coded("40001")), true);
    assert.equal(isRetryableTransactionError(coded("40P01")), true);
    assert.equal(isRetryableTransactionError(coded("23505")), false);
    assert.equal(isRetryableTransactionError(null), false);
});

test("real PostgreSQL: SERIALIZABLE transactions retry on serialization failure", { skip: !enabled && "Requires POSTGRES_INTEGRATION=true and DATABASE_URL" }, async () => {
    const database = require("../database/postgres");
    let runs = 0;
    const value = await database.withTransaction(async client => {
        runs += 1;
        if (runs < 3) throw coded("40001");
        return (await client.query("SELECT 42 AS answer")).rows[0].answer;
    }, { isolationLevel: "SERIALIZABLE" });
    assert.equal(value, 42);
    assert.equal(runs, 3);
});

test("real PostgreSQL: retries stop after the attempt limit and other errors are not retried", { skip: !enabled && "Requires POSTGRES_INTEGRATION=true and DATABASE_URL" }, async () => {
    const database = require("../database/postgres");

    let runs = 0;
    await assert.rejects(
        database.withTransaction(async () => { runs += 1; throw coded("40001"); }, { isolationLevel: "SERIALIZABLE" }),
        error => error.code === "40001"
    );
    assert.equal(runs, 4);

    runs = 0;
    await assert.rejects(
        database.withTransaction(async () => { runs += 1; throw coded("23505"); }, { isolationLevel: "SERIALIZABLE" }),
        error => error.code === "23505"
    );
    assert.equal(runs, 1);

    runs = 0;
    await assert.rejects(
        database.withTransaction(async () => { runs += 1; throw coded("40001"); }),
        error => error.code === "40001"
    );
    assert.equal(runs, 1);
});

test("real PostgreSQL: a genuine write conflict under SERIALIZABLE completes via retry", { skip: !enabled && "Requires POSTGRES_INTEGRATION=true and DATABASE_URL" }, async () => {
    const database = require("../database/postgres");
    await database.query("CREATE TABLE IF NOT EXISTS retry_probe (id INT PRIMARY KEY, n INT NOT NULL)");
    await database.query("DELETE FROM retry_probe");
    await database.query("INSERT INTO retry_probe VALUES (1, 0)");
    try {
        const increment = () => database.withTransaction(async client => {
            const current = (await client.query("SELECT n FROM retry_probe WHERE id = 1")).rows[0].n;
            await new Promise(resolve => setTimeout(resolve, 30));
            await client.query("UPDATE retry_probe SET n = $1 WHERE id = 1", [current + 1]);
        }, { isolationLevel: "SERIALIZABLE" });

        await Promise.all([increment(), increment(), increment()]);
        const final = await database.query("SELECT n FROM retry_probe WHERE id = 1");
        assert.equal(final.rows[0].n, 3);
    } finally {
        await database.query("DROP TABLE IF EXISTS retry_probe");
    }
});

test.after(async () => {
    if (enabled) await require("../database/postgres").closeDatabase();
});
