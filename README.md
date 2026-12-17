# Chatbot: Learn to Build an AI Chatbot with an API Key

This is an **educational project**. It shows, step by step, how to build your own AI chatbot web app by connecting to an AI model through an API key.

It uses **Google Gemini**, but the same ideas apply to any AI provider (OpenAI, Anthropic Claude, Mistral and others). A section below explains what to change to switch providers.

> **Note:** This project is for learning. The code follows good practices so you can learn the right habits, but it is not a finished production product.

---

## What you will learn

- How an AI chatbot works behind the scenes, from the browser to your server to the AI provider and back
- Why the **API key must stay on the server**, and never in the browser
- How to call an AI model from Node.js with an official SDK
- How the AI "remembers" a conversation, when the API itself remembers nothing
- How to give the AI a personality or rules with a **system instruction**
- How to **stream** replies so text appears word by word, like ChatGPT
- How to **safely display** AI output (Markdown and code) without security holes
- How to handle real-world problems: errors, timeouts, rate limits and the Stop button
- How to **edit** a sent message and **regenerate** a reply, just by changing the conversation history
- How to **save chat history in a database** (SQLite) for anonymous users, without building a login system

---

## How it works

```
┌──────────────┐   1. message + history   ┌──────────────┐   2. request + API key   ┌──────────────┐
│   Browser    │ ───────────────────────> │ Your server  │ ───────────────────────> │  AI provider │
│  (frontend)  │                          │  (backend)   │                          │   (Gemini)   │
│              │ <─────────────────────── │              │ <─────────────────────── │              │
└──────────────┘   4. reply (streamed)    └──────────────┘   3. AI reply            └──────────────┘
```

1. The user types a message. The **frontend** sends it to **your server**, together with the earlier messages.
2. Your server adds the **secret API key** and sends everything to the AI provider.
3. The AI provider generates a reply.
4. Your server passes the reply back to the browser piece by piece, and the frontend displays it.

### Why not call the AI directly from the browser?

Everything in the browser is public: anyone can open DevTools and read your JavaScript. If the API key were there, anyone could copy it and use your quota or run up your bill. **The backend exists mainly to keep the key secret.** It also lets you validate input and limit how many requests each user can make.

---

## The key concepts, explained with this project's code

### 1. Calling the AI (the smallest possible example)

Calling an AI model only takes a few lines with the official SDK:

```js
import { GoogleGenAI } from "@google/genai";

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

const response = await ai.models.generateContent({
  model: "gemini-3.5-flash-lite",
  contents: "Hello! Who are you?",
});

console.log(response.text);
```

Everything else in this project is built around this one call.

### 2. Conversation memory: the AI is stateless

The AI **does not remember** earlier messages. Every request starts from zero. To make it "remember", the app sends the earlier messages along with each new one:

```json
{
  "message": "What is my favorite color?",
  "history": [
    { "role": "user",      "content": "My favorite color is green." },
    { "role": "assistant", "content": "Green is a great color!" }
  ]
}
```

- Only the **last 20 messages** are sent, because longer history means more tokens, which is slower and more expensive.
- Gemini calls the AI's role `"model"` instead of `"assistant"`, so the server converts the roles before sending.
- The simple routes `/api/chat` and `/api/chat/stream` take the history from the browser, as shown above. See `buildContents()` in [`backend/server.js`](backend/server.js).
- The app itself uses the chat-history routes (concept 8): the **server reads the history from its database**, so the browser only sends the new message.

### 3. System instruction: giving the AI its rules

A **system instruction** tells the AI how to behave in every reply. You'll find it in `GEMINI_CONFIG` in [`backend/server.js`](backend/server.js):

```js
systemInstruction:
  "You are a helpful AI assistant. " +
  "Answer clearly, accurately, and naturally. " +
  "Use the same language as the user."
```

**Try it:** change it to *"You are a pirate who explains science to kids"*, restart the server, and chat again.

### 4. Streaming: text appearing word by word

Without streaming, the user waits until the whole reply is finished. With streaming, the server forwards each piece as soon as the AI produces it.

