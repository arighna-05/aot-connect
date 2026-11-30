const express = require("express");
const { randomUUID } = require("node:crypto");
const db = require("../db");
const { requireSession } = require("../session");

const router = express.Router();
router.use(requireSession);

async function transaction(operation) {
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

const route = handler => async (req, res) => {
  try {
    await handler(req, res);
  } catch {
    res.status(500).send("Could not complete the chat request");
  }
};

router.get("/user/:userId", route(async (req, res) => {
  if (req.params.userId !== req.session.id) return res.sendStatus(403);
  const { rows } = await db.query(
    `SELECT c.*, (SELECT json_agg(user_id) FROM chat_participants WHERE chat_id = c.id) AS participant_ids
     FROM chats c JOIN chat_participants p ON p.chat_id = c.id
     WHERE p.user_id = $1 ORDER BY c.updated_at DESC`,
    [req.session.id]
  );
  res.json(rows);
}));

router.get("/:chatId/messages", route(async (req, res) => {
  const { rows } = await db.query(
    `SELECT COALESCE((SELECT json_agg(m ORDER BY m.created_at, m.id) FROM messages m
      WHERE m.chat_id = p.chat_id), '[]'::json) AS messages
     FROM chat_participants p WHERE p.chat_id = $1 AND p.user_id = $2`,
    [req.params.chatId, req.session.id]
  );
  if (!rows.length) return res.sendStatus(404);
  res.json(rows[0].messages);
}));

router.post("/", route(async (req, res) => {
  const first = req.session.id;
  const second = req.body.user2Id;
  if (typeof second !== "string" || !second || second === first) return res.sendStatus(400);
  if (req.body.user1Id !== undefined && req.body.user1Id !== first) return res.sendStatus(403);

  const chatId = await transaction(async client => {
    const pair = [first, second].sort();
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [JSON.stringify(pair)]);
    const { rows: [existing] } = await client.query(
      `SELECT chat_id FROM chat_participants GROUP BY chat_id
       HAVING count(*) = 2 AND count(*) FILTER (WHERE user_id IN ($1, $2)) = 2 LIMIT 1`, pair
    );
    if (existing) return existing.chat_id;
    const { rowCount } = await client.query("SELECT id FROM users WHERE id = $1", [second]);
    if (!rowCount) return null;
    const id = randomUUID();
    await client.query("INSERT INTO chats (id, initiator_id, status) VALUES ($1, $2, 'ACCEPTED')", [id, first]);
    await client.query("INSERT INTO chat_participants (chat_id, user_id) VALUES ($1, $2), ($1, $3)", [id, first, second]);
    return id;
  });

  if (!chatId) return res.sendStatus(404);
  res.json({ chatId });
}));

router.post("/messages", route(async (req, res) => {
  const { chatId, senderId, content, attachments = [] } = req.body;
  if (senderId !== undefined && senderId !== req.session.id) return res.sendStatus(403);
  if (typeof chatId !== "string" || typeof content !== "string" || !Array.isArray(attachments) ||
      (!content.trim() && !attachments.length)) return res.sendStatus(400);

  const result = await transaction(async client => {
    const { rows: [chat] } = await client.query(
      `SELECT c.status FROM chats c JOIN chat_participants p ON p.chat_id = c.id
       WHERE c.id = $1 AND p.user_id = $2 FOR UPDATE OF c`, [chatId, req.session.id]
    );
    if (!chat) return { status: 404 };
    if (chat.status !== "ACCEPTED") return { status: 403 };

    const { rows: [message] } = await client.query(
      "INSERT INTO messages (id, chat_id, sender_id, content, attachments) VALUES ($1, $2, $3, $4, $5) RETURNING *",
      [randomUUID(), chatId, req.session.id, content, JSON.stringify(attachments)]
    );
    await client.query(
      "UPDATE chats SET last_message_content = $1, last_message_time = $2, updated_at = $2 WHERE id = $3",
      [content, message.created_at, chatId]
    );
    const { rows: participants } = await client.query("SELECT user_id FROM chat_participants WHERE chat_id = $1", [chatId]);
    return { message, participants };
  });
  if (result.status) return res.sendStatus(result.status);
  const rooms = result.participants.map(({ user_id }) => `user:${user_id}`);
  req.app.get("chatSocket").to(rooms).emit("receive_message", { chatId, message: result.message });
  res.json(result.message);
}));

router.put("/:chatId/status", route(async (req, res) => {
  const { status } = req.body;
  if (!["ACCEPTED", "REJECTED"].includes(status)) return res.sendStatus(400);
  const { rows: [chat] } = await db.query(
    `UPDATE chats c SET status = $1, updated_at = CURRENT_TIMESTAMP
     WHERE c.id = $2 AND c.status = 'PENDING' AND c.initiator_id <> $3
       AND EXISTS (SELECT 1 FROM chat_participants p WHERE p.chat_id = c.id AND p.user_id = $3)
     RETURNING c.*`,
    [status, req.params.chatId, req.session.id]
  );
  if (!chat) return res.sendStatus(404);
  res.json(chat);
}));

module.exports = router;
