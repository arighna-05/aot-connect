const express = require("express");
const { randomUUID } = require("crypto");
const router = express.Router();
const db = require("../db");

// A restricted-year community is visible only to its matching department/year.
// Other communities are accessible to authenticated students.
const accessSql = `(
  (c.type <> 'RESTRICTED_YEAR' AND (c.is_private = FALSE OR EXISTS (SELECT 1 FROM community_members member WHERE member.community_id = c.id AND member.user_id = $1)))
  OR (c.type = 'RESTRICTED_YEAR' AND EXISTS (
    SELECT 1 FROM users viewer
    WHERE viewer.id = $1
      AND (viewer.role = 'ADMIN'
        OR c.id = 'c-restricted-' || viewer.department || '-' || REPLACE(viewer.year, ' ', ''))
  ))
)`;

async function canAccessCommunity(communityId, userId) {
  const result = await db.query(`
    SELECT 1 FROM communities c
    WHERE c.id = $2 AND ${accessSql}
  `, [userId, communityId]);
  return result.rows.length > 0;
}

async function canAccessPost(postId, userId) {
  const result = await db.query(`
    SELECT 1 FROM posts p JOIN communities c ON c.id = p.community_id
    WHERE p.id = $2 AND ${accessSql}
  `, [userId, postId]);
  return result.rows.length > 0;
}

// Feed is sourced from PostgreSQL, never from browser-local demo data.
router.get("/", async (req, res) => {
  const communityId = typeof req.query.communityId === "string" ? req.query.communityId : null;
  try {
    const result = await db.query(`
      SELECT p.id, p.community_id,
        CASE WHEN p.is_anonymous_post AND p.author_id <> $1 THEN NULL ELSE p.author_id END AS author_id,
        p.title, p.content, p.post_type, p.is_anonymous_post, p.is_public, p.tags,
        p.attachments, p.poll_data, p.views, p.created_at, p.updated_at,
        CASE WHEN p.is_anonymous_post THEN 'Anonymous Student' ELSE u.full_name END AS author_name,
        CASE WHEN p.is_anonymous_post THEN NULL ELSE u.avatar_url END AS author_avatar,
        c.name AS community_name,
        (SELECT COUNT(*)::int FROM post_interactions i WHERE i.post_id = p.id AND i.type = 'LIKE') AS likes,
        (SELECT COUNT(*)::int FROM post_interactions i WHERE i.post_id = p.id AND i.type = 'DISLIKE') AS dislikes,
        (SELECT COALESCE(json_agg(i.user_id), '[]'::json) FROM post_interactions i WHERE i.post_id = p.id AND i.type = 'LIKE') AS liked_by,
        (SELECT COALESCE(json_agg(i.user_id), '[]'::json) FROM post_interactions i WHERE i.post_id = p.id AND i.type = 'DISLIKE') AS disliked_by,
        (SELECT COALESCE(json_agg(i.user_id), '[]'::json) FROM post_interactions i WHERE i.post_id = p.id AND i.type = 'BOOKMARK') AS bookmarked_by
      FROM posts p
      JOIN users u ON p.author_id = u.id
      JOIN communities c ON p.community_id = c.id
      WHERE ${accessSql} AND ($2::text IS NULL OR p.community_id = $2)
      ORDER BY p.created_at DESC LIMIT 200
    `, [req.user.id, communityId]);
    res.json(result.rows);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Unable to load posts" });
  }
});

router.post("/", async (req, res) => {
  const { communityId, title, content, postType, isAnonymousPost, tags } = req.body || {};
  if (typeof communityId !== "string" || typeof content !== "string" || !content.trim() || content.length > 10000) {
    return res.status(400).json({ error: "Invalid post details" });
  }
  try {
    if (!await canAccessCommunity(communityId, req.user.id)) return res.status(403).json({ error: "Community access denied" });
    const result = await db.query(`
      INSERT INTO posts (id, community_id, author_id, title, content, post_type, is_anonymous_post, tags)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *
    `, ["p-" + randomUUID(), communityId, req.user.id,
      typeof title === "string" ? title.slice(0, 300) : "",
      content.trim(), typeof postType === "string" ? postType.slice(0, 50) : "DEFAULT",
      isAnonymousPost === true, Array.isArray(tags) ? tags.filter(t => typeof t === "string").slice(0, 10) : []]);
    res.status(201).json(result.rows[0]);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Unable to create post" });
  }
});

