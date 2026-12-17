import path from "node:path";
import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { GoogleGenAI } from "@google/genai";
import { openDatabase } from "./db.js";

// ========================================
// CONFIGURATION
// ========================================

// Load .env from the project root, whichever folder the server is started from.
dotenv.config({ path: path.join(import.meta.dirname, "..", ".env"), quiet: true });

const app = express();

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.GEMINI_API_KEY;
const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const ROOT_DIR = path.join(import.meta.dirname, "..");
const FRONTEND_DIR = path.join(ROOT_DIR, "frontend");
const DB_PATH = path.resolve(ROOT_DIR, process.env.DB_PATH || "data/chatbot.db");

// Comma-separated list of extra origins allowed to call the API (empty = same origin only).
const CORS_ORIGINS = (process.env.CORS_ORIGIN || "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

const MAX_MESSAGE_LENGTH = 4000;           // what the user may type
const MAX_HISTORY = 20;                    // messages of context sent back to Gemini
const MAX_HISTORY_ITEM_LENGTH = 40_000;    // past replies can be much longer than user messages
const GEMINI_TIMEOUT_MS = 55_000;          // /api/chat: just under the frontend's 60s timeout
const STREAM_IDLE_TIMEOUT_MS = 30_000;     // /api/chat/stream: give up after 30s with no new text

const MAX_CHATS_PER_USER = 200;
const MAX_TITLE_LENGTH = 100;
const MAX_IMPORT_MESSAGES = 500;           // old browser chats moved into the database once

const USER_COOKIE = "chatbot_user";        // identifies an anonymous user
const USER_COOKIE_MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000;

const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX) || 20; // requests per window per IP

// ========================================
// GEMINI INITIALIZATION
// ========================================

if (!API_KEY) {
  console.error("ERROR: GEMINI_API_KEY is missing in .env");
  process.exit(1);
}

const ai = new GoogleGenAI({
  apiKey: API_KEY
});

// ========================================
// DATABASE
// ========================================

const db = openDatabase(DB_PATH);

// Close the database cleanly on Ctrl+C (and on restarts by `npm run dev`).
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    db.close();
    process.exit(0);
  });
}

// ========================================
// MIDDLEWARE
// ========================================

app.disable("x-powered-by");

// Same-origin requests need no CORS. Only origins listed in CORS_ORIGIN may call from elsewhere.
app.use("/api", cors({
  origin: (origin, callback) => {
    callback(null, !origin || CORS_ORIGINS.includes(origin));
  },
  credentials: true // let those origins send the anonymous-user cookie
}));

app.use(express.json({
  limit: "1mb" // 20 history items can be long replies
}));

// Serve the frontend (index.html, style.css, script.js) from the same server.
app.use(express.static(FRONTEND_DIR));

// Browser libraries, served from node_modules so npm manages their versions.
const NODE_MODULES = path.join(import.meta.dirname, "..", "node_modules");
const vendor = (dir) => express.static(path.join(NODE_MODULES, dir), { maxAge: "1d" });
app.use("/vendor/marked", vendor("marked/lib"));
app.use("/vendor/dompurify", vendor("dompurify/dist"));
app.use("/vendor/highlight", vendor("@highlightjs/cdn-assets"));

// Simple in-memory rate limiter: protects the Gemini quota from abuse.
// For multiple server instances, replace with a shared store (e.g. Redis).
const rateLimitHits = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of rateLimitHits) {
    if (now - entry.start > RATE_LIMIT_WINDOW_MS) rateLimitHits.delete(ip);
  }
}, RATE_LIMIT_WINDOW_MS).unref();

