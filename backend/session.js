const jwt = require("jsonwebtoken");

function verifySession(token) {
  if (typeof token !== "string" || !process.env.JWT_SECRET) return null;
  try {
    const session = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"] });
    return typeof session.id === "string" && Number.isFinite(session.exp) ? session : null;
  } catch {
    return null;
  }
}

function requireSession(req, res, next) {
  const header = req.get("authorization") || "";
  req.session = verifySession(header.match(/^Bearer (\S+)$/i)?.[1]);
  if (!req.session) return res.sendStatus(401);
  next();
}

module.exports = { requireSession, verifySession };