router.post("/:id/interact", async (req, res) => {
  const { type } = req.body || {};
  const actions = { LIKE: "LIKE", DISLIKE: "DISLIKE", BOOKMARK: "BOOKMARK",
    UNLIKE: "LIKE", UNDISLIKE: "DISLIKE", UNBOOKMARK: "BOOKMARK" };
  if (!Object.prototype.hasOwnProperty.call(actions, type)) return res.status(400).json({ error: "Invalid interaction" });
  try {
    if (!await canAccessPost(req.params.id, req.user.id)) return res.status(403).json({ error: "Post access denied" });
    if (type.startsWith("UN")) {
      await db.query("DELETE FROM post_interactions WHERE post_id = $1 AND user_id = $2 AND type = $3",
        [req.params.id, req.user.id, actions[type]]);
    } else {
      await db.query("INSERT INTO post_interactions (post_id,user_id,type) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
        [req.params.id, req.user.id, actions[type]]);
    }
    res.json({ success: true });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Unable to update interaction" });
  }
});

router.get("/:id/comments", async (req, res) => {
  try {
    if (!await canAccessPost(req.params.id, req.user.id)) return res.status(403).json({ error: "Post access denied" });
    const result = await db.query(`
      SELECT cm.*, u.full_name AS author_name, u.avatar_url AS author_avatar
      FROM comments cm LEFT JOIN users u ON cm.author_id = u.id
      WHERE cm.post_id = $1 ORDER BY cm.created_at ASC
    `, [req.params.id]);
    res.json(result.rows);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Unable to load comments" });
  }
});

router.delete("/:id", async (req, res) => {
  try {
    const result = await db.query(
      "DELETE FROM posts WHERE id = $1 AND author_id = $2 RETURNING id",
      [req.params.id, req.user.id]
    );
    if (!result.rows.length) return res.status(404).json({ error: "Post not found or not owned by you" });
    res.json({ success: true });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Unable to delete post" });
  }
});

router.patch("/:id/comments/:commentId", async (req, res) => {
  const { content } = req.body || {};
  if (typeof content !== "string" || !content.trim() || content.length > 5000)
    return res.status(400).json({ error: "Invalid comment" });
  try {
    if (!await canAccessPost(req.params.id, req.user.id))
      return res.status(403).json({ error: "Post access denied" });
    const result = await db.query(
      "UPDATE comments SET content = $1 WHERE id = $2 AND post_id = $3 AND author_id = $4 RETURNING id",
      [content.trim(), req.params.commentId, req.params.id, req.user.id]
    );
    if (!result.rows.length) return res.status(404).json({ error: "Comment not found or not owned by you" });
    res.json({ success: true });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Unable to update comment" });
  }
});

router.delete("/:id/comments/:commentId", async (req, res) => {
  try {
    if (!await canAccessPost(req.params.id, req.user.id))
      return res.status(403).json({ error: "Post access denied" });
    const result = await db.query(
      "DELETE FROM comments WHERE id = $1 AND post_id = $2 AND author_id = $3 RETURNING id",
      [req.params.commentId, req.params.id, req.user.id]
    );
    if (!result.rows.length) return res.status(404).json({ error: "Comment not found or not owned by you" });
    res.json({ success: true });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Unable to delete comment" });
  }
});

router.post("/:id/comments", async (req, res) => {
  const { content, parentCommentId } = req.body || {};
  if (typeof content !== "string" || !content.trim() || content.length > 5000) return res.status(400).json({ error: "Invalid comment" });
  try {
    if (!await canAccessPost(req.params.id, req.user.id)) return res.status(403).json({ error: "Post access denied" });
    if (parentCommentId) {
      const parent = await db.query("SELECT 1 FROM comments WHERE id = $1 AND post_id = $2", [parentCommentId, req.params.id]);
      if (!parent.rows.length) return res.status(400).json({ error: "Invalid parent comment" });
    }
    const result = await db.query(`
      INSERT INTO comments (id,post_id,author_id,content,parent_comment_id)
      VALUES ($1,$2,$3,$4,$5) RETURNING *
    `, ["cm-" + randomUUID(), req.params.id, req.user.id, content.trim(), parentCommentId || null]);
    res.status(201).json(result.rows[0]);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Unable to add comment" });
  }
});

module.exports = router;
