const express = require("express");
const cors = require("cors");
const http = require("http");
const path = require("node:path");
const { requireSession, verifySession } = require("./session");
const { createPreviewAccess } = require("./previewAccess");
require("dotenv").config();

const authRoutes = require("./routes/authRoutes");
const userRoutes = require("./routes/userRoutes");
const postRoutes = require("./routes/postRoutes");
const communityRoutes = require("./routes/communityRoutes");
const chatRoutes = require("./routes/chatRoutes");

const campus = process.env.AOT_CAMPUS === "1";
if (campus && process.env.AOT_PRIVATE_PREVIEW === "1") throw new Error("Choose one deployment mode");
const preview = process.env.AOT_PRIVATE_PREVIEW === "1"
  ? createPreviewAccess(process.env.PREVIEW_PASSWORD)
  : null;
const app = express();
if (preview) preview.install(app);
const server = http.createServer(app);
const io = require("socket.io")(server, {
  ...(preview
    ? { allowRequest: (req, callback) => callback(null, preview.isSignedIn(req)) }
    : campus ? {} : { cors: { origin: "*", methods: ["GET", "POST"] } })
});

if (!preview && !campus) app.use(cors());
app.use(express.json());

app.set("chatSocket", io);
io.use((socket, next) => {
  const session = verifySession(socket.handshake.auth.token);
  if (!session) return next(new Error("Sign in to use live messaging"));
  socket.data.session = session;
  next();
});
io.on("connection", socket => {
  const { id, exp } = socket.data.session;
  socket.join(`user:${id}`);
  const expiry = setTimeout(() => socket.disconnect(true), Math.max(0, exp * 1000 - Date.now()));
  socket.once("disconnect", () => clearTimeout(expiry));
});

// Health Check
if (!preview && !campus) app.get("/", (req, res) => {
  res.send("AOT Connect Backend is running!");
});

// Routes
app.use("/auth", authRoutes);
for (const [path, router] of [["/users", userRoutes], ["/posts", postRoutes], ["/communities", communityRoutes]]) {
  if (campus) app.use(path, requireSession);
  app.use(path, router);
}
app.use("/chats", chatRoutes);


if (preview || campus) app.use(express.static(path.join(__dirname, "..", "dist")));

async function start() {
  if (campus) {
    if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32 || !process.env.RESEND_API_KEY || !process.env.CAMPUS_EMAIL_FROM) {
      throw new Error("Set the campus signing secret and verification email configuration");
    }
    const { rows: [schema] } = await require("./db").query("SELECT to_regclass('public.email_verification_codes') AS verification");
    if (!schema.verification) throw new Error("Apply the campus email verification migration first");
  }
  if (preview) {
    if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
      throw new Error("Set a fresh JWT_SECRET for the preview");
    }
    await require("./previewDatabase").initializePreviewDatabase();
  }
  const port = process.env.PORT || 5001;
  server.listen(port, () => console.log("Server running on port", port));
}

start().catch(() => {
  console.error("Startup failed. Check the deployment configuration and database schema.");
  process.exit(1);
});
