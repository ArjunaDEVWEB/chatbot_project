/**
 * Chatbot frontend
 *
 * Backend API contract (chats are saved in the server's database, one set per anonymous user,
 * recognized by an HttpOnly cookie the server sets):
 *
 *   GET    {API_BASE}/api/chats               -> { chats: [ { id, title, createdAt, updatedAt } ] }
 *   POST   {API_BASE}/api/chats               -> { chat }   body { messages? } imports old chats
 *   GET    {API_BASE}/api/chats/:id           -> { chat: { ..., messages: [ { id, role, content, stopped, time } ] } }
 *   PATCH  {API_BASE}/api/chats/:id           body { title }
 *   DELETE {API_BASE}/api/chats/:id
 *   POST   {API_BASE}/api/chats/:id/messages  body { content, editFrom? }   (streamed, see below)
 *   POST   {API_BASE}/api/chats/:id/reply     Regenerate / Retry           (streamed, see below)
 *     Response text/event-stream:
 *       event: user   + data: {"message":{…}}  the saved user message (has the id Edit needs)
 *       data: {"delta":"piece of text"}       repeated
 *       event: done   + data: {"message":{…}}  reply finished and saved
 *       event: error  + data: {"error":"..."} the reply failed
 *     Errors before the stream starts: non-2xx status with JSON { "error": "..." }
 *
 *   GET {API_BASE}/api/health                (optional: drives the Online/Offline indicator)
 *
 *   GET {API_BASE}/vendor/...                (optional: Markdown + code highlighting libraries;
 *                                             without them replies are shown as plain text)
 *
 * API_BASE defaults to the same origin, which works when the backend serves this folder.
 * To use a backend on another origin, set window.CHATBOT_CONFIG = { apiBase: "http://..." }
 * in a <script> before this file. The backend must then allow that origin via CORS, and the
 * two sites must be on the same domain (e.g. both localhost) for the user cookie to be sent.
 */
