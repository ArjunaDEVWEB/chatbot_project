/**
 * Chatbot frontend
 *
 * Backend API contract:
 *
 *   POST {API_BASE}/api/chat/stream          (preferred: reply appears as it is written)
 *     Request  JSON: { "message": "user text",
 *                      "history": [ { "role": "user" | "assistant", "content": "..." }, ... ] }
 *     Response text/event-stream:
 *       data: {"delta":"piece of text"}       repeated
 *       event: done   + data: {}              reply finished
 *       event: error  + data: {"error":"..."} failed after the reply started
 *     Errors before the reply starts: non-2xx status with JSON { "error": "..." }
 *
 *   POST {API_BASE}/api/chat                 (fallback, used if /stream returns 404 or 405)
 *     Same request. Response JSON: { "reply": "assistant text" }
 *
 *   GET {API_BASE}/api/health                (optional: drives the Online/Offline indicator)
 *
 *   GET {API_BASE}/vendor/...                (optional: Markdown + code highlighting libraries;
 *                                             without them replies are shown as plain text)
 *
 * API_BASE defaults to the same origin, which works when the backend serves this folder.
 * To use a backend on another origin, set window.CHATBOT_CONFIG = { apiBase: "http://..." }
 * in a <script> before this file. The backend must then allow that origin via CORS.
 */
