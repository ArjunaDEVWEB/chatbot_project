/**
 * SQLite storage for anonymous users, chats and messages.
 *
 * Uses Node's built-in `node:sqlite` module, so there is nothing to install or compile.
 * Every function that touches a chat takes the user's id, so one user can never
 * read or change another user's chats.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export function openDatabase(file) {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });

  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;     -- readers don't block the writer
    PRAGMA foreign_keys = ON;      -- needed for ON DELETE CASCADE

    CREATE TABLE IF NOT EXISTS users (
      id          INTEGER PRIMARY KEY,
      token_hash  TEXT    NOT NULL UNIQUE,  -- SHA-256 of the cookie value, never the value itself
      created_at  INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chats (
      id          TEXT    PRIMARY KEY,      -- random UUID, safe to show in the browser
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title       TEXT,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS chats_by_user ON chats (user_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS messages (
      id          INTEGER PRIMARY KEY,      -- also gives the order of messages in a chat
      chat_id     TEXT    NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      role        TEXT    NOT NULL CHECK (role IN ('user', 'assistant')),
      content     TEXT    NOT NULL,
      stopped     INTEGER NOT NULL DEFAULT 0,  -- 1 = the user pressed Stop mid-reply
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS messages_by_chat ON messages (chat_id, id);
  `);

  const sql = (text) => db.prepare(text);
  const q = {
    userByHash: sql("SELECT id FROM users WHERE token_hash = ?"),
    insertUser: sql("INSERT INTO users (token_hash, created_at) VALUES (?, ?)"),

    listChats: sql(`SELECT id, title, created_at, updated_at FROM chats
                    WHERE user_id = ? ORDER BY updated_at DESC`),
    countChats: sql("SELECT COUNT(*) AS n FROM chats WHERE user_id = ?"),
    getChat: sql("SELECT id, title, created_at, updated_at FROM chats WHERE id = ? AND user_id = ?"),
    insertChat: sql("INSERT INTO chats (id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"),
    renameChat: sql("UPDATE chats SET title = ? WHERE id = ? AND user_id = ?"),
    deleteChat: sql("DELETE FROM chats WHERE id = ? AND user_id = ?"),
    touchChat: sql("UPDATE chats SET updated_at = ?, title = COALESCE(title, ?) WHERE id = ?"),

    messages: sql(`SELECT id, role, content, stopped, created_at FROM messages
                   WHERE chat_id = ? ORDER BY id`),
    recentMessages: sql(`SELECT role, content FROM (
                           SELECT id, role, content FROM messages
                           WHERE chat_id = ? ORDER BY id DESC LIMIT ?
                         ) ORDER BY id`),
    lastMessage: sql("SELECT id, role FROM messages WHERE chat_id = ? ORDER BY id DESC LIMIT 1"),
    message: sql("SELECT id, role FROM messages WHERE id = ? AND chat_id = ?"),
    insertMessage: sql(`INSERT INTO messages (chat_id, role, content, stopped, created_at)
                        VALUES (?, ?, ?, ?, ?)`),
    deleteMessage: sql("DELETE FROM messages WHERE id = ?"),
    deleteMessagesFrom: sql("DELETE FROM messages WHERE chat_id = ? AND id >= ?"),
  };

  /** Runs fn inside one transaction: all of its changes are saved, or none. */
  function transaction(fn) {
    db.exec("BEGIN");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  const hashToken = (token) => crypto.createHash("sha256").update(token).digest("hex");

  const toChat = (row) => ({
    id: row.id,
    title: row.title,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });

  const toMessage = (row) => ({
    id: row.id,
    role: row.role,
    content: row.content,
    stopped: Boolean(row.stopped),
    time: row.created_at,
  });

  /** First line of the first message, shortened: the chat's default title. */
  const titleFrom = (text) => {
    const line = text.trim().split("\n")[0].trim();
    return line.length > 60 ? `${line.slice(0, 57).trimEnd()}…` : line;
  };

  function addMessage(chatId, role, content, { stopped = false, time = Date.now() } = {}) {
    const { lastInsertRowid } = q.insertMessage.run(chatId, role, content, stopped ? 1 : 0, time);
    q.touchChat.run(time, role === "user" ? titleFrom(content) : null, chatId);
    return { id: Number(lastInsertRowid), role, content, stopped, time };
  }

  return {
    close: () => db.close(),
    transaction,

    // ---------------------------------------------------------------- Users
    /** Returns the user id for a cookie token, or null if the token is unknown. */
    findUser(token) {
      if (!token) return null;
      return q.userByHash.get(hashToken(token))?.id ?? null;
    },

    /** Creates an anonymous user. The token goes in the cookie; only its hash is stored. */
    createUser() {
      const token = crypto.randomBytes(32).toString("base64url");
      const { lastInsertRowid } = q.insertUser.run(hashToken(token), Date.now());
      return { id: Number(lastInsertRowid), token };
    },

    // ---------------------------------------------------------------- Chats
    listChats: (userId) => q.listChats.all(userId).map(toChat),
    countChats: (userId) => q.countChats.get(userId).n,

    getChat(userId, chatId) {
      const row = q.getChat.get(chatId, userId);
      return row ? { ...toChat(row), messages: q.messages.all(chatId).map(toMessage) } : null;
    },

    /** Creates a chat, optionally with existing messages (used to import old browser chats). */
    createChat(userId, { messages = [] } = {}) {
      return transaction(() => {
        const id = crypto.randomUUID();
        const now = Date.now();
        q.insertChat.run(id, userId, null, now, now);
        for (const m of messages) addMessage(id, m.role, m.content, { stopped: m.stopped, time: m.time ?? now });
        return toChat(q.getChat.get(id, userId));
      });
    },

    renameChat: (userId, chatId, title) => q.renameChat.run(title, chatId, userId).changes > 0,
    deleteChat: (userId, chatId) => q.deleteChat.run(chatId, userId).changes > 0,
    chatSummary: (userId, chatId) => toChat(q.getChat.get(chatId, userId)),

    // ---------------------------------------------------------------- Messages
    addMessage,

    /** The last `limit` messages of a chat, oldest first: the history sent to the AI. */
    recentMessages: (chatId, limit) => q.recentMessages.all(chatId, limit),

    lastMessage: (chatId) => q.lastMessage.get(chatId) ?? null,

    /** Edit: deletes a user message and everything after it. False if it isn't a user message of this chat. */
    deleteFrom(chatId, messageId) {
      const msg = q.message.get(messageId, chatId);
      if (!msg || msg.role !== "user") return false;
      q.deleteMessagesFrom.run(chatId, messageId);
      return true;
    },

    deleteMessage: (messageId) => q.deleteMessage.run(messageId),
  };
}
