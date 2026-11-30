const { readFile } = require("node:fs/promises");
const path = require("node:path");
const db = require("./db");

async function initializeCampusPilot() {
  if (new URL(process.env.DATABASE_URL).pathname !== "/aot_campus_pilot") {
    throw new Error("The campus pilot requires the separate aot_campus_pilot database");
  }

  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(201160111)");
    const { rows: [state] } = await client.query(
      "SELECT current_database() AS name, to_regclass('public.aot_campus_pilot_setup') IS NOT NULL AS initialized, " +
      "EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public') AS populated"
    );
    if (state.name !== "aot_campus_pilot" || (!state.initialized && state.populated)) {
      throw new Error("Campus pilot database must be empty on first start");
    }
    if (!state.initialized) {
      const schema = await readFile(path.join(__dirname, "schema.sql"), "utf8");
      const migration = await readFile(path.join(__dirname, "migrations", "001-campus-firebase-identity.sql"), "utf8");
      await client.query(schema.split("-- SEED DATA:")[0].replace('CREATE EXTENSION IF NOT EXISTS "uuid-ossp";', ""));
      await client.query(migration);
      await client.query(`INSERT INTO communities (id, name, description, type, category)
        VALUES ('c-global', 'Common Space', 'A public community within AOT Connect.', 'COMMON', 'OFFICIAL')`);
      await client.query("CREATE TABLE aot_campus_pilot_setup (singleton boolean PRIMARY KEY)");
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { initializeCampusPilot };