**Server** (`/api/chat/stream`): the server uses `generateContentStream()` and sends each piece to the browser as a **Server-Sent Event**:

```js
// Simplified: the real route also handles errors, timeouts and the Stop button.
const stream = await ai.models.generateContentStream({ model, contents, config });

for await (const chunk of stream) {
  res.write(`data: ${JSON.stringify({ delta: chunk.text })}\n\n`);
}
```

**Browser**: `streamReply()` in [`frontend/script.js`](frontend/script.js) reads the response piece by piece with `fetch()` and adds each new piece to the message bubble.

### 5. Displaying AI output safely

AI replies often contain Markdown, such as `**bold**`, lists, tables and code blocks. The frontend converts that Markdown to HTML with **marked**.

But AI output is **untrusted text**. It could contain HTML like `<img src=x onerror="...">` that runs code in your page (an attack called XSS). So every reply is cleaned with **DOMPurify** before it is shown. See `renderReply()` in [`frontend/script.js`](frontend/script.js).

> **Rule:** never put AI output (or any user input) into `innerHTML` without sanitizing it first.

### 6. Handling real-world problems

| Problem                            | How this project handles it                                             |
|------------------------------------|-------------------------------------------------------------------------|
| AI provider is slow or stuck       | Timeout: the server gives up if no text arrives for 30 seconds          |
| User clicks **Stop**               | The request to the AI is cancelled, so you stop paying for it           |
| Too many requests from one person  | Rate limit: 20 messages per minute per IP (setting: `RATE_LIMIT_MAX`)   |
| API quota used up                  | The provider returns a 429 error, and the user sees a clear message     |
| Wrong API key or model name        | The user sees a clear error, and the details are logged on the server   |
| Server unreachable                 | The status in the header shows "Offline", and the user can retry        |

### 7. Editing a message and regenerating a reply

Because the AI is stateless (see concept 2), a conversation is just a list of messages. Changing the past only means changing that list and asking again.

- **Regenerate** (under the newest reply): removes the last reply and asks the same question again, with the same history. The AI usually answers differently each time, because it picks words with some randomness.
- **Edit** (under any of your messages): opens the message in a small editor. When you press **Send**, everything from that message onward is removed, and your new text is sent as if you had just typed it. Press **Esc** or **Cancel** to leave without changes.

The list is saved in the database (concept 8), so the server makes the change there, in one step with saving the new message:

```js
// Regenerate: POST /api/chats/:id/reply
// The server deletes the last reply, then answers the last user message again.

// Edit: POST /api/chats/:id/messages  { "content": "new text", "editFrom": 12 }
// The server deletes message 12 and everything after it, then saves the new text and answers it.
```

See `regenerate()` and `startEdit()` in [`frontend/script.js`](frontend/script.js), and the `/reply` and `/messages` routes in [`backend/server.js`](backend/server.js). Both buttons are hidden while a reply is still being written, and only the newest reply has a Regenerate button.

> **Note:** the old reply (or the messages after an edit) are replaced, not kept. If the new request fails, use **Retry**.

### 8. Chat history: many conversations, saved in SQLite

The sidebar lists your past chats, grouped by **Today**, **Yesterday**, **Previous 7 days** and **Older**. You can open, rename (pencil icon) or delete (trash icon) any chat, and search them by title. On a phone, open the list with the ☰ button.

**Where the chats are stored.** Chats are saved on the server in a **SQLite** database: a single file, `data/chatbot.db`, created automatically on first start. SQLite needs no separate database server, and Node.js has it built in (`node:sqlite`), so there is nothing extra to install. The tables are in [`backend/db.js`](backend/db.js):

```
users     id, token_hash, created_at
chats     id, user_id → users, title, created_at, updated_at
messages  id, chat_id → chats, role, content, stopped, created_at
```

Deleting a chat also deletes its messages (`ON DELETE CASCADE`).

**Who the chats belong to: anonymous users.** There is no sign-up or password yet. The first time you send a message, the server:

1. creates a user in the database
2. gives your browser a long random token in a **cookie**
3. recognizes you by that cookie on every later request

Every database query includes the user's id, so nobody can read or change someone else's chats, even if they guess a chat's id.

