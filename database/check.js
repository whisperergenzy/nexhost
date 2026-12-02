const { query, closeDatabase } = require("./postgres");

async function checkDatabase() {
    try {
        const version = await query("SELECT version() AS version");
        const tables = await query(`
            SELECT table_name AS name
            FROM information_schema.tables
            WHERE table_schema = current_schema()
              AND table_type = 'BASE TABLE'
            ORDER BY table_name
        `);

        console.log("\n━━━ NEXHOST POSTGRESQL DATABASE ━━━");
        console.log("PostgreSQL version:", version.rows[0].version);
        console.log("\nRegistered tables:");

        for (const table of tables.rows) {
            console.log("  ✓", table.name);
        }

        console.log("\nDatabase connectivity verification successful.");
    } catch (error) {
        console.error("[DATABASE ERROR]", error.message);
        process.exitCode = 1;
    } finally {
        await closeDatabase();
    }
}

checkDatabase().catch(error => {
    console.error("[DATABASE CHECK]", error.message);
    process.exitCode = 1;
});
