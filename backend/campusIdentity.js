const { randomUUID } = require("node:crypto");
const jwt = require("jsonwebtoken");
const db = require("./db");

function normalizeCampusEmail(value) {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@aot\.edu\.in$/.test(email) ? email : null;
}

class FirebaseError extends Error {
  constructor(status, code) {
    super("Firebase Authentication request failed");
    this.status = status;
    this.code = code;
  }
}

async function accounts(action, body) {
  const url = new URL(`https://identitytoolkit.googleapis.com/v1/accounts:${action}`);
  url.searchParams.set("key", process.env.CAMPUS_FIREBASE_API_KEY);
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000)
  });
  const data = await response.json();
  if (!response.ok) throw new FirebaseError(response.status, data.error?.message);
  return data;
}

async function verifiedAccount(email, idToken) {
  const { users: [account] = [] } = await accounts("lookup", { idToken });
  if (!account || normalizeCampusEmail(account.email) !== email || !account.localId || account.disabled) return null;
  return account;
}

const signIn = (email, password) => accounts("signInWithPassword", { email, password, returnSecureToken: true });

const credentials = (req, res) => {
  const email = normalizeCampusEmail(req.body?.email);
  const password = req.body?.password;
  if (!email || typeof password !== "string" || password.length < 8 || Buffer.byteLength(password) > 72) {
    res.status(400).send("Enter your @aot.edu.in email and a password of at least 8 characters.");
    return null;
  }
  return { email, password };
};

function identityError(res, error) {
  if (error instanceof FirebaseError && (error.status === 429 || error.code?.startsWith("TOO_MANY_ATTEMPTS"))) {
    return res.status(429).send("Too many attempts. Try again later.");
  }
  if (error instanceof FirebaseError && ["INVALID_LOGIN_CREDENTIALS", "INVALID_PASSWORD", "EMAIL_NOT_FOUND", "USER_DISABLED"].includes(error.code)) {
    return res.status(401).send("The email or password could not be verified.");
  }
  if (error.code === "23505") return res.status(409).send("This email or username already has an AOT Connect profile.");
  res.status(503).send("Campus sign-in is temporarily unavailable.");
}

async function startSignup(req, res) {
  const input = credentials(req, res);
  if (!input) return;
  const { email, password } = input;
  try {
    let identity;
    try {
      identity = await accounts("signUp", { email, password, returnSecureToken: true });
    } catch (error) {
      if (error.code !== "EMAIL_EXISTS") throw error;
      identity = await signIn(email, password);
    }
    const account = await verifiedAccount(email, identity.idToken);
    if (!account) return res.sendStatus(401);
    if (!account.emailVerified) {
      await accounts("sendOobCode", { requestType: "VERIFY_EMAIL", idToken: identity.idToken });
    }
    res.json({ verificationRequired: !account.emailVerified });
  } catch (error) {
    identityError(res, error);
  }
}

async function studentSession(req, res, createProfile) {
  const input = credentials(req, res);
  if (!input) return;
  const { email, password } = input;
  try {
    const identity = await signIn(email, password);
    const account = await verifiedAccount(email, identity.idToken);
    if (!account?.emailVerified) return res.status(403).send("Open the verification link in your campus inbox first.");
    let { rows: [user] } = await db.query(
      "SELECT * FROM users WHERE firebase_uid = $1 AND email = $2 AND role = 'STUDENT'",
      [account.localId, email]
    );
    if (!user && createProfile) {
      const { username, fullName, department, year } = req.body;
      if (![username, fullName, department, year].every(value => typeof value === "string" && value.trim() && value.length <= 50)) {
        return res.status(400).send("Complete all fields in the student profile.");
      }
      ({ rows: [user] } = await db.query(
        `INSERT INTO users (id, firebase_uid, email, username, full_name, role, department, year, is_verified)
         VALUES ($1, $2, $3, $4, $5, 'STUDENT', $6, $7, true)
         ON CONFLICT (firebase_uid) DO NOTHING RETURNING *`,
        [randomUUID(), account.localId, email, username.trim(), fullName.trim(), department, year]
      ));
      if (!user) {
        ({ rows: [user] } = await db.query(
          "SELECT * FROM users WHERE firebase_uid = $1 AND email = $2 AND role = 'STUDENT'",
          [account.localId, email]
        ));
      }
    }
    if (!user) return res.status(409).send("Finish creating your AOT Connect profile using Sign Up.");
    const { rows: memberships } = await db.query("SELECT community_id FROM community_members WHERE user_id = $1", [user.id]);
    const token = jwt.sign({ id: user.id, role: "STUDENT" }, process.env.JWT_SECRET, { expiresIn: "1h" });
    res.json({
      user: {
        id: user.id, email: user.email, username: user.username, fullName: user.full_name,
        role: user.role, department: user.department, year: user.year, bio: user.bio,
        avatarUrl: user.avatar_url, bannerUrl: user.banner_url, isVerified: true,
        isAnonymous: user.is_anonymous ?? false, interests: user.interests ?? [],
        following: [], followers: [], joinedCommunityIds: memberships.map(row => row.community_id)
      },
      token
    });
  } catch (error) {
    identityError(res, error);
  }
}

module.exports = { normalizeCampusEmail, startSignup, studentSession };
