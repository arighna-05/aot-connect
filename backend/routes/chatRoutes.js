const express = require("express");
const { randomUUID } = require("crypto");
const router = express.Router();
const db = require("../db");

function serializeChat(row) {
  return {
    id: row.id,
    participantIds: row.participant_ids || [],
    initiatorId: row.initiator_id,
    status: row.status,
    updatedAt: new Date(row.updated_at).getTime(),
    lastMessage: row.last_message_time ? {
      content: row.last_message_content || "",
      timestamp: new Date(row.last_message_time).getTime()
    } : undefined,
    otherParticipantName: row.other_participant_name,
    otherParticipantAvatar: row.other_participant_avatar,
    otherParticipantUsername: row.other_participant_username
  };
}
function serializeMessage(row) {
  return {
    id: row.id,
    chatId: row.chat_id,
    senderId: row.sender_id,
    content: row.content,
    attachments: row.attachments || [],
    timestamp: new Date(row.created_at).getTime()
  };
}
async function isParticipant(chatId, userId) {
  const result = await db.query("SELECT 1 FROM chat_participants WHERE chat_id = $1 AND user_id = $2", [chatId, userId]);
  return result.rowCount > 0;
}
async function emitChatEvent(req, chatId, event, payload) {
  const result = await db.query("SELECT user_id FROM chat_participants WHERE chat_id = $1", [chatId]);
  const io = req.app.get("io");
  if (!io) return;
  for (const row of result.rows) io.to("user-" + row.user_id).emit(event, payload);
}

router.get("/user/:userId", async (req, res) => {
  if (req.params.userId !== req.user.id) return res.status(403).json({ error: "Forbidden" });
  try {
    const result = await db.query(`
      SELECT c.*, 
        (SELECT json_agg(cp2.user_id) FROM chat_participants cp2 WHERE cp2.chat_id = c.id) AS participant_ids,
        other.full_name AS other_participant_name, other.avatar_url AS other_participant_avatar,
        other.username AS other_participant_username
      FROM chats c
      JOIN chat_participants mine ON mine.chat_id = c.id AND mine.user_id = $1
      LEFT JOIN chat_participants theirs ON theirs.chat_id = c.id AND theirs.user_id <> $1
      LEFT JOIN users other ON other.id = theirs.user_id
      ORDER BY c.updated_at DESC
    `, [req.user.id]);
    res.json(result.rows.map(serializeChat));
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Unable to load chats" });
  }
});

router.get("/:chatId/messages", async (req, res) => {
  try {
    if (!await isParticipant(req.params.chatId, req.user.id)) return res.status(403).json({ error: "Forbidden" });
    const result = await db.query("SELECT * FROM messages WHERE chat_id = $1 ORDER BY created_at ASC LIMIT 500", [req.params.chatId]);
    res.json(result.rows.map(serializeMessage));
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Unable to load messages" });
  }
});

