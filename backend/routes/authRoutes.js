const express = require("express");
const router = express.Router();
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const db = require("../db");
const { authenticate } = require("../middleware/auth");
const { randomUUID } = require("crypto");
const { normalizeEmail, validCollegeEmail, sendCode, matchesCode } = require("../services/verification");

// Verify the current session against the database instead of trusting cached browser data.
router.get("/me", authenticate, async (req, res) => {
  try {
    const result = await db.query(
      "SELECT id, email, username, full_name, role, department, year, bio, interests, avatar_url, banner_url, is_verified FROM users WHERE id = $1",
      [req.user.id]
    );
    if (!result.rows.length || !result.rows[0].is_verified) {
      return res.status(401).json({ error: "Session is no longer valid" });
    }
    const u = result.rows[0];
    const [membership, following, followers] = await Promise.all([
      db.query("SELECT community_id FROM community_members WHERE user_id = $1", [u.id]),
      db.query("SELECT following_id FROM follows WHERE follower_id = $1", [u.id]),
      db.query("SELECT follower_id FROM follows WHERE following_id = $1", [u.id])
    ]);
    res.json({
      id: u.id, email: u.email, username: u.username, fullName: u.full_name,
      role: u.role, department: u.department, year: u.year, bio: u.bio,
      interests: u.interests || [], avatarUrl: u.avatar_url, bannerUrl: u.banner_url,
      isVerified: u.is_verified, isAnonymous: false,
      joinedCommunityIds: membership.rows.map(x => x.community_id),
      following: following.rows.map(x => x.following_id),
      followers: followers.rows.map(x => x.follower_id)
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Unable to verify session" });
  }
});

// Send a one-time verification code to an approved college email address.
router.post("/request-verification", async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  if (!validCollegeEmail(email)) return res.status(400).json({ error: "Use your official college email address" });
  try {
    const exists = await db.query("SELECT 1 FROM users WHERE LOWER(email) = $1", [email]);
    if (exists.rows.length) return res.status(409).json({ error: "Email is already registered" });
    const result = await sendCode(email);
    if (result.throttled) return res.status(429).json({ error: "Wait 60 seconds before requesting another code" });
    res.json({ message: "Verification code sent. Check your college inbox." });
  } catch (error) {
    console.error("Verification delivery failed:", error.message);
    res.status(503).json({ error: "Verification email unavailable. Please try again later." });
  }
});

// Register
router.post("/register", async (req, res) => {
  const { username, fullName, password, department, year, verificationCode } = req.body;
  const email = normalizeEmail(req.body.email);

  if (!email || !password || !username || !fullName) {
    return res.status(400).send("Missing required fields");
  }

  // Validate email domain
  if (!validCollegeEmail(email)) {
    return res.status(400).send("Invalid email domain. Must be @aot.edu.in");
  }

  if (typeof password !== "string" || password.length < 8 || typeof username !== "string" || !/^[a-zA-Z0-9_]{3,30}$/.test(username) || typeof fullName !== "string" || !fullName.trim() || !/^\d{6}$/.test(verificationCode || "")) {
    return res.status(400).json({ error: "Invalid registration details or verification code" });
  }
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    const verification = await client.query("SELECT * FROM email_verification_codes WHERE email = $1 FOR UPDATE", [email]);
    const entry = verification.rows[0];
    if (!entry || entry.attempts >= 5 || new Date(entry.expires_at).getTime() <= Date.now()) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Verification code expired or too many attempts" });
    }
    if (!matchesCode(email, verificationCode, entry.code_hash)) {
      await client.query("UPDATE email_verification_codes SET attempts = attempts + 1 WHERE email = $1", [email]);
      await client.query("COMMIT");
      return res.status(400).json({ error: "Incorrect verification code" });
    }
    const userExists = await client.query("SELECT * FROM users WHERE email = $1 OR username = $2", [email, username]);
    if (userExists.rows.length > 0) {
      await client.query("ROLLBACK");
      return res.status(400).send("Email or username already exists");
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const userId = "u-" + randomUUID();

    const newUser = await client.query(
      `INSERT INTO users (id, email, username, full_name, password_hash, role, department, year) 
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [userId, email, username, fullName, hashedPassword, 'STUDENT', department, year]
    );

    await client.query("UPDATE users SET is_verified = TRUE WHERE id = $1", [userId]);
    await client.query("DELETE FROM email_verification_codes WHERE email = $1", [email]);
    await client.query("COMMIT");
    const user = newUser.rows[0];
    user.is_verified = true;
    const formattedUser = {
      id: user.id,
      email: user.email,
      username: user.username,
      fullName: user.full_name,
      role: user.role,
      department: user.department,
      year: user.year,
      joinedCommunityIds: [],
      following: [],
      followers: [],
      interests: [],
      isVerified: true,
      isAnonymous: false
    };

    const token = jwt.sign(
      { id: user.id, role: user.role },
      process.env.JWT_SECRET,
      { expiresIn: '24h' }
    );

    res.json({
      user: formattedUser,
      token
    });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error(err);
    res.status(500).send("Server error during registration");
  } finally {
    client.release();
  }
});

// Login
router.post("/login", async (req, res) => {
  const { loginId, password, role } = req.body || {};
  if (typeof loginId !== "string" || typeof password !== "string" || !["STUDENT", "ADMIN"].includes(role)) return res.status(400).json({ error: "Invalid login request" });

  try {
    const userResult = await db.query(
      "SELECT * FROM users WHERE (email = $1 OR username = $1) AND role = $2",
      [loginId, role]
    );
    if (userResult.rows.length === 0) {
      return res.status(401).send("Invalid credentials");
    }
    const user = userResult.rows[0];
    if (!user.is_verified || !user.password_hash || !await bcrypt.compare(password, user.password_hash)) {
      return res.status(401).send("Invalid credentials");
    }

    // Fetch user's additional network data if it's a real user (not demo)
    let joinedCommunityIds = [];
    let following = [];
    let followers = [];

    {
      try {
        const commResult = await db.query("SELECT community_id FROM community_members WHERE user_id = $1", [user.id]);
        joinedCommunityIds = commResult.rows.map(r => r.community_id);
        
        const followResult = await db.query("SELECT following_id FROM follows WHERE follower_id = $1", [user.id]);
        following = followResult.rows.map(r => r.following_id);
        
        const followerResult = await db.query("SELECT follower_id FROM follows WHERE following_id = $1", [user.id]);
        followers = followerResult.rows.map(r => r.follower_id);
      } catch (err) {
        console.error("Error fetching user network data:", err);
      }
    }

    const formattedUser = {
      id: user.id,
      email: user.email,
      username: user.username,
      fullName: user.full_name || user.fullName,
      role: user.role,
      department: user.department,
      year: user.year,
      bio: user.bio,
      interests: user.interests || [],
      avatarUrl: user.avatar_url || user.avatarUrl,
      bannerUrl: user.banner_url || user.bannerUrl,
      isVerified: user.is_verified || user.isVerified || false,
      isAnonymous: user.is_anonymous || user.isAnonymous || false,
      joinedCommunityIds,
      following,
      followers
    };

    const token = jwt.sign(
      { id: user.id, role: user.role },
      process.env.JWT_SECRET,
      { expiresIn: '24h' }
    );

    res.json({
      user: formattedUser,
      token
    });
  } catch (err) {
    console.error(err);
    res.status(500).send("Server error during login");
  }
});

module.exports = router;