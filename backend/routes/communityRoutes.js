const express = require("express");
const router = express.Router();
const db = require("../db");

// The user's department/year is read from PostgreSQL, never from client claims.
const visibility = `(
  (c.type <> 'RESTRICTED_YEAR' AND (c.is_private = FALSE OR EXISTS (SELECT 1 FROM community_members member WHERE member.community_id = c.id AND member.user_id = $1)))
  OR (c.type = 'RESTRICTED_YEAR' AND EXISTS (
    SELECT 1 FROM users viewer
    WHERE viewer.id = $1
      AND (viewer.role = 'ADMIN'
        OR c.id = 'c-restricted-' || viewer.department || '-' || REPLACE(viewer.year, ' ', ''))
  ))
)`;

router.get("/", async (req, res) => {
  try {
    const result = await db.query(`
      SELECT c.*, EXISTS (
        SELECT 1 FROM community_members cm WHERE cm.community_id = c.id AND cm.user_id = $1
      ) AS is_member
      FROM communities c WHERE ${visibility}
      ORDER BY c.created_at DESC
    `, [req.user.id]);
    res.json(result.rows);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Unable to load communities" });
  }
});

router.post("/join", async (req, res) => {
  const { communityId } = req.body || {};
  if (typeof communityId !== "string") return res.status(400).json({ error: "Community ID required" });
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    const allowed = await client.query(`
      SELECT 1 FROM communities c WHERE c.id = $2 AND ${visibility}
    `, [req.user.id, communityId]);
    if (!allowed.rows.length) {
      await client.query("ROLLBACK");
      return res.status(403).json({ error: "Community access denied" });
    }
    const inserted = await client.query(
      "INSERT INTO community_members (user_id, community_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING user_id",
      [req.user.id, communityId]
    );
    if (inserted.rowCount) {
      await client.query("UPDATE communities SET member_count = member_count + 1 WHERE id = $1", [communityId]);
    }
    await client.query("COMMIT");
    res.json({ success: true, joined: true });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error(error);
    res.status(500).json({ error: "Unable to join community" });
  } finally {
    client.release();
  }
});

router.post("/leave", async (req, res) => {
  const { communityId } = req.body || {};
  if (typeof communityId !== "string") return res.status(400).json({ error: "Community ID required" });
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    const removed = await client.query(
      "DELETE FROM community_members WHERE user_id = $1 AND community_id = $2 RETURNING user_id",
      [req.user.id, communityId]
    );
    if (removed.rowCount) {
      await client.query("UPDATE communities SET member_count = GREATEST(member_count - 1, 0) WHERE id = $1", [communityId]);
    }
    await client.query("COMMIT");
    res.json({ success: true, joined: false });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error(error);
    res.status(500).json({ error: "Unable to leave community" });
  } finally {
    client.release();
  }
});

module.exports = router;
