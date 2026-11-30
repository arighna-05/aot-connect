const express = require("express");
const cors = require("cors");
const http = require("http");
const path = require("node:path");
const { createPreviewAccess } = require("./previewAccess");
require("dotenv").config();

const authRoutes = require("./routes/authRoutes");
const userRoutes = require("./routes/userRoutes");
const postRoutes = require("./routes/postRoutes");
const communityRoutes = require("./routes/communityRoutes");
const chatRoutes = require("./routes/chatRoutes");

const preview = process.env.AOT_PRIVATE_PREVIEW === "1"
  ? createPreviewAccess(process.env.PREVIEW_PASSWORD)
  : null;
const app = express();
if (preview) preview.install(app);
const server = http.createServer(app);
const io = require("socket.io")(server, {
  ...(preview
    ? { allowRequest: (req, callback) => callback(null, preview.isSignedIn(req)) }
    : { cors: { origin: "*", methods: ["GET", "POST"] } })
});

if (!preview) app.use(cors());
app.use(express.json());

// Socket.io Logic
io.on("connection", (socket) => {
  console.log("A user connected:", socket.id);

  socket.on("join_room", (chatId) => {
    socket.join(chatId);
    console.log(`User joined room: ${chatId}`);
  });

  socket.on("send_message", (data) => {
    // Data should include chatId, senderId, content, etc.
    io.to(data.chatId).emit("receive_message", data);
  });

  socket.on("disconnect", () => {
    console.log("User disconnected:", socket.id);
  });
});

// Health Check
if (!preview) app.get("/", (req, res) => {
  res.send("AOT Connect Backend is running!");
});

// Routes
app.use("/auth", authRoutes);
app.use("/users", userRoutes);
app.use("/posts", postRoutes);
app.use("/communities", communityRoutes);
app.use("/chats", chatRoutes);


if (preview) app.use(express.static(path.join(__dirname, "..", "dist")));

async function start() {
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
  console.error("Startup failed. Check the preview secrets and the dedicated preview database.");
  process.exit(1);
});
