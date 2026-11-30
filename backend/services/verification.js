const { randomInt, randomBytes, createHmac, timingSafeEqual } = require("crypto");
const db = require("../db");

function normalizeEmail(email) {
  return typeof email === "string" ? email.trim().toLowerCase() : "";
}

function validCollegeEmail(email) {
  const domain = (process.env.COLLEGE_EMAIL_DOMAIN || "aot.edu.in").toLowerCase();
  return email.endsWith("@" + domain) && email.length > domain.length + 1 && email.length <= 254;
}

function codeHash(email, code) {
  return createHmac("sha256", process.env.EMAIL_CODE_SECRET).update(email + ":" + code).digest("hex");
}

async function sendCode(email) {
  if (!process.env.RESEND_API_KEY || !process.env.EMAIL_FROM || !process.env.EMAIL_CODE_SECRET) {
    throw new Error("Email provider is not configured");
  }
  const code = String(randomInt(0, 1000000)).padStart(6, "0");
  const existing = await db.query("SELECT last_sent_at FROM email_verification_codes WHERE email = $1", [email]);
  if (existing.rows.length && Date.now() - new Date(existing.rows[0].last_sent_at).getTime() < 60000) {
    return { throttled: true };
  }
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: "Bearer " + process.env.RESEND_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: process.env.EMAIL_FROM,
      to: [email],
      subject: "Your AOT Connect verification code",
      text: "Your AOT Connect verification code is " + code + ". It expires in 10 minutes. If you did not request this, ignore this email."
    })
  });
  if (!response.ok) throw new Error("Email provider rejected verification email");
  await db.query(`INSERT INTO email_verification_codes (email, code_hash, expires_at, attempts, last_sent_at)
    VALUES ($1, $2, NOW() + INTERVAL '10 minutes', 0, NOW())
    ON CONFLICT (email) DO UPDATE SET code_hash = EXCLUDED.code_hash,
    expires_at = EXCLUDED.expires_at, attempts = 0, last_sent_at = NOW()`,
    [email, codeHash(email, code)]);
  return { throttled: false };
}

function matchesCode(email, input, storedHash) {
  if (typeof input !== "string" || !/^\\d{6}$/.test(input)) return false;
  const expected = Buffer.from(storedHash, "hex");
  const actual = Buffer.from(codeHash(email, input), "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

module.exports = { normalizeEmail, validCollegeEmail, sendCode, matchesCode };
