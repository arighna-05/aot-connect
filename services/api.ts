import { 
  createUserWithEmailAndPassword, 
  signInWithEmailAndPassword,
  updateProfile
} from "firebase/auth";
import { doc, setDoc, getDoc } from "firebase/firestore";
import { auth, db } from "./firebase";
import { disconnectSocket } from "./socket";
import { Chat, ChatMessage, User, UserRole, Department, Year } from "../types";

const hosted = import.meta.env.VITE_AOT_PRIVATE_PREVIEW === "1" || import.meta.env.VITE_AOT_CAMPUS === "1";
const API_URL = import.meta.env.VITE_API_URL || (hosted ? "" : "http://localhost:5001");

async function apiRequest(path: string, method = "GET", body?: any, responseType: "json" | "text" = "json") {
  const token = localStorage.getItem("aot_token");
  const response = await fetch(`${API_URL}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      "Authorization": token ? `Bearer ${token}` : "",
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(errorText || "API request failed");
  }

  return responseType === "text" ? response.text() : response.json();
}

// Helper to check domain
const checkDomain = (email: string) => {
  return email.endsWith('@aot.edu.in') || email === 'admin@aot.edu.in';
};

// AUTH
export const startCampusSignup = (email: string, password: string) => apiRequest("/auth/verification", "POST", { email, password });
export const register = async (data: any) => {
  return apiRequest("/auth/register", "POST", data);
};

export const login = async (data: any) => {
  return apiRequest("/auth/login", "POST", data);
};

export const logout = async () => {
  disconnectSocket();
  try {
    if (auth) await auth.signOut();
    localStorage.removeItem("aot_token");
    localStorage.removeItem("aot_current_user");
  } catch (error: any) {
    console.error("Logout failed", error);
  }
};

// USERS
export const getUserProfile = (id: string) => apiRequest(`/users/${id}`);
export const updateUserProfile = async (id: string, data: Partial<User>) => {
  if (!db) return apiRequest(`/users/${id}`, "PUT", data);
  try {
    const userRef = doc(db, "users", id);
    await setDoc(userRef, data, { merge: true });
    
    // Optionally also call backend if it exists
    try {
      await apiRequest(`/users/${id}`, "PUT", data);
    } catch (e) {
      console.warn("Backend profile update failed, but Firestore succeeded", e);
    }

    return { success: true };
  } catch (error: any) {
    throw new Error(error.message || "Failed to update profile");
  }
};

export const getAllUsers = async () => {
  if (!db) return apiRequest("/users");
  try {
    const { collection, getDocs } = await import("firebase/firestore");
    const querySnapshot = await getDocs(collection(db, "users"));
    return querySnapshot.docs.map(doc => doc.data() as User);
  } catch (error: any) {
    throw new Error(error.message || "Failed to fetch users");
  }
};

// POSTS
export const getPosts = (communityId?: string) => apiRequest(`/posts${communityId ? `?communityId=${communityId}` : ""}`);
export const createPost = (data: any) => apiRequest("/posts", "POST", data);
export const interactWithPost = (postId: string, userId: string, type: string) => apiRequest(`/posts/${postId}/interact`, "POST", { userId, type });
export const getComments = (postId: string) => apiRequest(`/posts/${postId}/comments`);
export const addComment = (postId: string, data: any) => apiRequest(`/posts/${postId}/comments`, "POST", data);

// COMMUNITIES
export const getCommunities = () => apiRequest("/communities");
export const joinCommunity = (userId: string, communityId: string) => apiRequest("/communities/join", "POST", { userId, communityId });
export const leaveCommunity = (userId: string, communityId: string) => apiRequest("/communities/leave", "POST", { userId, communityId });

// USERS & NETWORK
export const getNetwork = (id: string) => apiRequest(`/users/${id}/network`);
export const toggleFollow = async (targetId: string, userId: string) => {
  const result = await apiRequest(`/users/${targetId}/follow`, "POST", { userId }, "text");
  window.dispatchEvent(new Event("aot-network-updated"));
  return result;
};

// CHATS
export const getUserChats = async (userId: string): Promise<Chat[]> => {
  const chats = await apiRequest(`/chats/user/${userId}`);
  return chats.map((chat: Chat & {
    participant_ids?: string[];
    initiator_id?: string;
    updated_at?: string;
    last_message_content?: string;
    last_message_time?: string;
  }) => ({
    ...chat,
    participantIds: chat.participantIds ?? chat.participant_ids ?? [],
    initiatorId: chat.initiatorId ?? chat.initiator_id ?? "",
    updatedAt: chat.updatedAt ?? Date.parse(chat.updated_at ?? ""),
    lastMessage: chat.lastMessage ?? (chat.last_message_content != null ? {
      content: chat.last_message_content,
      timestamp: Date.parse(chat.last_message_time ?? chat.updated_at ?? ""),
    } : undefined),
  }));
};
export function normalizeChatMessage(message: Partial<ChatMessage> & {
  chat_id?: string;
  sender_id?: string;
  created_at?: string;
}): ChatMessage {
  return {
    id: message.id ?? "",
    chatId: message.chatId ?? message.chat_id ?? "",
    senderId: message.senderId ?? message.sender_id ?? "",
    content: message.content ?? "",
    timestamp: message.timestamp ?? Date.parse(message.created_at ?? ""),
    attachments: Array.isArray(message.attachments) ? message.attachments : undefined,
  };
}

export const getChatMessages = async (chatId: string): Promise<ChatMessage[]> => {
  const messages = await apiRequest(`/chats/${chatId}/messages`);
  return messages.map(normalizeChatMessage);
};
export const startChat = (user1Id: string, user2Id: string) => apiRequest("/chats", "POST", { user1Id, user2Id });
export const sendChatMessage = async (data: Pick<ChatMessage, "chatId" | "senderId" | "content" | "attachments">) =>
  normalizeChatMessage(await apiRequest("/chats/messages", "POST", data));
export const updateChatStatus = (chatId: string, status: string) => 
  apiRequest(`/chats/${chatId}/status`, "PUT", { status });