(() => {
  "use strict";

  // ------------------------------------------------------------------ Config
  const userConfig = window.CHATBOT_CONFIG || {};
  const CONFIG = Object.freeze({
    apiBase: (userConfig.apiBase ??
      (location.protocol === "file:" ? "http://localhost:3000" : "")).replace(/\/+$/, ""),
    chatsPath: userConfig.chatsPath || "/api/chats",
    healthPath: userConfig.healthPath || "/api/health",
    // Give up if no new text arrives for this long (the whole reply may take longer).
    idleTimeoutMs: userConfig.idleTimeoutMs || 60_000,
    maxLength: 4000,
    activeChatKey: "chatbot.activeChat",         // which chat to reopen after a reload
    legacyStorageKey: "chatbot.conversation.v1", // the old browser-only chat, imported once
  });

  const VENDOR = `${CONFIG.apiBase}/vendor`;
  const CODE_LANGUAGES = [
    "javascript", "typescript", "python", "xml", "css", "json",
    "bash", "sql", "java", "php", "c", "cpp",
  ];

  // ------------------------------------------------------------------ DOM
  const $ = (sel) => document.querySelector(sel);
  const els = {
    chat: $("#chat"),
    messages: $("#messages"),
    emptyState: $("#empty-state"),
    suggestions: $("#suggestions"),
    form: $("#composer"),
    input: $("#message-input"),
    sendBtn: $("#send-btn"),
    stopBtn: $("#stop-btn"),
    newChatBtn: $("#new-chat-btn"),
    app: $("#app"),
    sidebar: $("#sidebar"),
    backdrop: $("#sidebar-backdrop"),
    menuBtn: $("#menu-btn"),
    chatList: $("#chat-list"),
    chatSearch: $("#chat-search"),
    status: $("#status"),
    statusText: $("#status .status-text"),
    template: $("#message-template"),
  };

  // ------------------------------------------------------------------ State
  /** @type {{ id: string, title: string | null, createdAt: number, updatedAt: number }[]} */
  let chats = [];                // the sidebar list, newest first
  let chatsError = "";           // shown in the sidebar if the list can't be loaded
  let activeChatId = null;       // null = a new chat, saved on the server when its first message is sent
  /** @type {{ id?: number, role: "user" | "assistant", content: string, time: number, stopped?: boolean }[]} */
  let conversation = [];         // messages of the open chat (id is missing until the server saved it)
  let pending = null;            // { controller } while waiting for a reply
  let markdown = null;           // { marked, DOMPurify, hljs } once the libraries load
  const messageText = new WeakMap(); // bot <li> -> its raw reply text (for re-rendering)
  const messageData = new WeakMap(); // <li> -> its entry in `conversation` (for Edit and Regenerate)

  // ------------------------------------------------------------------ Browser storage
  // Chats live on the server. The browser only remembers which chat was open.
  function storageGet(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null; // storage disabled
    }
  }

  function storageSet(key, value) {
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch {
      /* storage disabled: nothing to remember */
    }
  }

  /** Moves the chat that older versions kept in localStorage into the database, once. */
  async function importLegacyChat() {
    let messages;
    try {
      const data = JSON.parse(storageGet(CONFIG.legacyStorageKey) || "[]");
      messages = Array.isArray(data)
        ? data.filter((m) => m && typeof m.content === "string" && m.content.trim() &&
            (m.role === "user" || m.role === "assistant"))
        : [];
    } catch {
      messages = [];
    }

    if (!messages.length) {
      storageSet(CONFIG.legacyStorageKey, null);
      return;
    }

    try {
      const { chat } = await api("POST", CONFIG.chatsPath, {
        messages: messages.map(({ role, content, time, stopped }) => ({ role, content, time, stopped })),
      });
      storageSet(CONFIG.legacyStorageKey, null);
      storageSet(CONFIG.activeChatKey, chat.id);
    } catch (err) {
      console.warn("Could not import the chat saved in this browser; will try again next time.", err);
    }
  }

  // ------------------------------------------------------------------ API
  class ApiError extends Error {
    constructor(message, { offline = false } = {}) {
      super(message);
      this.offline = offline;
    }
  }

  async function request(method, path, body, signal, accept = "application/json") {
    try {
      return await fetch(CONFIG.apiBase + path, {
        method,
        headers: body === undefined
          ? { Accept: accept }
          : { "Content-Type": "application/json", Accept: accept },
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: "include", // send the anonymous-user cookie, also to an apiBase on another port
        signal,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new ApiError("Can't reach the server. Check that the backend is running.", { offline: true });
    }
  }

  /** A JSON API call. Returns the parsed body (null for 204 No Content); throws ApiError on failure. */
  async function api(method, path, body, signal) {
    const res = await request(method, path, body, signal);
    if (!res.ok) throw await errorFrom(res);
    return res.status === 204 ? null : readBody(res);
  }

  const chatPath = (id, suffix = "") => `${CONFIG.chatsPath}/${encodeURIComponent(id)}${suffix}`;

  async function readBody(res) {
    const contentType = res.headers.get("content-type") || "";
    return contentType.includes("application/json")
      ? res.json().catch(() => null)
      : res.text().catch(() => "");
  }

  async function errorFrom(res) {
    const body = await readBody(res);
    const detail = body && typeof body === "object" ? body.error || body.message : "";
    return new ApiError(detail || `Server error (${res.status}). Please try again.`);
  }

  /**
   * POSTs to a streaming route and calls onEvent(type, data) for each Server-Sent Event:
   * "user" (the saved user message), "message" (a piece of the reply) and "done" (the saved reply).
   * Throws ApiError for an "error" event or if the connection ends before "done".
   */
  async function streamEvents(path, body, signal, onEvent) {
    const res = await request("POST", path, body, signal, "text/event-stream");
    if (!res.ok) throw await errorFrom(res);
    if (!(res.headers.get("content-type") || "").includes("text/event-stream")) {
      throw new ApiError("The server sent an unexpected response.");
    }

    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;

      let boundary;
      while ((boundary = buffer.search(/\r?\n\r?\n/)) !== -1) {
        const rawEvent = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary).replace(/^\r?\n\r?\n/, "");
        const event = parseServerEvent(rawEvent);
        if (!event) continue;
        if (event.type === "error") {
          throw new ApiError(event.data?.error || "The reply was interrupted. Please try again.");
        }
        onEvent(event.type, event.data);
        if (event.type === "done") return;
      }
    }
    throw new ApiError("The connection was interrupted before the reply finished.");
  }

  function parseServerEvent(raw) {
    let type = "message";
    const dataLines = [];
    for (const line of raw.split(/\r?\n/)) {
      if (line.startsWith("event:")) type = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
    }
    if (!dataLines.length) return null;
    try {
      return { type, data: JSON.parse(dataLines.join("\n")) };
    } catch {
      return null;
    }
  }

  async function checkHealth() {
    setStatus("connecting", "Connecting…");
    try {
      const res = await fetch(CONFIG.apiBase + CONFIG.healthPath, { signal: AbortSignal.timeout(5000) });
      // 404 means the server is up but has no health route: still reachable.
      if (res.ok || res.status === 404) setStatus("online", "Online");
      else setStatus("offline", "Server error");
    } catch {
      setStatus("offline", "Offline");
    }
  }

  function setStatus(state, text) {
    els.status.dataset.state = state;
    els.statusText.textContent = text;
  }

  // ------------------------------------------------------------------ Markdown
  /** Loads the Markdown, sanitizer and highlighting libraries. Falls back to plain text. */
  async function loadMarkdown() {
    try {
      const [{ marked }, { default: DOMPurify }, { default: hljs }] = await Promise.all([
        import(`${VENDOR}/marked/marked.esm.js`),
        import(`${VENDOR}/dompurify/purify.es.mjs`),
        import(`${VENDOR}/highlight/es/core.min.js`),
      ]);

      await Promise.allSettled(CODE_LANGUAGES.map(async (lang) => {
        const mod = await import(`${VENDOR}/highlight/es/languages/${lang}.min.js`);
        hljs.registerLanguage(lang, mod.default);
      }));

      // Every link opens in a new tab and can't control this page.
      DOMPurify.addHook("afterSanitizeAttributes", (node) => {
        if (node.tagName === "A") {
          node.setAttribute("target", "_blank");
          node.setAttribute("rel", "noopener noreferrer");
        }
      });

      markdown = { marked, DOMPurify, hljs };
      rerenderBotMessages();
    } catch (err) {
      console.warn("Formatting libraries unavailable; showing replies as plain text.", err);
    }
  }

  /** Renders a bot reply. `final` is false while the reply is still streaming. */
  function renderReply(container, text, final) {
    if (!markdown) {
      renderPlainText(container, text);
      return;
    }

    const html = markdown.marked.parse(text, { gfm: true, breaks: true });
    const fragment = markdown.DOMPurify.sanitize(html, {
      RETURN_DOM_FRAGMENT: true,
      ADD_ATTR: ["target"],
    });

    fragment.querySelectorAll("table").forEach((table) => {
      const wrap = document.createElement("div");
      wrap.className = "table-wrap";
      table.replaceWith(wrap);
      wrap.appendChild(table);
    });

    fragment.querySelectorAll("pre > code").forEach((code) => decorateCodeBlock(code, final));

    container.classList.add("md");
    container.replaceChildren(fragment);
  }

  function decorateCodeBlock(code, final) {
    const lang = (code.className.match(/language-([\w+#-]+)/) || [])[1] || "";
    // Highlight once the block is complete; while streaming it is still changing.
    if (final && lang && markdown.hljs.getLanguage(lang)) {
      markdown.hljs.highlightElement(code);
    }

    const pre = code.parentElement;
    const block = document.createElement("div");
    block.className = "code-block";

    const header = document.createElement("div");
    header.className = "code-header";
    const label = document.createElement("span");
    label.textContent = lang || "code";
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "code-copy";
    copy.title = "Copy code";
    copy.setAttribute("aria-label", "Copy code");
    copy.append(makeIcon("copy"));
    header.append(label, copy);

    pre.replaceWith(block);
    block.append(header, pre);
  }

  /** Plain-text fallback: paragraphs plus ```code blocks```, built without innerHTML. */
  function renderPlainText(container, text) {
    container.classList.remove("md");
    container.replaceChildren();
    const parts = text.split(/```(?:[\w+-]*)\n?([\s\S]*?)(?:```|$)/g);
    parts.forEach((part, i) => {
      if (i % 2 === 1) {
        const pre = document.createElement("pre");
        const code = document.createElement("code");
        code.textContent = part.replace(/\n$/, "");
        pre.appendChild(code);
        container.appendChild(pre);
        return;
      }
      part.split(/\n{2,}/).forEach((para) => {
        if (!para.trim()) return;
        const p = document.createElement("p");
        p.textContent = para.trim();
        container.appendChild(p);
      });
    });
  }

  function rerenderBotMessages() {
    els.messages.querySelectorAll(".message.bot").forEach((li) => {
      if (!messageText.has(li)) return;
      const streaming = li.classList.contains("streaming");
      renderReply(li.querySelector(".bubble"), messageText.get(li), !streaming);
    });
  }

  // ------------------------------------------------------------------ Rendering
  function formatTime(ts) {
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function createMessageEl(kind) {
    const li = els.template.content.firstElementChild.cloneNode(true);
    li.classList.add(kind);
    return li;
  }

  function typingDots() {
    const typing = document.createElement("div");
    typing.className = "typing";
    typing.setAttribute("aria-label", "Assistant is typing");
    typing.append(...Array.from({ length: 3 }, () => document.createElement("span")));
    return typing;
  }

  /** Fills a bot <li> with a finished reply: formatted text, time, Stopped label, Copy. */
  function fillBotMessage(li, { content, time, stopped }) {
    messageText.set(li, content);
    renderReply(li.querySelector(".bubble"), content, true);

    const meta = li.querySelector(".meta");
    meta.hidden = false;
    meta.replaceChildren(formatTime(time));
    if (stopped) {
      const tag = document.createElement("span");
      tag.className = "stopped-tag";
      tag.textContent = "Stopped";
      meta.appendChild(tag);
    }
    meta.appendChild(makeCopyButton(content));
    // CSS shows Regenerate only on the last message in the chat.
    meta.appendChild(makeActionButton("regen-btn", "Get a different answer"));
  }

  function makeIcon(name) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.classList.add("action-icon");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");

    const paths = {
      edit: [
        ["path", { d: "M4 20h4l11-11-4-4L4 16v4z" }],
        ["path", { d: "M13.5 6.5l4 4" }],
      ],
      regenerate: [
        ["path", { d: "M20 11a8 8 0 1 0-2.34 5.66" }],
        ["path", { d: "M20 5v6h-6" }],
      ],
      copy: [
        ["rect", { x: "8", y: "8", width: "11", height: "11", rx: "2" }],
        ["path", { d: "M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" }],
      ],
    };

    for (const [tagName, attributes] of paths[name] || []) {
      const element = document.createElementNS("http://www.w3.org/2000/svg", tagName);
      for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
      if (tagName === "path") {
        element.setAttribute("fill", "none");
        element.setAttribute("stroke", "currentColor");
        element.setAttribute("stroke-width", "2");
        element.setAttribute("stroke-linecap", "round");
        element.setAttribute("stroke-linejoin", "round");
      } else {
        element.setAttribute("fill", "none");
        element.setAttribute("stroke", "currentColor");
        element.setAttribute("stroke-width", "2");
      }
      svg.appendChild(element);
    }
    return svg;
  }

  /** A small icon button handled by the delegated click listener on #messages. */
  function makeActionButton(className, title) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `link-btn msg-action ${className}`;
    btn.title = title;
    btn.setAttribute("aria-label", title);
    const iconName = className === "edit-btn" ? "edit" : "regenerate";
    btn.append(makeIcon(iconName));
    return btn;
  }

  function appendMessage(msg) {
    const li = createMessageEl(msg.role === "user" ? "user" : "bot");
    messageData.set(li, msg);
    if (msg.role === "user") {
      li.querySelector(".bubble").textContent = msg.content;
      li.querySelector(".meta").replaceChildren(
        formatTime(msg.time),
        makeActionButton("edit-btn", "Edit this message and send it again"),
      );
    } else {
      fillBotMessage(li, msg);
    }
    els.messages.appendChild(li);
    updateEmptyState();
    return li;
  }

  /** A bot message that fills in while the reply streams. */
  function createStreamingMessage() {
    const li = createMessageEl("bot");
    li.classList.add("streaming");
    li.querySelector(".meta").hidden = true;
    const bubble = li.querySelector(".bubble");
    bubble.appendChild(typingDots());
    els.messages.setAttribute("aria-busy", "true");
    els.messages.appendChild(li);
    updateEmptyState();
    scrollToBottom();

    let latest = "";
    let scheduled = false;
    let frame = 0;
    let timer = 0;

    const cancelRedraw = () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      scheduled = false;
    };
    const redraw = () => {
      cancelRedraw();
      const stick = isNearBottom();
      renderReply(bubble, latest, false);
      if (stick) scrollToBottom();
    };
    const done = () => {
      cancelRedraw();
      li.classList.remove("streaming");
      els.messages.removeAttribute("aria-busy");
    };

    return {
      /**
       * Called for every new piece. Redraws on the next screen frame, or after 100ms
       * if frames are paused (background tab), whichever comes first.
       */
      update(text) {
        latest = text;
        messageText.set(li, text);
        if (scheduled) return;
        scheduled = true;
        frame = requestAnimationFrame(redraw);
        timer = setTimeout(redraw, 100);
      },
      finish(msg) {
        done();
        messageData.set(li, msg);
        const stick = isNearBottom();
        fillBotMessage(li, msg);
        if (stick) scrollToBottom();
      },
      /** Keeps the partial reply and adds an error note with Retry below it. */
      fail(text, errorMessage, onRetry) {
        done();
        renderReply(bubble, text, true);
        li.classList.add("partial");
        const note = document.createElement("div");
        note.className = "inline-error";
        note.setAttribute("role", "alert");
        note.textContent = errorMessage + " ";
        note.appendChild(makeRetryButton(li, onRetry));
        li.querySelector(".bubble-wrap").appendChild(note);
        scrollToBottom();
      },
      remove() {
        done();
        li.remove();
        updateEmptyState();
      },
    };
  }

  function makeCopyButton(text) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "link-btn";
    btn.setAttribute("aria-label", "Copy assistant reply");
    btn.title = "Copy assistant reply";
    btn.append(makeIcon("copy"));
    btn.addEventListener("click", () => copyText(text, btn));
    return btn;
  }

  function makeRetryButton(li, onRetry) {
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "link-btn";
    retry.textContent = "Retry";
    retry.addEventListener("click", () => {
      if (pending) return;
      li.remove();
      onRetry();
    });
    return retry;
  }

  async function copyText(text, btn) {
    const original = btn.title || "Copy";
    try {
      await navigator.clipboard.writeText(text);
      btn.title = "Copied";
      btn.setAttribute("aria-label", "Copied");
    } catch {
      btn.title = "Copy failed";
      btn.setAttribute("aria-label", "Copy failed");
    }
    setTimeout(() => {
      btn.title = original;
      btn.setAttribute("aria-label", original);
    }, 1500);
  }

  function appendError(message, onRetry) {
    const li = createMessageEl("bot");
    li.classList.add("error");
    li.setAttribute("role", "alert");
    li.querySelector(".bubble").textContent = message;
    li.querySelector(".meta").appendChild(makeRetryButton(li, onRetry));
    els.messages.appendChild(li);
    scrollToBottom();
  }

  function renderAll() {
    els.messages.replaceChildren();
    conversation.forEach(appendMessage);
    updateEmptyState();
    scrollToBottom();
  }

  function updateEmptyState() {
    els.emptyState.hidden = els.messages.children.length > 0;
  }

  function isNearBottom() {
    return els.chat.scrollHeight - els.chat.scrollTop - els.chat.clientHeight < 80;
  }

  function scrollToBottom() {
    els.chat.scrollTo({ top: els.chat.scrollHeight, behavior: "instant" });
  }

  // ------------------------------------------------------------------ Input
  function autoResize() {
    els.input.style.height = "auto";
    els.input.style.height = `${Math.min(els.input.scrollHeight, 200)}px`;
  }

  function updateSendButton() {
    els.sendBtn.disabled = Boolean(pending) || !els.input.value.trim();
  }

  function setBusy(busy) {
    els.sendBtn.hidden = busy;
    els.stopBtn.hidden = !busy;
    els.newChatBtn.disabled = busy;
    els.messages.classList.toggle("busy", busy); // hides Edit and Regenerate
    els.app.classList.toggle("busy", busy);      // locks the chat list: the reply belongs to this chat
    updateSendButton();
  }

  // ------------------------------------------------------------------ Flow
  async function submitMessage(text, { editFrom } = {}) {
    const content = text.trim().slice(0, CONFIG.maxLength);
    if (!content || pending) return;

    const userMsg = { role: "user", content, time: Date.now() };
    conversation.push(userMsg);
    appendMessage(userMsg);
    scrollToBottom();

    els.input.value = "";
    autoResize();
    await requestReply(userMsg, { content, editFrom });
  }

  /**
   * Gets a reply from the server and shows it while it streams.
   * With `send` ({ content, editFrom? }) the server first saves that user message;
   * with `send` = null it answers the chat's last user message again (Regenerate and Retry).
   * The server saves everything itself: the browser only keeps a copy to display.
   */
  async function requestReply(userMsg, send) {
    const controller = new AbortController();
    let idleTimer;
    const resetIdleTimer = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => controller.abort("timeout"), CONFIG.idleTimeoutMs);
    };

    resetIdleTimer();
    pending = { controller };
    setBusy(true);

    const view = createStreamingMessage();
    // Once the server has saved the user message (it has an id), Retry only asks for a new reply.
    const retry = () => requestReply(userMsg, userMsg.id === undefined ? send : null);
    let text = "";
    let saved = null;

    try {
      // A new chat is created on the server when its first message is sent.
      if (!activeChatId) {
        const { chat } = await api("POST", CONFIG.chatsPath, undefined, controller.signal);
        chats.unshift(chat);
        setActiveChat(chat.id);
      }

      const path = chatPath(activeChatId, send ? "/messages" : "/reply");
      await streamEvents(path, send ?? undefined, controller.signal, (type, data) => {
        resetIdleTimer();
        if (type === "user") {
          Object.assign(userMsg, data.message); // now it has the id that Edit needs
        } else if (type === "done") {
          saved = data.message;
        } else if (typeof data?.delta === "string") {
          text += data.delta;
          view.update(text);
        }
      });

      if (!saved) throw new ApiError("The server sent an empty response.");
      conversation.push(saved);
      view.finish(saved);
      setStatus("online", "Online");
    } catch (err) {
      const timedOut = controller.signal.reason === "timeout";
      const userStopped = controller.signal.aborted && !timedOut;

      if (userStopped && text.trim()) {
        // Keep what arrived before Stop. The server saves the same text, marked as stopped.
        const botMsg = { role: "assistant", content: text, time: Date.now(), stopped: true };
        conversation.push(botMsg);
        view.finish(botMsg);
      } else if (userStopped) {
        view.remove();
        appendError("Stopped.", retry);
      } else {
        const message = timedOut
          ? "The server took too long to respond."
          : err instanceof ApiError ? err.message : "Something went wrong. Please try again.";
        if (err instanceof ApiError && err.offline) setStatus("offline", "Offline");
        if (!(err instanceof ApiError) && !timedOut) console.error(err);

        if (text.trim()) {
          view.fail(text, message, retry);
        } else {
          view.remove();
          appendError(message, retry);
        }
      }
    } finally {
      clearTimeout(idleTimer);
      pending = null;
      setBusy(false);
      els.input.focus();
      refreshChatList(); // new title, new order
    }
  }

  /** Drops the last reply and asks again for the same user message. */
  function regenerate(li) {
    if (pending) return;
    const reply = messageData.get(li);
    const question = conversation.at(-2);
    if (reply !== conversation.at(-1) || question?.role !== "user") return;

    conversation.pop();
    li.remove();
    requestReply(question, null);
  }

  /** Swaps a user message's bubble for a small form to change and resend it. */
  function startEdit(li) {
    if (pending || li.classList.contains("editing")) return;
    const msg = messageData.get(li);
    const index = conversation.indexOf(msg);
    if (index === -1) return;

    const form = document.createElement("form");
    form.className = "edit-form";

    const textarea = document.createElement("textarea");
    textarea.value = msg.content;
    textarea.maxLength = CONFIG.maxLength;
    textarea.setAttribute("aria-label", "Edit message");

    const actions = document.createElement("div");
    actions.className = "edit-actions";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "btn btn-ghost btn-sm";
    cancel.textContent = "Cancel";
    const send = document.createElement("button");
    send.type = "submit";
    send.className = "btn btn-primary btn-sm";
    send.textContent = "Send";
    actions.append(cancel, send);

    form.append(textarea);
    if (index < conversation.length - 1) {
      const note = document.createElement("p");
      note.className = "edit-note";
      note.textContent = "Sending replaces everything after this message.";
      form.append(note);
    }
    form.append(actions);

    const resize = () => {
      textarea.style.height = "auto";
      textarea.style.height = `${Math.min(textarea.scrollHeight, 300)}px`;
    };
    const close = () => {
      form.remove();
      li.classList.remove("editing");
    };

    textarea.addEventListener("input", () => {
      resize();
      send.disabled = !textarea.value.trim();
    });
    textarea.addEventListener("keydown", (e) => {
      if (e.key === "Escape") close();
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        form.requestSubmit();
      }
    });
    cancel.addEventListener("click", close);
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const text = textarea.value.trim();
      if (!text || pending) return;
      // Show the conversation cut back to before this message; the server does the same
      // when it receives editFrom (the id of the message being replaced).
      conversation = conversation.slice(0, index);
      renderAll();
      submitMessage(text, { editFrom: msg.id });
    });

    li.classList.add("editing");
    li.querySelector(".bubble-wrap").appendChild(form);
    resize();
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  }

  // ------------------------------------------------------------------ Chat history
  let chatsLoaded = false;
  let openTicket = 0; // ignores a slow response if another chat was opened meanwhile

  const chatTitle = (chat) => chat.title || "New chat";

  function setActiveChat(id) {
    activeChatId = id;
    storageSet(CONFIG.activeChatKey, id);
    renderChatList();
  }

  async function refreshChatList() {
    try {
      ({ chats } = await api("GET", CONFIG.chatsPath));
      chatsError = "";
    } catch (err) {
      chatsError = err instanceof ApiError ? err.message : "Couldn't load your chats.";
    }
    chatsLoaded = true;
    renderChatList();
  }

  async function openChat(id) {
    if (pending) return;
    closeSidebar();
    if (id === activeChatId) return;

    const ticket = ++openTicket;
    try {
      const { chat } = await api("GET", chatPath(id));
      if (ticket !== openTicket || pending) return;
      conversation = chat.messages;
      setActiveChat(chat.id);
      renderAll();
      els.input.focus();
    } catch (err) {
      if (ticket !== openTicket) return;
      alert(err instanceof ApiError ? err.message : "Couldn't open that chat.");
      refreshChatList(); // it may have been deleted in another tab
    }
  }

  function newChat() {
    if (pending) return;
    closeSidebar();
    openTicket++;
    conversation = [];
    setActiveChat(null);
    renderAll();
    els.input.focus();
  }

  async function deleteChat(id) {
    const chat = chats.find((c) => c.id === id);
    if (pending || !chat) return;
    if (!confirm(`Delete "${chatTitle(chat)}"? This can't be undone.`)) return;

    try {
      await api("DELETE", chatPath(id));
    } catch (err) {
      alert(err instanceof ApiError ? err.message : "Couldn't delete that chat.");
      return;
    }
    chats = chats.filter((c) => c.id !== id);
    if (id === activeChatId) newChat();
    else renderChatList();
  }

  /** Replaces a chat's title in the list with a text box. Enter or leaving the box saves; Esc cancels. */
  function startRename(li) {
    const chat = chats.find((c) => c.id === li.dataset.id);
    if (pending || !chat) return;

    const input = document.createElement("input");
    input.className = "chat-rename-input";
    input.value = chat.title || "";
    input.maxLength = 100;
    input.setAttribute("aria-label", "Chat title");

    let finished = false;
    const finish = async (save) => {
      if (finished) return;
      finished = true;
      const title = input.value.trim();
      if (save && title && title !== chat.title) {
        try {
          const { chat: updated } = await api("PATCH", chatPath(chat.id), { title });
          Object.assign(chat, updated);
        } catch (err) {
          alert(err instanceof ApiError ? err.message : "Couldn't rename that chat.");
        }
      }
      renderChatList();
    };

    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") finish(true);
      if (e.key === "Escape") {
        e.stopPropagation(); // don't also close the sidebar
        finish(false);
      }
    });
    input.addEventListener("blur", () => finish(true));

    li.replaceChildren(input);
    input.focus();
    input.select();
  }

  function dateGroup(time) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const startOfToday = today.getTime();
    const DAY = 86_400_000;
    if (time >= startOfToday) return "Today";
    if (time >= startOfToday - DAY) return "Yesterday";
    if (time >= startOfToday - 7 * DAY) return "Previous 7 days";
    return "Older";
  }

  function iconButton(className, label, path) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `chat-action ${className}`;
    btn.setAttribute("aria-label", label);
    btn.title = label;
    btn.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path d="${path}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>`;
    return btn;
  }

  function chatItem(chat) {
    const li = document.createElement("li");
    li.className = "chat-item";
    li.dataset.id = chat.id;

    const open = document.createElement("button");
    open.type = "button";
    open.className = "chat-open";
    open.textContent = chatTitle(chat); // textContent: titles come from user text, never HTML
    open.title = chatTitle(chat);
    if (chat.id === activeChatId) {
      li.classList.add("active");
      open.setAttribute("aria-current", "page");
    }

    li.append(
      open,
      iconButton("chat-rename", "Rename chat", "M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4"),
      iconButton("chat-delete", "Delete chat", "M5 7h14M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"),
    );
    return li;
  }

  function listNote(text) {
    const p = document.createElement("p");
    p.className = "chat-list-note";
    p.textContent = text;
    els.chatList.replaceChildren(p);
  }

  function renderChatList() {
    if (!chatsLoaded) return listNote("Loading chats…");
    if (chatsError) return listNote(chatsError);

    const query = els.chatSearch.value.trim().toLowerCase();
    const visible = chats.filter((c) => !query || chatTitle(c).toLowerCase().includes(query));
    if (!visible.length) {
      return listNote(query ? "No chats match your search." : "No chats yet. Send a message to start one.");
    }

    const fragment = document.createDocumentFragment();
    let group = null;
    let list = null;
    for (const chat of visible) {
      const label = dateGroup(chat.updatedAt);
      if (label !== group) {
        group = label;
        const heading = document.createElement("h2");
        heading.className = "chat-group";
        heading.textContent = label;
        list = document.createElement("ul");
        list.className = "chat-group-list";
        fragment.append(heading, list);
      }
      list.appendChild(chatItem(chat));
    }
    els.chatList.replaceChildren(fragment);
  }

  // Small screens: the sidebar slides in over the chat.
  function openSidebar() {
    els.app.classList.add("sidebar-open");
    els.backdrop.hidden = false;
    els.menuBtn.setAttribute("aria-expanded", "true");
  }

  function closeSidebar() {
    els.app.classList.remove("sidebar-open");
    els.backdrop.hidden = true;
    els.menuBtn.setAttribute("aria-expanded", "false");
  }

  // ------------------------------------------------------------------ Events
  els.form.addEventListener("submit", (e) => {
    e.preventDefault();
    submitMessage(els.input.value);
  });

  els.input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      els.form.requestSubmit();
    }
  });

  els.input.addEventListener("input", () => {
    autoResize();
    updateSendButton();
  });

  els.stopBtn.addEventListener("click", () => pending?.controller.abort());
  els.newChatBtn.addEventListener("click", newChat);

  els.suggestions.addEventListener("click", (e) => {
    const btn = e.target.closest(".suggestion");
    if (btn) submitMessage(btn.textContent);
  });

  // Buttons inside messages (code blocks are re-created while streaming, so delegate).
  els.messages.addEventListener("click", (e) => {
    const li = e.target.closest(".message");
    if (e.target.closest(".edit-btn")) return startEdit(li);
    if (e.target.closest(".regen-btn")) return regenerate(li);

    const btn = e.target.closest(".code-copy");
    if (!btn) return;
    const code = btn.closest(".code-block")?.querySelector("pre code");
    if (code) copyText(code.textContent, btn);
  });

  els.chatList.addEventListener("click", (e) => {
    const li = e.target.closest(".chat-item");
    if (!li) return;
    if (e.target.closest(".chat-open")) openChat(li.dataset.id);
    else if (e.target.closest(".chat-rename")) startRename(li);
    else if (e.target.closest(".chat-delete")) deleteChat(li.dataset.id);
  });

  els.chatSearch.addEventListener("input", renderChatList);
  els.menuBtn.addEventListener("click", openSidebar);
  els.backdrop.addEventListener("click", closeSidebar);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && els.app.classList.contains("sidebar-open")) closeSidebar();
  });

  // ------------------------------------------------------------------ Init
  renderAll();
  renderChatList();
  checkHealth();
  loadMarkdown();
  els.input.focus();

  (async () => {
    await importLegacyChat();
    await refreshChatList();
    const lastOpen = storageGet(CONFIG.activeChatKey);
    if (lastOpen && chats.some((c) => c.id === lastOpen)) await openChat(lastOpen);
  })();
})();