function rateLimit(req, res, next) {
  const now = Date.now();
  const entry = rateLimitHits.get(req.ip);

  if (!entry || now - entry.start > RATE_LIMIT_WINDOW_MS) {
    rateLimitHits.set(req.ip, { start: now, count: 1 });
    return next();
  }

  entry.count += 1;
  if (entry.count > RATE_LIMIT_MAX) {
    const retryAfter = Math.ceil((entry.start + RATE_LIMIT_WINDOW_MS - now) / 1000);
    res.set("Retry-After", String(retryAfter));
    return res.status(429).json({
      error: `Too many messages. Please wait ${retryAfter} seconds and try again.`
    });
  }
  next();
}

// ========================================
// HEALTH CHECK
// ========================================

app.get("/api/health", (req, res) => {
  res.status(200).json({
    status: "online",
    message: "Chatbot backend is running",
    model: MODEL
  });
});

// ========================================
// CHAT HELPERS (shared by both chat routes)
// ========================================

class ValidationError extends Error {}

const GEMINI_CONFIG = Object.freeze({
  systemInstruction:
    "You are a helpful AI assistant. " +
    "Answer clearly, accurately, and naturally. " +
    "Use the same language as the user. " +
    "Format answers with Markdown when it helps (lists, tables, code blocks with a language tag).",
  // Temperature is left at the model default: Google recommends that for Gemini 3+.
  // "Thinking" tokens count toward this limit, so leave headroom
  // or long answers come back truncated or empty.
  maxOutputTokens: 8192
});

/** Throws a ValidationError unless `message` is text the user may send. */
function checkMessage(message) {
  if (typeof message !== "string" || !message.trim()) {
    throw new ValidationError("Message cannot be empty.");
  }

  if (message.length > MAX_MESSAGE_LENGTH) {
    throw new ValidationError(`Message is too long. Maximum ${MAX_MESSAGE_LENGTH} characters.`);
  }
}

/** Validates the request body and builds the Gemini `contents` array. */
function buildContents(body) {
  const { message, history = [] } = body ?? {};

  checkMessage(message);

  if (!Array.isArray(history)) {
    throw new ValidationError("Invalid conversation history.");
  }

  if (history.length > MAX_HISTORY) {
    throw new ValidationError("Conversation history is too long.");
  }

  const validHistory = history.map((item) => {
    if (
      !item ||
      !["user", "assistant"].includes(item.role) ||
      typeof item.content !== "string" ||
      !item.content.trim() ||
      item.content.length > MAX_HISTORY_ITEM_LENGTH
    ) {
      throw new ValidationError("Invalid conversation history item.");
    }

    return {
      role: item.role === "assistant" ? "model" : "user",
      parts: [{ text: item.content }]
    };
  });

  return [
    ...validHistory,
    {
      role: "user",
      parts: [{ text: message.trim() }]
    }
  ];
}

/** Turns a Gemini/SDK error into an HTTP status and a message for the user. */
function describeGeminiError(error) {
  const status = error.status || error.statusCode;

  if (status === 429) {
    return { status: 429, error: "Gemini API quota exceeded. Please try again later." };
  }

  if (status === 400 || status === 401 || status === 403 || status === 404) {
    console.error("Gemini rejected the request:", error.message);
    return { status: 502, error: "Gemini API rejected the request. Check your model and API configuration." };
  }

  console.error("Chat API Error:", error);
  return { status: 500, error: "Something went wrong on the server. Please try again." };
}

/** Aborts when the user stops the request or closes the page before we finish. */
function watchClient(res) {
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) controller.abort();
  });
  return controller.signal;
}

/** An abort signal that fires after `ms` without a call to reset(). */
function createIdleTimeout(ms) {
  const controller = new AbortController();
  let timer;
  const reset = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), ms);
  };
  reset();
  return { signal: controller.signal, reset, clear: () => clearTimeout(timer) };
}

// ========================================
// CHAT ENDPOINT (whole reply at once)
// ========================================

