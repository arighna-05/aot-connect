const { createHmac, randomInt } = require("node:crypto");
const db = require("./db");

const codeDigest = (email, code) => createHmac("sha256", process.env.JWT_SECRET)
  .update(`${email}:signup:${code}`).digest("hex");

function normalizeCampusEmail(value) {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@aot\.edu\.in$/.test(email) ? email : null;
}

async function sendVerification(req, res) {
  if (process.env.AOT_CAMPUS !== "1") return res.sendStatus(404);
  const email = normalizeCampusEmail(req.body.email);
  if (!email) return res.status(400).send("Enter a valid @aot.edu.in address.");

  const code = String(randomInt(100000, 1000000));
  const hash = codeDigest(email, code);
  try {
    const { rowCount } = await db.query(
      `INSERT INTO email_verification_codes (email, code_hash, expires_at, resend_after, attempts_remaining)
       VALUES ($1, $2, now() + interval '10 minutes', now() + interval '1 minute', 5)
       ON CONFLICT (email) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at,
       resend_after = excluded.resend_after, attempts_remaining = excluded.attempts_remaining
       WHERE email_verification_codes.resend_after <= now()`, [email, hash]
    );
    if (!rowCount) return res.status(429).send("Wait one minute before requesting another code.");

    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: process.env.CAMPUS_EMAIL_FROM,
        to: [email],
        subject: "Your AOT Connect sign-up code",
        text: `Your AOT Connect code is ${code}. It expires in 10 minutes. If you did not request it, ignore this message.`
      }),
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) return res.status(503).send("Email delivery is unavailable. Try again in a minute.");
    res.json({ sent: true });
  } catch {
    res.status(503).send("Email delivery is unavailable. Try again in a minute.");
  }
}

async function tryVerification(client, email, code) {
  const hash = codeDigest(email, typeof code === "string" ? code : "");
  const { rows: [attempt] } = await client.query(
    `UPDATE email_verification_codes SET attempts_remaining = attempts_remaining - 1
     WHERE email = $1 AND expires_at > now() AND attempts_remaining > 0
     RETURNING code_hash = $2 AS matched`, [email, hash]
  );
  if (!attempt?.matched) return false;
  await client.query("DELETE FROM email_verification_codes WHERE email = $1", [email]);
  return true;
}

module.exports = { normalizeCampusEmail, sendVerification, tryVerification };