(() => {
  "use strict";

  // ------------------------------------------------------------------ Config
  const userConfig = window.CHATBOT_CONFIG || {};
  const CONFIG = Object.freeze({
    apiBase: (userConfig.apiBase ??
      (location.protocol === "file:" ? "http://localhost:3000" : "")).replace(/\/+$/, ""),
    chatPath: userConfig.chatPath || "/api/chat",
    streamPath: userConfig.streamPath || "/api/chat/stream",
    healthPath: userConfig.healthPath || "/api/health",
    // Give up if no new text arrives for this long (the whole reply may take longer).
    idleTimeoutMs: userConfig.idleTimeoutMs || 60_000,
    maxHistory: userConfig.maxHistory || 20,
    maxLength: 4000,
    storageKey: "chatbot.conversation.v1",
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
    status: $("#status"),
    statusText: $("#status .status-text"),
    template: $("#message-template"),
  };

  // ------------------------------------------------------------------ State
  /** @type {{ role: "user" | "assistant", content: string, time: number, stopped?: boolean }[]} */
  let conversation = loadConversation();
  let pending = null;            // { controller } while waiting for a reply
  let streamingAvailable = true; // set to false if the backend has no /stream route
  let markdown = null;           // { marked, DOMPurify, hljs } once the libraries load
  const messageText = new WeakMap(); // bot <li> -> its raw reply text (for re-rendering)
  const messageData = new WeakMap(); // <li> -> its entry in `conversation` (for Edit and Regenerate)

  // ------------------------------------------------------------------ Storage
  function loadConversation() {
    try {
      const raw = localStorage.getItem(CONFIG.storageKey);
      const data = raw ? JSON.parse(raw) : [];
      return Array.isArray(data)
        ? data.filter((m) => m && typeof m.content === "string" &&
            (m.role === "user" || m.role === "assistant"))
        : [];
    } catch {
      return [];
    }
  }

  function saveConversation() {
    try {
      localStorage.setItem(CONFIG.storageKey, JSON.stringify(conversation));
    } catch {
      /* storage full or disabled: keep working in memory */
    }
  }

  // ------------------------------------------------------------------ API
  class ApiError extends Error {
    constructor(message, { offline = false } = {}) {
      super(message);
      this.offline = offline;
    }
  }

  async function post(path, body, signal, accept) {
    try {
      return await fetch(CONFIG.apiBase + path, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: accept },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (signal.aborted) throw err;
      throw new ApiError("Can't reach the server. Check that the backend is running.", { offline: true });
    }
  }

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

  function replyFrom(body) {
    const reply = typeof body === "string"
      ? body
      : body && (body.reply ?? body.message ?? body.response ?? body.content ?? body.text);
    if (typeof reply !== "string" || !reply.trim()) {
      throw new ApiError("The server sent an empty or unexpected response.");
    }
    return reply;
  }

  /** Whole reply at once (fallback). */
  async function fetchWholeReply(message, history, signal) {
    const res = await post(CONFIG.chatPath, { message, history }, signal, "application/json");
    if (!res.ok) throw await errorFrom(res);
    return replyFrom(await readBody(res));
  }

  /**
   * Streams the reply, calling onDelta(text) for each piece.
   * Returns false if the backend has no streaming route, so the caller can fall back.
   */
  async function streamReply(message, history, signal, onDelta) {
    const res = await post(CONFIG.streamPath, { message, history }, signal, "text/event-stream");
    if (res.status === 404 || res.status === 405) return false;
    if (!res.ok) throw await errorFrom(res);

    // A server or proxy that answered with plain JSON instead of a stream.
    if (!(res.headers.get("content-type") || "").includes("text/event-stream")) {
      onDelta(replyFrom(await readBody(res)));
      return true;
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
        if (event.type === "done") return true;
        if (event.type === "error") {
          throw new ApiError(event.data?.error || "The reply was interrupted. Please try again.");
        }
        if (typeof event.data?.delta === "string") onDelta(event.data.delta);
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

  async function fetchReply(message, history, signal, onDelta) {
    if (streamingAvailable) {
      if (await streamReply(message, history, signal, onDelta)) return;
      streamingAvailable = false; // older backend: use /api/chat from now on
    }
    onDelta(await fetchWholeReply(message, history, signal));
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
    copy.textContent = "Copy";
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
    meta.appendChild(makeActionButton("Regenerate", "regen-btn", "Get a different answer"));
  }

  /** A small text button handled by the delegated click listener on #messages. */
  function makeActionButton(label, className, title) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `link-btn msg-action ${className}`;
    btn.textContent = label;
    btn.title = title;
    return btn;
  }

  function appendMessage(msg) {
    const li = createMessageEl(msg.role === "user" ? "user" : "bot");
    messageData.set(li, msg);
    if (msg.role === "user") {
      li.querySelector(".bubble").textContent = msg.content;
      li.querySelector(".meta").replaceChildren(
        formatTime(msg.time),
        makeActionButton("Edit", "edit-btn", "Edit this message and send it again"),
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
    btn.textContent = "Copy";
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
    const original = btn.textContent;
    try {
      await navigator.clipboard.writeText(text);
      btn.textContent = "Copied";
    } catch {
      btn.textContent = "Copy failed";
    }
    setTimeout(() => (btn.textContent = original), 1500);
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
    updateSendButton();
  }

  // ------------------------------------------------------------------ Flow
  /** The messages before conversation[index], in the shape the API expects. */
  function historyBefore(index) {
    return conversation
      .slice(0, index)
      .slice(-CONFIG.maxHistory)
      .map(({ role, content }) => ({ role, content }));
  }

  async function submitMessage(text) {
    const message = text.trim().slice(0, CONFIG.maxLength);
    if (!message || pending) return;

    const history = historyBefore(conversation.length);

    const userMsg = { role: "user", content: message, time: Date.now() };
    conversation.push(userMsg);
    saveConversation();
    appendMessage(userMsg);
    scrollToBottom();

    els.input.value = "";
    autoResize();
    await requestReply(message, history);
  }

  async function requestReply(message, history) {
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
    const retry = () => requestReply(message, history);
    let text = "";

    try {
      await fetchReply(message, history, controller.signal, (delta) => {
        resetIdleTimer();
        text += delta;
        view.update(text);
      });

      if (!text.trim()) throw new ApiError("The server sent an empty response.");

      const botMsg = { role: "assistant", content: text, time: Date.now() };
      conversation.push(botMsg);
      saveConversation();
      view.finish(botMsg);
      setStatus("online", "Online");
    } catch (err) {
      const timedOut = controller.signal.reason === "timeout";
      const userStopped = controller.signal.aborted && !timedOut;

      if (userStopped && text.trim()) {
        // Keep what arrived before Stop.
        const botMsg = { role: "assistant", content: text, time: Date.now(), stopped: true };
        conversation.push(botMsg);
        saveConversation();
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
    }
  }

  /** Drops the last reply and asks again for the same user message. */
  function regenerate(li) {
    if (pending) return;
    const last = conversation.length - 1;
    const reply = messageData.get(li);
    const question = conversation[last - 1];
    if (reply !== conversation[last] || question?.role !== "user") return;

    conversation.pop();
    saveConversation();
    li.remove();
    requestReply(question.content, historyBefore(last - 1));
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
      // Cut the conversation back to before this message, then send the new text.
      conversation = conversation.slice(0, index);
      saveConversation();
      renderAll();
      submitMessage(text);
    });

    li.classList.add("editing");
    li.querySelector(".bubble-wrap").appendChild(form);
    resize();
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  }

  function newChat() {
    if (pending) return;
    if (conversation.length && !confirm("Start a new chat? The current conversation will be cleared.")) return;
    conversation = [];
    saveConversation();
    renderAll();
    els.input.focus();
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

  // ------------------------------------------------------------------ Init
  renderAll();
  checkHealth();
  loadMarkdown();
  els.input.focus();
})();