app.post("/api/chat", rateLimit, async (req, res) => {
  const clientGone = watchClient(res);
  const timeout = AbortSignal.timeout(GEMINI_TIMEOUT_MS);

  try {
    const contents = buildContents(req.body);

    const response = await ai.models.generateContent({
      model: MODEL,
      contents,
      config: {
        ...GEMINI_CONFIG,
        abortSignal: AbortSignal.any([timeout, clientGone])
      }
    });

    const reply = response.text;

    if (!reply || !reply.trim()) {
      return res.status(502).json({
        error: "Gemini returned an empty response. Please try again."
      });
    }

    res.status(200).json({
      reply: reply.trim()
    });

  } catch (error) {
    // The user stopped the request or closed the page: nobody to answer.
    // (Don't use req.destroyed here: it is always true once the body has been read.)
    if (res.headersSent || clientGone.aborted) return;

    if (error instanceof ValidationError) {
      return res.status(400).json({ error: error.message });
    }

    if (timeout.aborted) {
      return res.status(504).json({
        error: "The AI took too long to respond. Please try again."
      });
    }

    const { status, error: message } = describeGeminiError(error);
    res.status(status).json({ error: message });
  }
});

// ========================================
// CHAT ENDPOINT (streamed, Server-Sent Events)
// ========================================
//
// Response is text/event-stream:
//   data: {"delta":"text"}           one per piece of the reply
//   event: done / data: {}           reply finished
//   event: error / data: {"error":…} failed after the reply had started
// Errors before any text is sent are returned as normal JSON with an error status.

