const { readFile } = require("node:fs/promises");
const path = require("node:path");
const bcrypt = require("bcrypt");
const db = require("./db");

async function initializePreviewDatabase() {
  const connection = new URL(process.env.DATABASE_URL);
  if (!/^\/aot_preview(?:_[a-z0-9]+)?$/.test(connection.pathname)) {
    throw new Error("The preview requires a separate aot_preview database");
  }

  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(714613051)");
    const { rows: [state] } = await client.query(
      "SELECT to_regclass('public.aot_preview_initialized') IS NOT NULL AS initialized, " +
      "EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public') AS populated"
    );
    if (!state.initialized) {
      if (state.populated) throw new Error("The preview database must be empty before its first start");
      const schema = await readFile(path.join(__dirname, "schema.sql"), "utf8");
      await client.query(schema.split("-- SEED DATA:")[0].replace('CREATE EXTENSION IF NOT EXISTS "uuid-ossp";', ""));

      const accounts = [
        ["u-preview-student", "student@aot.edu.in", "preview_student", "Preview Student", "STUDENT", "password123"],
        ["u-preview-admin", "admin@aot.edu.in", "preview_admin", "Preview Admin", "ADMIN", "admin123"],
      ];
      for (const [id, email, username, name, role, password] of accounts) {
        const hash = await bcrypt.hash(password, 10);
        await client.query(
          "INSERT INTO users (id, email, username, full_name, role, department, year, password_hash, is_verified) VALUES ($1,$2,$3,$4,$5,'CSE','4th Year',$6,TRUE)",
          [id, email, username, name, role, hash]
        );
      }
      await client.query(`INSERT INTO communities (id, name, description, type, category, member_count)
        VALUES ('c-global', 'Common Space', 'A sample community for the private preview.', 'COMMON', 'OFFICIAL', 2)`);
      await client.query("INSERT INTO community_members (community_id, user_id) SELECT 'c-global', id FROM users");
      await client.query(`INSERT INTO chats (id, initiator_id, status, last_message_content, last_message_time)
        VALUES ('chat-preview', 'u-preview-admin', 'ACCEPTED', 'Welcome to the private preview!', CURRENT_TIMESTAMP)`);
      await client.query("INSERT INTO chat_participants (chat_id, user_id) SELECT 'chat-preview', id FROM users");
      await client.query(`INSERT INTO messages (id, chat_id, sender_id, content)
        VALUES ('msg-preview', 'chat-preview', 'u-preview-admin', 'Welcome to the private preview!')`);
      await client.query("CREATE TABLE aot_preview_initialized (singleton boolean PRIMARY KEY)");
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { initializePreviewDatabase };