router.post("/", async (req, res) => {
  const { user2Id } = req.body || {};
  if (typeof user2Id !== "string" || !user2Id || user2Id === req.user.id)
    return res.status(400).json({ error: "Invalid recipient" });
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    const target = await client.query("SELECT 1 FROM users WHERE id = $1 AND is_verified = TRUE", [user2Id]);
    if (!target.rows.length) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Recipient not found" });
    }
    // Serialize creation for a given user pair to prevent duplicate conversations.
    const pair = [req.user.id, user2Id].sort();
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [pair.join(":")]);
    const existing = await client.query(`
      SELECT c.* FROM chats c
      JOIN chat_participants p1 ON p1.chat_id = c.id AND p1.user_id = $1
      JOIN chat_participants p2 ON p2.chat_id = c.id AND p2.user_id = $2
      WHERE (SELECT COUNT(*) FROM chat_participants cp WHERE cp.chat_id = c.id) = 2
      LIMIT 1
    `, [req.user.id, user2Id]);
    let chat;
    if (existing.rows.length) {
      chat = existing.rows[0];
    } else {
      const created = await client.query(
        "INSERT INTO chats (id, initiator_id, status) VALUES ($1, $2, 'PENDING') RETURNING *",
        ["chat-" + randomUUID(), req.user.id]
      );
      chat = created.rows[0];
      await client.query("INSERT INTO chat_participants (chat_id, user_id) VALUES ($1, $2), ($1, $3)",
        [chat.id, req.user.id, user2Id]);
    }
    await client.query("COMMIT");
    const details = await db.query(`
      SELECT c.*, ARRAY(SELECT user_id FROM chat_participants WHERE chat_id = c.id) AS participant_ids,
      u.full_name AS other_participant_name, u.avatar_url AS other_participant_avatar,
      u.username AS other_participant_username
      FROM chats c JOIN users u ON u.id = $2 WHERE c.id = $1
    `, [chat.id, user2Id]);
    const result = serializeChat(details.rows[0]);
    if (!existing.rows.length) await emitChatEvent(req, chat.id, "chat_updated", { chatId: chat.id });
    res.status(existing.rows.length ? 200 : 201).json(result);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error(error);
    res.status(500).json({ error: "Unable to start chat" });
  } finally {
    client.release();
  }
});

router.post("/messages", async (req, res) => {
  const { chatId, content, attachments } = req.body || {};
  if (typeof chatId !== "string" || typeof content !== "string" || content.length > 5000 ||
      (!content.trim() && (!Array.isArray(attachments) || !attachments.length)))
    return res.status(400).json({ error: "Invalid message" });
  // Attachments require a separate validated file-storage service; don't accept arbitrary base64.
  if (attachments && attachments.length) return res.status(400).json({ error: "Attachments are not available yet" });
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    const access = await client.query(`
      SELECT c.status, c.initiator_id FROM chats c
      JOIN chat_participants cp ON cp.chat_id = c.id
      WHERE c.id = $1 AND cp.user_id = $2 FOR UPDATE OF c
    `, [chatId, req.user.id]);
    if (!access.rows.length) {
      await client.query("ROLLBACK");
      return res.status(403).json({ error: "Forbidden" });
    }
    const chat = access.rows[0];
    if (chat.status === "REJECTED" || (chat.status === "PENDING" && chat.initiator_id !== req.user.id)) {
      await client.query("ROLLBACK");
      return res.status(403).json({ error: "Chat request must be accepted first" });
    }
    const result = await client.query(
      "INSERT INTO messages (id, chat_id, sender_id, content, attachments) VALUES ($1, $2, $3, $4, '[]'::jsonb) RETURNING *",
      ["msg-" + randomUUID(), chatId, req.user.id, content.trim()]
    );
    await client.query(
      "UPDATE chats SET last_message_content = $1, last_message_time = NOW(), updated_at = NOW() WHERE id = $2",
      [content.trim(), chatId]
    );
    await client.query("COMMIT");
    const message = serializeMessage(result.rows[0]);
    await emitChatEvent(req, chatId, "receive_message", message);
    res.status(201).json(message);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error(error);
    res.status(500).json({ error: "Unable to send message" });
  } finally {
    client.release();
  }
});

router.put("/:chatId/status", async (req, res) => {
  const { status } = req.body || {};
  if (!["ACCEPTED", "REJECTED"].includes(status)) return res.status(400).json({ error: "Invalid status" });
  try {
    const result = await db.query(`
      UPDATE chats c SET status = $1, updated_at = NOW()
      WHERE c.id = $2 AND c.status = 'PENDING' AND c.initiator_id <> $3
        AND EXISTS (SELECT 1 FROM chat_participants cp WHERE cp.chat_id = c.id AND cp.user_id = $3)
      RETURNING c.id, c.status
    `, [status, req.params.chatId, req.user.id]);
    if (!result.rows.length) return res.status(403).json({ error: "Only the recipient can respond to a pending request" });
    await emitChatEvent(req, req.params.chatId, "chat_updated", { chatId: req.params.chatId, status });
    res.json(result.rows[0]);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Unable to update chat" });
  }
});

module.exports = router;