app.post("/api/chat/stream", rateLimit, async (req, res) => {
  let contents;
  try {
    contents = buildContents(req.body);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

  const clientGone = watchClient(res);
  const idle = createIdleTimeout(STREAM_IDLE_TIMEOUT_MS);
  let started = false;

  const send = (event, data) => {
    res.write(`${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`);
  };

  try {
    const stream = await ai.models.generateContentStream({
      model: MODEL,
      contents,
      config: {
        ...GEMINI_CONFIG,
        abortSignal: AbortSignal.any([idle.signal, clientGone])
      }
    });

    for await (const chunk of stream) {
      idle.reset();
      const text = chunk.text;
      if (!text) continue;

      if (!started) {
        res.status(200).set({
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          "X-Accel-Buffering": "no" // stop proxies such as nginx from buffering
        });
        res.flushHeaders();
        started = true;
      }
      send(null, { delta: text });
    }

    if (!started) {
      return res.status(502).json({
        error: "Gemini returned an empty response. Please try again."
      });
    }

    send("done", {});
    res.end();

  } catch (error) {
    if (clientGone.aborted) return;

    const { status, error: message } = idle.signal.aborted
      ? { status: 504, error: "The AI stopped responding. Please try again." }
      : describeGeminiError(error);

    if (!started) return res.status(status).json({ error: message });

    send("error", { error: message });
    res.end();
  } finally {
    idle.clear();
  }
});

// ========================================
// ANONYMOUS USERS
// ========================================
//
// No sign-up or password: the first time someone saves a chat, the server creates a user
// and gives the browser a random token in an HttpOnly cookie (JavaScript can't read it).
// The database stores only a hash of the token. Clearing cookies means starting fresh.

function readCookie(req, name) {
  for (const part of (req.headers.cookie || "").split(";")) {
    const eq = part.indexOf("=");
    if (eq !== -1 && part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * Sets req.userId from the cookie. With `create`, makes a new anonymous user if there is none;
 * without it, req.userId stays null, so just looking around never creates users.
 */
function identify({ create = false } = {}) {
  return (req, res, next) => {
    req.userId = db.findUser(readCookie(req, USER_COOKIE));

    if (!req.userId && create) {
      const user = db.createUser();
      req.userId = user.id;
      res.cookie(USER_COOKIE, user.token, {
        httpOnly: true,       // not readable from JavaScript, so an XSS bug can't steal it
        sameSite: "lax",      // not sent with cross-site POSTs
        secure: req.secure,   // HTTPS only, when the site uses HTTPS
        path: "/api",
        maxAge: USER_COOKIE_MAX_AGE_MS
      });
    }
    next();
  };
}

// ========================================
// CHAT HISTORY (saved in SQLite)
// ========================================
//
//   GET    /api/chats                 list your chats, newest first
//   POST   /api/chats                 create a chat (optional { messages } to import old ones)
//   GET    /api/chats/:id             one chat with all its messages
//   PATCH  /api/chats/:id             rename: { "title": "..." }
//   DELETE /api/chats/:id             delete a chat and its messages
//   POST   /api/chats/:id/messages    send { "content", "editFrom"? } and stream the reply
//   POST   /api/chats/:id/reply       Regenerate / Retry: answer the last user message again
//
// The two POST routes stream Server-Sent Events:
//   event: user   data: {"message":{…},"chat":{…}}   the saved user message
//   data: {"delta":"text"}                            one per piece of the reply
//   event: done   data: {"message":{…},"chat":{…}}   the saved reply
//   event: error  data: {"error":"…"}                 the reply failed (the user message stays saved)
//
// Unlike /api/chat/stream, the browser doesn't send the history: the server reads it from the
// database, so a client can't change what the AI "remembers".

const chats = express.Router();

/** The chat with this id, if it belongs to the current user; otherwise a 404 is sent. */
function findChat(req, res) {
  const chat = req.userId && db.getChat(req.userId, req.params.id);
  if (!chat) res.status(404).json({ error: "Chat not found." });
  return chat;
}

function importedMessages(list) {
  if (list === undefined) return [];
  if (!Array.isArray(list) || list.length > MAX_IMPORT_MESSAGES) {
    throw new ValidationError("Invalid messages to import.");
  }
  return list.map((m) => {
    if (
      !m ||
      !["user", "assistant"].includes(m.role) ||
      typeof m.content !== "string" ||
      !m.content.trim() ||
      m.content.length > MAX_HISTORY_ITEM_LENGTH
    ) {
      throw new ValidationError("Invalid message to import.");
    }
    return {
      role: m.role,
      content: m.content,
      stopped: m.stopped === true,
      time: Number.isFinite(m.time) ? m.time : undefined
    };
  });
}

/** Switches the response to Server-Sent Events and returns a function that sends one event. */
function startEventStream(res) {
  res.status(200).set({
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no"
  });
  res.flushHeaders();
  return (event, data) => {
    res.write(`${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`);
  };
}

/**
 * Asks Gemini to answer the chat's last user message, streams the reply, and saves it.
 * If the user presses Stop, the part that was already written is saved, marked as stopped.
 */
async function streamReplyIntoChat(req, res, send, clientGone) {
  const chatId = req.params.id;
  const idle = createIdleTimeout(STREAM_IDLE_TIMEOUT_MS);
  let text = "";

  const contents = db.recentMessages(chatId, MAX_HISTORY + 1).map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: m.content }]
  }));

  try {
    const stream = await ai.models.generateContentStream({
      model: MODEL,
      contents,
      config: {
        ...GEMINI_CONFIG,
        abortSignal: AbortSignal.any([idle.signal, clientGone])
      }
    });

    for await (const chunk of stream) {
      idle.reset();
      if (!chunk.text) continue;
      text += chunk.text;
      send(null, { delta: chunk.text });
    }

    if (!text.trim()) {
      send("error", { error: "Gemini returned an empty response. Please try again." });
      return;
    }

    const message = db.addMessage(chatId, "assistant", text);
    send("done", { message, chat: db.chatSummary(req.userId, chatId) });

  } catch (error) {
    if (clientGone.aborted) {
      // The user pressed Stop: keep what was written so far.
      if (text.trim()) db.addMessage(chatId, "assistant", text, { stopped: true });
      return;
    }

    const { error: message } = idle.signal.aborted
      ? { error: "The AI stopped responding. Please try again." }
      : describeGeminiError(error);
    send("error", { error: message });
  } finally {
    idle.clear();
    res.end();
  }
}

chats.get("/", identify(), (req, res) => {
  res.json({ chats: req.userId ? db.listChats(req.userId) : [] });
});