The cookie is set with three safety options:

| Option            | Why                                                                                      |
|-------------------|------------------------------------------------------------------------------------------|
| `HttpOnly`        | JavaScript can't read it, so even an XSS bug can't steal it                              |
| `SameSite=Lax`    | Other websites can't make your browser send it with their requests                       |
| Stored as a hash  | The database keeps only a SHA-256 hash of the token, so a leaked database reveals no tokens |

**What this means for you:** your chats are tied to this browser. Clearing cookies, using a private window, or switching to another browser or device starts a fresh, empty history. Chats from before this update, which were stored only in the browser, are moved into the database automatically the first time you open the page.

**Why the server saves messages itself.** The browser no longer sends the history. It sends only the new message, and the server:

1. saves it
2. reads the last 20 messages from the database
3. streams the reply
4. saves the reply

This keeps the database the single source of truth, and a client can't change what the AI "remembers". If you press **Stop**, the part of the reply already written is saved, marked as stopped.

> **Next step: real accounts.** Anonymous users are a stepping stone. With a login system, the `users` table gets an email and password hash, and the anonymous user's chats can be moved to the account when they sign up.

---

## Run it yourself

### What you need

- [Node.js](https://nodejs.org/), version 22.13 or newer (for the built-in `node:sqlite` module; some versions print an "experimental" warning for it, which is harmless)
- A free **Gemini API key** from [Google AI Studio](https://aistudio.google.com/apikey)

### 1. Install the dependencies

```bash
npm install
```

### 2. Add your API key

Copy the example settings file:

```bash
cp .env.example .env
```

On Windows PowerShell, use `Copy-Item .env.example .env` instead.

Open `.env` and paste in your key:

```
GEMINI_API_KEY=your-key-here
```

| Setting          | Required | Default                 | What it does                                     |
|------------------|----------|-------------------------|--------------------------------------------------|
| `GEMINI_API_KEY` | Yes      | none                    | Your Gemini API key                              |
| `GEMINI_MODEL`   | No       | `gemini-3.5-flash-lite` | Which Gemini model to use                        |
| `PORT`           | No       | `3000`                  | Port the server runs on                          |
| `CORS_ORIGIN`    | No       | empty                   | Other websites allowed to call your API          |
| `RATE_LIMIT_MAX` | No       | `20`                    | Max messages per person per minute               |
| `DB_PATH`        | No       | `data/chatbot.db`       | Where the SQLite database file is stored         |

### 3. Start the server

```bash
npm start
```

Open **http://localhost:3000** and start chatting.

While you are editing the code, use `npm run dev` instead. It restarts the server automatically when you save a file.

---

## Using a different AI provider

The **frontend does not need to change**. It only talks to *your* server (`/api/chats/...`), not to the AI provider. This is another benefit of having a backend: you can swap the AI behind it.

In [`backend/server.js`](backend/server.js), change these parts:

1. **Install the provider's SDK** (for example `npm install openai` or `npm install @anthropic-ai/sdk`) and create the client with your key. Put the key in `.env` under a new name, such as `OPENAI_API_KEY`.
2. **`buildContents()` and `streamReplyIntoChat()`:** convert the history to the provider's message format.
3. **The AI call:** replace `generateContent()` and `generateContentStream()` with the provider's equivalents.
4. **The stream loop:** read the text of each piece in the format that provider uses.
5. **`describeGeminiError()`:** adjust it for the provider's error codes. Most use 401 for a bad key and 429 for a rate limit.

The main differences between providers:

| Provider         | Role name for the AI | Where the system instruction goes        |
|------------------|----------------------|------------------------------------------|
| Google Gemini    | `"model"`            | `config.systemInstruction`               |
| OpenAI           | `"assistant"`        | A message with the role `"system"`       |
| Anthropic Claude | `"assistant"`        | A top-level `system` parameter           |

Always check the provider's official documentation for its current SDK usage and model names. These change often.

---

## Exercises: ideas to try next

1. **Change the personality.** Edit the system instruction to make a tutor, a translator or a customer-service bot.
2. **Try different models.** Change `GEMINI_MODEL` in `.env` and compare speed and quality.
3. **Keep every version.** Edit and Regenerate currently replace the old reply. Store each version instead, and add `‹ 1/2 ›` arrows to switch between them.
4. **Show token usage.** The API response includes usage numbers; log them to see what each message costs.
5. **Switch providers** by following the section above.
6. **Answer from your own documents.** Put a small FAQ into the system instruction and see how the bot uses it.
7. **Add image upload.** Gemini can read images; send one together with the user's message.
8. **AI-written chat titles.** After the first reply, ask the model for a 3 to 5 word title and save it with `PATCH /api/chats/:id`. Remember that every title costs one more API call.
9. **Real accounts.** Add sign-up and login, and move the anonymous user's chats to the new account (see concept 8).
10. **Export a chat** as a Markdown file, using `GET /api/chats/:id`.

---

## Project structure

```
chatbot_project/
├── backend/
│   ├── server.js      # Express server: validates input, calls the AI, streams replies, serves the frontend
│   └── db.js          # SQLite tables and queries for users, chats and messages
├── data/
│   └── chatbot.db     # The database (created on first start, not in git)
├── frontend/
│   ├── index.html     # Page layout: sidebar with chat history, conversation, message box
│   ├── style.css      # Styles (light and dark themes, phone layout)
│   └── script.js      # Chat logic: chat list, sends messages, reads the stream, renders Markdown safely
├── .env.example       # Template for your settings (copy it to .env)
├── .gitignore         # Keeps .env, the database and node_modules out of git
└── package.json
```

## API reference

**Chat history** (used by the app; your chats are found by the anonymous-user cookie):

| Method | Route                     | Description                                                        |
|--------|---------------------------|--------------------------------------------------------------------|
| GET    | `/api/chats`              | Your chats, newest first                                           |
| POST   | `/api/chats`              | Create a chat. Optional `{ "messages": [...] }` imports old chats  |
| GET    | `/api/chats/:id`          | One chat with all its messages                                     |
| PATCH  | `/api/chats/:id`          | Rename: `{ "title": "..." }`                                       |
| DELETE | `/api/chats/:id`          | Delete a chat and its messages                                     |
| POST   | `/api/chats/:id/messages` | Send `{ "content": "...", "editFrom"?: messageId }`, reply streamed |
| POST   | `/api/chats/:id/reply`    | Regenerate or Retry: answer the last user message again, streamed  |

The two streamed routes send Server-Sent Events: `user` (the saved user message), then `data: {"delta":"..."}` pieces, then `done` (the saved reply) or `error`.

**Simple routes** (stateless: nothing is saved, the caller sends the history):

| Method | Route              | Description                                   |
|--------|--------------------|-----------------------------------------------|
| GET    | `/api/health`      | Server status and the model in use            |
| POST   | `/api/chat/stream` | Reply streamed as Server-Sent Events          |
| POST   | `/api/chat`        | Whole reply at once, as JSON `{ "reply": "..." }` |

Both simple routes take `{ "message": "...", "history": [...] }`. On every route, errors come back as `{ "error": "..." }` with an error status code.

---

## Keep your API key safe

- **Never commit `.env`** to git. It is already listed in `.gitignore`.
- **Never put the key in frontend code.** Everything in the browser is public.
- If your key is ever exposed, **revoke it immediately** in Google AI Studio and create a new one. Deleting it from your code is not enough, because it stays in git history.
- Watch your usage. Free tiers have limits, and paid usage is billed per token.
- **The database holds people's chats.** Keep `data/` out of git (it is in `.gitignore`), and treat backups of it as private data.

## Tech stack

- **Backend:** Node.js, Express 5, [`@google/genai`](https://www.npmjs.com/package/@google/genai), dotenv, cors, SQLite (Node's built-in [`node:sqlite`](https://nodejs.org/api/sqlite.html))
- **Frontend:** HTML, CSS and JavaScript with no build step, plus [marked](https://marked.js.org/) (Markdown), [DOMPurify](https://github.com/cure53/DOMPurify) (sanitizing) and [highlight.js](https://highlightjs.org/) (code colors)
