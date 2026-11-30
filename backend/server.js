const express = require("express");
const cors = require("cors");
const http = require("http");
require("dotenv").config();

const authRoutes = require("./routes/authRoutes");
const userRoutes = require("./routes/userRoutes");
const postRoutes = require("./routes/postRoutes");
const communityRoutes = require("./routes/communityRoutes");
const chatRoutes = require("./routes/chatRoutes");
const { authenticate } = require("./middleware/auth");

const app = express();
const server = http.createServer(app);
const jwt = require("jsonwebtoken");
const db = require("./db");

const allowedOrigins = (process.env.FRONTEND_ORIGIN || "http://localhost:3000")
  .split(",").map(origin => origin.trim()).filter(Boolean);
const corsOptions = { origin: allowedOrigins, methods: ["GET", "POST", "PUT", "DELETE"] };
const io = require("socket.io")(server, { cors: corsOptions });
app.set("io", io);

app.use(cors(corsOptions));
app.use(express.json({ limit: "1mb" }));

// Socket connections and room membership are authenticated server-side.
io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  if (!token) return next(new Error("Authentication required"));
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"] });
    if (!payload.id) throw new Error("Invalid identity");
    socket.data.userId = payload.id;
    next();
  } catch (_) {
    next(new Error("Invalid or expired authentication token"));
  }
});

io.on("connection", (socket) => {
  socket.join(`user-${socket.data.userId}`);

  socket.on("join_room", async (chatId) => {
    if (typeof chatId !== "string") return;
    // User notification rooms cannot be joined on behalf of another user.
    if (chatId.startsWith("user-")) return;
    try {
      const access = await db.query(
        "SELECT 1 FROM chat_participants WHERE chat_id = $1 AND user_id = $2",
        [chatId, socket.data.userId]
      );
      if (access.rows.length) socket.join(chatId);
    } catch (error) {
      console.error("Room authorization failed:", error);
    }
  });

  // The REST endpoint is responsible for saving messages.
  // Clients cannot broadcast arbitrary message payloads or impersonate senders.
  socket.on("send_message", () => {
    socket.emit("socket_error", "Send messages through the authenticated REST API");
  });
});

// Health Check
app.get("/", (req, res) => {
  res.send("AOT Connect Backend is running!");
});

// Routes
app.use("/auth", authRoutes);
app.use("/users", authenticate, userRoutes);
app.use("/posts", authenticate, postRoutes);
app.use("/communities", authenticate, communityRoutes);
app.use("/chats", authenticate, chatRoutes);


const PORT = process.env.PORT || 5001;
server.listen(PORT, () => console.log("Server running on port", PORT));