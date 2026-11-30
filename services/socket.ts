import { io } from "socket.io-client";

const SOCKET_URL = import.meta.env.VITE_API_URL || ((import.meta.env.VITE_AOT_PRIVATE_PREVIEW === "1" || import.meta.env.VITE_AOT_CAMPUS === "1") ? window.location.origin : "http://localhost:5001");

export const socket = io(SOCKET_URL, {
  autoConnect: false,
  auth: {},
});

let connectedToken: string | null = null;

export const connectSocket = () => {
  const token = localStorage.getItem("aot_token");
  if (!token) return;
  if (connectedToken !== token) {
    socket.disconnect();
    socket.auth = { token };
    connectedToken = token;
  }
  socket.connect();
};

export const disconnectSocket = () => {
  socket.disconnect();
  socket.auth = {};
  connectedToken = null;
};