chats.post("/", identify({ create: true }), (req, res) => {
  const messages = importedMessages(req.body?.messages);

  if (db.countChats(req.userId) >= MAX_CHATS_PER_USER) {
    return res.status(409).json({
      error: `You have ${MAX_CHATS_PER_USER} chats, the maximum. Delete some to start a new one.`
    });
  }

  res.status(201).json({ chat: db.createChat(req.userId, { messages }) });
});

chats.get("/:id", identify(), (req, res) => {
  const chat = findChat(req, res);
  if (chat) res.json({ chat });
});

chats.patch("/:id", identify(), (req, res) => {
  const title = typeof req.body?.title === "string" ? req.body.title.trim() : "";
  if (!title || title.length > MAX_TITLE_LENGTH) {
    throw new ValidationError(`The title must be 1 to ${MAX_TITLE_LENGTH} characters.`);
  }
  if (!findChat(req, res)) return;

  db.renameChat(req.userId, req.params.id, title);
  res.json({ chat: db.chatSummary(req.userId, req.params.id) });
});

chats.delete("/:id", identify(), (req, res) => {
  if (!findChat(req, res)) return;
  db.deleteChat(req.userId, req.params.id);
  res.status(204).end();
});

chats.post("/:id/messages", rateLimit, identify(), async (req, res) => {
  const { content, editFrom } = req.body ?? {};
  checkMessage(content);
  if (editFrom !== undefined && !Number.isInteger(editFrom)) {
    throw new ValidationError("Invalid message to edit.");
  }
  if (!findChat(req, res)) return;

  const clientGone = watchClient(res);
  const message = db.transaction(() => {
    // Edit: remove the edited message and everything after it, then save the new text.
    if (editFrom !== undefined && !db.deleteFrom(req.params.id, editFrom)) {
      throw new ValidationError("That message can't be edited.");
    }
    return db.addMessage(req.params.id, "user", content.trim());
  });

  const send = startEventStream(res);
  send("user", { message, chat: db.chatSummary(req.userId, req.params.id) });
  await streamReplyIntoChat(req, res, send, clientGone);
});

chats.post("/:id/reply", rateLimit, identify(), async (req, res) => {
  if (!findChat(req, res)) return;

  const clientGone = watchClient(res);
  db.transaction(() => {
    // Regenerate: drop the last reply, so the last message is the user's question again.
    const last = db.lastMessage(req.params.id);
    if (last?.role === "assistant") db.deleteMessage(last.id);
    if (db.lastMessage(req.params.id)?.role !== "user") {
      throw new ValidationError("There is no message to reply to.");
    }
  });

  const send = startEventStream(res);
  await streamReplyIntoChat(req, res, send, clientGone);
});

app.use("/api/chats", chats);

// Unknown API routes get a JSON 404 instead of an HTML page.
app.use("/api", (req, res) => {
  res.status(404).json({
    error: "API route not found."
  });
});

// ========================================
// ERROR HANDLER
// ========================================

app.use((err, req, res, next) => {
  if (err instanceof ValidationError) {
    return res.status(400).json({ error: err.message });
  }

  console.error("Server Error:", err.message);

  if (err.type === "entity.parse.failed") {
    return res.status(400).json({
      error: "Invalid JSON request."
    });
  }

  if (err.type === "entity.too.large") {
    return res.status(413).json({
      error: "Request payload is too large."
    });
  }

  res.status(500).json({
    error: "Internal server error."
  });
});

// ========================================
// START SERVER
// ========================================

app.listen(PORT, () => {
  console.log("----------------------------------");
  console.log("       CHATBOT AI SERVER");
  console.log("----------------------------------");
  console.log(`App:    http://localhost:${PORT}`);
  console.log(`Health: http://localhost:${PORT}/api/health`);
  console.log(`Model:  ${MODEL}`);
  console.log("Status: RUNNING");
  console.log("----------------------------------");
});
