(() => {
  const log = (...args) => console.log("[QBIT]", ...args);
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  // ── Tabla de proveedores ──────────────────────────────────────────────────
  // Cada dato es una LISTA de selectores. Se prueban en orden y se usa el primero que encuentre algo:
  // si un sitio cambia su diseño y el primero falla, el segundo o el tercero pueden salvar la situación.
  //   hosts   → sitios donde corre (si no coincide, el script no hace nada)
  //   editor  → cuadro donde se escribe el mensaje
  //   reply   → cada mensaje de la IA        content → la parte con el texto dentro del mensaje
  //   send    → botón de enviar              stop    → botón de parar (solo si es seguro y específico)
  //   arrange → ordena la lista de respuestas (para que la última quede al final)
  const PROVIDERS = {
    "ChatGPT": {
      hosts: ["chatgpt.com", "chat.openai.com"],
      // ChatGPT cambió su composer: ahora puede ser Lexical/ProseMirror y sus
      // turnos usan data-conversation-role en algunas versiones.
      editor: [
        'form[data-chatgpt-composer] [data-composer-markdown][contenteditable="true"][role="textbox"]',
        '[data-testid="prompt-textarea"]',
        '[contenteditable="true"][data-lexical-editor="true"]',
        'form [contenteditable="true"][role="textbox"]',
        '#prompt-textarea',
        'div.ProseMirror[contenteditable="true"]',
        'textarea[name="prompt-textarea"]'
      ],
      reply: ['[data-message-author-role="assistant"]', '[data-conversation-role="assistant"]', '[data-turn="assistant"]'],
      content: ['[data-markdown-text-style="assistant-message"]', '.markdown', '[class*="markdown"]'],
      send: [
        'form[data-chatgpt-composer] button[type="submit"][aria-label="Enviar"]',
        'form[data-chatgpt-composer] button[type="submit"]',
        'button[data-testid="send-button"]',
        '#composer-submit-button',
        'form button[type="submit"]',
        'button[aria-label*="Send prompt" i]',
        'button[aria-label*="Send" i]',
        'button[aria-label*="Enviar" i]'
      ],
      stop: ['button[data-testid="stop-button"]', 'button[aria-label*="Stop streaming" i]', 'button[aria-label*="Stop generating" i]', 'button[aria-label*="Detener" i]']
    },
    "Arena.ai": {
      hosts: ["arena.ai"],
      editor: ["form textarea"],
      reply: ["ol.flex-col-reverse > div .prose"],
      send: ['button[aria-label*="Send message"]', 'button[aria-label*="Enviar"]'],
      stop: [],
      arrange: nodes => nodes.filter(node => !node.closest(".justify-end")).reverse()
    },
    "Gemini": {
      hosts: ["gemini.google.com"],
      editor: ['rich-textarea [contenteditable="true"]', '[contenteditable="true"].ql-editor'],
      reply: ["model-response message-content", "model-response .model-response-text"],
      send: ['button[aria-label*="Send"]', 'button[aria-label*="Enviar"]'],
      stop: []
    },
    "Claude": {
      hosts: ["claude.ai"],
      editor: ['[contenteditable="true"].ProseMirror', 'div[contenteditable="true"][role="textbox"]'],
      reply: ['.font-claude-response', '.font-claude-message', '[data-is-streaming] .standard-markdown', '[data-is-streaming]'],
      send: ['button[aria-label*="Send"]', 'button[aria-label*="send"]', 'button[aria-label*="Enviar"]', 'button[aria-label*="enviar"]'],
      stop: []
    },
    "DeepSeek": {
      hosts: ["chat.deepseek.com"],
      editor: ["textarea"],
      reply: ['[data-message="assistant"]', ".ds-markdown"],
      send: ['button[aria-label*="Send"]', 'button[aria-label*="Enviar"]', 'button[aria-label*="发送"]', 'div[role="button"].ds-button--primary'],
      stop: []
    },
    "Qwen": {
      hosts: ["chat.qwen.ai"],
      editor: ["textarea.message-input-textarea", "textarea"],
      reply: [".message-content-container .markdown-body", ".qwen-chat-message-assistant .markdown-body"],
      send: [".chat-prompt-send-button", 'button[aria-label*="Send"]'],
      stop: []
    },
    "Meta AI": {
      hosts: ["meta.ai"],
      editor: ["textarea"],
      reply: ['[data-testid*="assistant"]', '[data-message-author-role="assistant"]'],
      send: ['button[aria-label*="Send"]', 'button[aria-label*="Enviar"]'],
      stop: []
    }
  };
  // Botones de parar genéricos (por texto). Se ignoran si están en menús, cabeceras o diálogos.
  const LOOSE_STOP = ['button[aria-label*="Stop"]', 'button[aria-label*="stop"]', 'button[aria-label*="Detener"]', 'button[aria-label*="detener"]', 'button[aria-label*="停止"]'];

  const provider = Object.keys(PROVIDERS).find(name =>
    PROVIDERS[name].hosts.some(h => location.hostname === h || location.hostname.endsWith("." + h)));
  if (!provider) { log("Sitio no reconocido, no hago nada:", location.hostname); return; }
  const cfg = PROVIDERS[provider];

  // ── Buscar elementos ──────────────────────────────────────────────────────
  const isVisible = el => !!(el && el.getClientRects().length);
  const warned = new Set();
  function queryAll(selector, root = document) {
    try { return [...root.querySelectorAll(selector)]; } catch { return []; }
  }
  function noteFallback(kind, index, selector) {
    if (index > 0 && !warned.has(kind)) { warned.add(kind); log(`${provider}: el selector principal de "${kind}" no encontró nada; uso el de respaldo #${index + 1}:`, selector); }
  }
  // Primer selector de la lista que encuentre algo.
  function findAll(kind) {
    const list = cfg[kind] || [];
    for (let i = 0; i < list.length; i++) {
      const found = queryAll(list[i]);
      if (found.length) { noteFallback(kind, i, list[i]); return found; }
    }
    return [];
  }
  // Todo lo que coincida con cualquier selector de la lista, sin repetidos.
  function findEvery(kind) {
    return [...new Set((cfg[kind] || []).flatMap(selector => queryAll(selector)))];
  }
  // Primer elemento VISIBLE de la lista (evita agarrar cajas ocultas).
  function findFirstVisible(kind) {
    const list = cfg[kind] || [];
    for (let i = 0; i < list.length; i++) {
      const found = queryAll(list[i]).find(isVisible);
      if (found) { noteFallback(kind, i, list[i]); return found; }
    }
    return null;
  }

  function getReplies() {
    // No usar solo el primer selector que encuentre coincidencias: ChatGPT puede
    // hacer coincidir ese selector con la etiqueta accesible "ChatGPT dijo:"
    // mientras que el contenido real aparece en otro contenedor del mismo turno.
    let nodes = findEvery("reply").filter(node =>
      !node.closest('[data-testid="user-message"], [data-message-author-role="user"], [data-conversation-role="user"]')
    );
    const labelOnly = /^(?:chatgpt|assistant|asistente)\s+(?:dijo|said)\s*:?$/i;
    nodes = nodes.filter(node => !labelOnly.test((node.innerText || node.textContent || "").replace(/\s+/g, " ").trim()));
    // Si varios selectores coinciden con el mismo turno, conservar el contenedor exterior.
    nodes = nodes.filter(node => !nodes.some(other => other !== node && other.contains(node)));
    // findEvery agrupa por selector; recuperar el orden real del documento.
    nodes.sort((a, b) => {
      if (a === b) return 0;
      const relation = a.compareDocumentPosition(b);
      return relation & Node.DOCUMENT_POSITION_FOLLOWING ? -1 :
        relation & Node.DOCUMENT_POSITION_PRECEDING ? 1 : 0;
    });
    return cfg.arrange ? cfg.arrange(nodes) : nodes;
  }
  // La parte del mensaje que tiene el texto (ej.: el bloque .markdown de ChatGPT).
  function contentOf(node) {
    if (!node) return node;
    // Algunos cambios de interfaz agregan encabezados accesibles como "ChatGPT dijo:"
    // antes del contenido real. Elegimos el bloque visible con más texto, no el primer
    // selector que coincida aunque solo contenga una etiqueta.
    const candidates = [];
    for (const selector of cfg.content || []) {
      try {
        for (const inner of node.querySelectorAll(selector)) {
          if (!inner.closest("button, nav, header, [role=toolbar]")) {
            const text = (inner.innerText || inner.textContent || "").trim();
            if (text) candidates.push({ inner, length: text.length });
          }
        }
      } catch {}
    }
    candidates.sort((a, b) => b.length - a.length);
    return candidates[0]?.inner || node;
  }
  const textOf = node => (node?.innerText || node?.textContent || "").trim();
  function replyText() { return textOf(contentOf(getReplies().at(-1))); }

  // ── Diagnóstico ───────────────────────────────────────────────────────────
  // Cuenta cuántos elementos encuentra cada selector. Si algo da 0, ahí se rompió el sitio.
  function diagnose() {
    const rows = {};
    for (const kind of ["editor", "reply", "send", "stop"]) {
      const list = cfg[kind] || [];
      const hits = list.map(selector => queryAll(selector).length);
      rows[kind] = { selectores: list.length, funciona: hits.findIndex(n => n > 0) + 1 || "ninguno", coincidencias: hits.join(" / ") || "-" };
    }
    return { provider, host: location.hostname, rows };
  }
  function diagSummary() {
    const { rows } = diagnose();
    return Object.entries(rows).map(([kind, row]) => `${kind}=${row.funciona}`).join(", ");
  }

  // ── Escribir el mensaje ───────────────────────────────────────────────────
  // Sin focus(): en una pestaña inactiva puede traer el chat de IA al frente.
  const emptyParagraph = () => { const p = document.createElement("p"); p.append(document.createElement("br")); return p; };
  function writeParagraphs(editor, text) {
    // Un <p> por línea: así se conservan los saltos de línea (textContent los pierde).
    const paragraphs = String(text).split("\n").map(line => {
      if (!line) return emptyParagraph();
      const p = document.createElement("p");
      p.textContent = line;
      return p;
    });
    editor.replaceChildren(...paragraphs);
    editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: String(text) }));
  }
  function writePaste(editor, text) {
    // Plan B: simular un pegado. Los editores tipo ProseMirror lo entienden sin necesitar foco.
    editor.replaceChildren(emptyParagraph());
    const data = new DataTransfer();
    data.setData("text/plain", String(text));
    editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }
  function tryContentEditableInsert(editor, text) {
    const value = String(text);
    try {
      if (provider === "ChatGPT") editor.focus();
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editor);
      selection?.removeAllRanges();
      selection?.addRange(range);
      document.execCommand("delete", false);
      const inserted = document.execCommand("insertText", false, value);
      editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
      return !!inserted && editorText(editor) === value.trim();
    } catch (error) {
      log("No se pudo insertar con execCommand:", error);
      return false;
    }
  }
  function setEditor(editor, text) {
    const value = String(text);
    if (editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement) {
      const proto = editor instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (!setter) throw new Error("No pude escribir en el cuadro de mensaje.");
      setter.call(editor, value);
      editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
      editor.dispatchEvent(new Event("change", { bubbles: true }));
      if (editorText(editor) !== value.trim()) throw new Error("El cuadro de mensaje no confirmó el texto.");
      return;
    }
    if (!editor.isContentEditable) throw new Error("El editor de " + provider + " no es editable.");
    // Se conserva el método especial de ChatGPT y se aplica la misma inserción
    // compatible a los demás editores controlados (Gemini, Claude y Meta AI).
    if (tryContentEditableInsert(editor, value)) return;
    log(provider + ": execCommand no confirmó el texto; pruebo pegado y evento input.");
    try { writePaste(editor, value); } catch (error) { log("El pegado alternativo falló:", error); }
    if (editorText(editor) === value.trim()) return;
    writeParagraphs(editor, value);
    if (editorText(editor) !== value.trim()) {
      throw new Error("No pude confirmar que " + provider + " haya aceptado el texto en su editor.");
    }
  }

  // ── Respuesta completa ────────────────────────────────────────────────────
  // Convierte el HTML de la respuesta en texto tipo Markdown: párrafos, listas,
  // títulos, tablas y bloques de código con ```lenguaje … ```.
  const SKIP = new Set(["BUTTON", "SVG", "STYLE", "SCRIPT", "NOSCRIPT", "TEXTAREA", "INPUT", "SELECT"]);
  const BLOCK = new Set(["P", "DIV", "SECTION", "ARTICLE", "BLOCKQUOTE", "TABLE", "UL", "OL", "HR", "FIGURE"]);

  function codeLanguage(pre) {
    const code = pre.querySelector("code") || pre;
    const fromClass = [...code.classList, ...pre.classList].join(" ").match(/(?:language|lang)-([\w#+.-]+)/i);
    if (fromClass) return fromClass[1].toLowerCase();
    const attr = pre.getAttribute("data-language") || code.getAttribute("data-language");
    return attr ? attr.toLowerCase() : "";
  }

  function codeText(pre) {
    // Algunos sitios (ChatGPT) dibujan el código con un editor: una línea por div.
    const lines = pre.querySelectorAll(".cm-line");
    if (lines.length) return [...lines].map(l => l.textContent).join("\n");
    const code = pre.querySelector("code") || pre;
    return (code.innerText || code.textContent || "").replace(/\n$/, "");
  }

  // Si el sitio tiene botón "Copiar" en el bloque, lo usamos: devuelve el código
  // entero aunque la página no lo muestre completo. Si falla, usamos lo que se ve.
  async function codeViaCopyButton(pre) {
    const scope = pre.closest("pre")?.parentElement || pre.parentElement || pre;
    const button = [...scope.querySelectorAll("button")].find(b => /cop/i.test((b.getAttribute("aria-label") || "") + " " + (b.innerText || "")));
    if (!button || !navigator.clipboard?.readText) return null;
    try {
      button.click();
      await sleep(200);
      const copied = await navigator.clipboard.readText();
      return copied && copied.trim() ? copied.replace(/\n$/, "") : null;
    } catch { return null; }
  }

  async function domToText(root) {
    const out = [];
    const nl = (n = 1) => out.push("\n".repeat(n));
    async function walk(node, listDepth = 0) {
      if (node.nodeType === Node.TEXT_NODE) { out.push(node.textContent); return; }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const tag = node.tagName.toUpperCase();
      if (SKIP.has(tag) || node.getAttribute("aria-hidden") === "true" && !node.querySelector("pre, code")) return;
      if (tag === "PRE") {
        const visible = codeText(node);
        const looksCut = node.querySelector(".cm-line") && visible.length > 1500;
        const full = looksCut ? (await codeViaCopyButton(node)) : null;
        nl(2); out.push("```" + codeLanguage(node) + "\n" + (full || visible) + "\n```"); nl(2);
        return;
      }
      if (tag === "BR") { nl(); return; }
      if (tag === "CODE") { out.push("`" + node.textContent + "`"); return; }
      if (/^H[1-6]$/.test(tag)) { nl(2); out.push("#".repeat(Number(tag[1])) + " "); for (const c of node.childNodes) await walk(c, listDepth); nl(2); return; }
      if (tag === "LI") {
        const parent = node.parentElement;
        const ordered = parent?.tagName === "OL";
        const index = ordered ? [...parent.children].indexOf(node) + Number(parent.getAttribute("start") || 1) : 0;
        nl(); out.push("  ".repeat(Math.max(0, listDepth - 1)) + (ordered ? index + ". " : "- "));
        for (const c of node.childNodes) await walk(c, listDepth);
        return;
      }
      if (tag === "UL" || tag === "OL") { nl(); for (const c of node.childNodes) await walk(c, listDepth + 1); nl(2); return; }
      if (tag === "TR") { nl(); out.push("| " + [...node.children].map(td => td.innerText.trim()).join(" | ") + " |"); return; }
      if (tag === "HR") { nl(2); out.push("---"); nl(2); return; }
      const block = BLOCK.has(tag);
      if (block) nl(tag === "P" ? 2 : 1);
      for (const c of node.childNodes) await walk(c, listDepth);
      if (block) nl(tag === "P" ? 2 : 1);
    }
    await walk(root);
    return out.join("")
      .replace(/[ \t]+\n/g, "\n")
      // Encabezados que algunos sitios ponen arriba de cada bloque (Gemini: "Fragmento de código").
      .replace(/^(?:Fragmento de código|Code snippet|Copiar código|Copy code)\s*$/gim, "")
      .replace(/\n{3,}/g, "\n\n").trim();
  }

  async function fullAnswer(content) {
    if (!content) return "";
    try { return await domToText(content); }
    catch (error) { log("No pude armar la respuesta completa, uso el texto simple:", error); return (content.innerText || "").trim(); }
  }
  function isGenerating() {
    if (document.querySelector('[data-is-streaming="true"]')) return true;
    if ((cfg.stop || []).some(selector => queryAll(selector).some(isVisible))) return true;
    return LOOSE_STOP.some(selector => queryAll(selector).some(button =>
      isVisible(button) && !button.closest('nav, header, aside, [role="dialog"], [role="menu"]')));
  }
  function editorText(editor) {
    return (editor.value ?? editor.innerText ?? "").trim();
  }
  // Consideramos "enviado" si el cuadro se vació, apareció una burbuja nueva o la IA empezó a generar.
  const CHATGPT_SEND_SELECTOR = [
    'button[data-testid="send-button"]',
    '#composer-submit-button',
    'button[type="submit"][aria-label="Enviar"]',
    'button[type="submit"][aria-label="Send"]',
    'button[type="submit"]'
  ].join(",");

  function findSendButton(editor) {
    let candidates = [];
    if (provider === "ChatGPT" && editor) {
      const form = editor.closest("form");
      if (form) {
        // Analizamos únicamente controles del formulario que contiene el editor.
        // Así no confundimos enviar con botones de voz, adjuntos o controles externos.
        candidates = [...form.querySelectorAll(CHATGPT_SEND_SELECTOR)];
      }
    }
    if (!candidates.length) candidates = findEvery("send");
    return candidates.find(button => {
      const label = (button.getAttribute("aria-label") || "") + " " +
        (button.innerText || "") + " " + (button.getAttribute("data-testid") || "");
      return isVisible(button) &&
        !button.disabled &&
        button.getAttribute("aria-disabled") !== "true" &&
        !/stop|detener|cancel|parar|dictar|mic|voice|voz|adjunt|attach/i.test(label);
    }) || null;
  }

  async function waitSendButton(ms, editor) {
    const started = Date.now();
    let send = findSendButton(editor);
    while (!send && Date.now() - started < ms) {
      await sleep(150);
      send = findSendButton(editor); // Reanaliza el DOM en cada vuelta por si React reemplazó el botón.
    }
    return send;
  }

  function getUserMessages() {
    return queryAll('[data-message-author-role="user"], [data-conversation-role="user"], [data-testid="user-message"]');
  }

  const normalizeMessage = value => String(value || "").replace(/\s+/g, " ").trim();

  async function waitForSubmission(editor, message, previousUserCount, ms = 10000) {
    const expected = normalizeMessage(message);
    const until = Date.now() + ms;
    while (Date.now() < until) {
      const currentEditor = findFirstVisible("editor") || editor;
      const currentText = normalizeMessage(editorText(currentEditor));
      const newUserMessages = getUserMessages().slice(previousUserCount);
      const matchingBubble = newUserMessages.some(node =>
        normalizeMessage(node.innerText || node.textContent).includes(expected)
      );
      if (!currentText) return { confirmed: true, reason: "editor-cleared" };
      if (matchingBubble) return { confirmed: true, reason: "user-message-visible" };
      if (isGenerating()) return { confirmed: true, reason: "generation-started" };
      await sleep(150);
    }
    return { confirmed: false, reason: "no-submission-signal" };
  }
  function waitForEditor(timeout = 45000) {
    const current = findFirstVisible("editor");
    if (current) return Promise.resolve(current);
    return new Promise(resolve => {
      let settled = false;
      const finish = editor => {
        if (settled) return;
        settled = true;
        observer.disconnect();
        clearTimeout(timer);
        resolve(editor || null);
      };
      const observer = new MutationObserver(() => {
        const editor = findFirstVisible("editor");
        if (editor) finish(editor);
      });
      observer.observe(document.documentElement || document, { childList: true, subtree: true, attributes: true });
      const timer = setTimeout(() => finish(findFirstVisible("editor")), timeout);
      // Evita perder un editor que aparezca entre la primera búsqueda y observe().
      const afterObserve = findFirstVisible("editor");
      if (afterObserve) finish(afterObserve);
    });
  }

  async function ask(message) {
    // Espera cambios reales del DOM en lugar de consultar el editor en un bucle.
    const editor = await waitForEditor(45000);
    if (!editor) throw new Error(`No encuentro el cuadro de mensaje de ${provider}. Recargá esa pestaña. (diagnóstico: ${diagSummary()})`);
    const idleStarted = Date.now();
    while (isGenerating() && Date.now() - idleStarted < 300000) await sleep(500);
    if (isGenerating()) throw new Error(`${provider} sigue ocupado con otra respuesta. Esperá a que termine y volvé a enviar.`);
    const previous = replyText();
    const previousCount = getReplies().length;
    log("Respuestas antes de enviar:", previousCount, "| diagnóstico:", diagSummary());
    setEditor(editor, message);
    await sleep(250);
    const previousUserCount = getUserMessages().length;
    let send = await waitSendButton(12000, editor);
    if (!send && provider === "ChatGPT") {
      log("No encontré el botón por selector; analizo los botones submit del formulario del editor.");
      send = await waitSendButton(5000, editor);
    }
    if (!send) {
      throw new Error(`No encontré un botón de envío válido en ${provider}. El texto quedó en el cuadro y no lo envié. (diagnóstico: ${diagSummary()})`);
    }

    // Primer intento: un solo clic. No encadenamos clic + requestSubmit + botón vecino,
    // porque una confirmación lenta podría provocar que el mismo mensaje se mande dos veces.
    send.click();
    let submission = await waitForSubmission(editor, message, previousUserCount, 10000);

    // Único reintento: solo si el texto sigue intacto y no hay ninguna señal de envío.
    // Volvemos a inspeccionar el DOM porque React puede haber sustituido el formulario.
    if (!submission.confirmed) {
      const currentEditor = findFirstVisible("editor") || editor;
      const currentText = normalizeMessage(editorText(currentEditor));
      const newUserMessages = getUserMessages().slice(previousUserCount);
      const matchingBubble = newUserMessages.some(node =>
        normalizeMessage(node.innerText || node.textContent).includes(normalizeMessage(message))
      );
      if (currentText === normalizeMessage(message) && !matchingBubble && !isGenerating()) {
        log("El primer clic no produjo señales de envío; reanalizo el formulario y hago un único reintento seguro.");
        const retryButton = await waitSendButton(3000, currentEditor);
        if (retryButton) {
          retryButton.click();
          submission = await waitForSubmission(currentEditor, message, previousUserCount, 10000);
        }
      }
    }

    if (!submission.confirmed) {
      throw new Error(`No pude confirmar el envío de ${provider}. Para evitar duplicados, no vuelvo a hacer clic automáticamente. Revisá si el mensaje quedó enviado. (diagnóstico: ${diagSummary()})`);
    }
    log("Envío confirmado:", submission.reason);

    const startedAt = Date.now();
    let answer = "";
    let changedAt = 0;
    let generationObserved = false;
    let lastLog = 0;
    while (Date.now() - startedAt < 480000) {
      await sleep(350);
      const nodes = getReplies();
      const content = contentOf(nodes.at(-1));
      const current = textOf(content);
      if (isGenerating()) generationObserved = true;
      if (Date.now() - lastLog > 3000) { lastLog = Date.now(); log("Esperando… respuestas:", nodes.length, "| generando:", isGenerating(), "| texto:", current.slice(0, 60)); }
      if (current && (current !== previous || nodes.length > previousCount)) {
        if (current !== answer) { answer = current; changedAt = Date.now(); }
        if (!isGenerating() && Date.now() - changedAt >= 1400 && (generationObserved || Date.now() - startedAt >= 2500)) {
          const full = await fullAnswer(content);
          log("Respuesta lista (" + full.length + " caracteres). Devolviendo a QBIT.");
          return { ok: true, answer: full || answer, provider };
        }
      }
    }
    // Si leímos algo aunque no terminó del todo, mejor devolverlo que perderlo.
    if (answer) {
      log("Tiempo agotado, devuelvo lo que había.");
      const content = contentOf(getReplies().at(-1));
      return { ok: true, answer: (await fullAnswer(content)) || answer, provider };
    }
    throw new Error(`No encontré la respuesta de ${provider} en la página. Puede que ${provider} haya cambiado su diseño (diagnóstico: ${diagSummary()}).`);
  }

  // En Chrome/Edge/Brave, el service worker de la extensión envía la consulta
  // directamente al content script. En QBIT Browser se usa el puente IPC nativo.
  const PROVIDER_KEYS = { "ChatGPT": "chatgpt", "Arena.ai": "arena", "Gemini": "gemini", "Claude": "claude", "DeepSeek": "deepseek", "Qwen": "qwen", "Meta AI": "meta" };
  const providerKey = PROVIDER_KEYS[provider];
  if (typeof chrome !== "undefined" && chrome.runtime?.sendMessage && providerKey) {
    chrome.runtime.sendMessage({ type: "PROVIDER_DETECTED", provider: providerKey }).catch(() => {});
  }

  if (typeof chrome !== "undefined" && chrome.runtime?.onMessage?.addListener) {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message?.type === "QBIT_AI_DIAGNOSE") { sendResponse(diagnose()); return false; }
      if (message?.type !== "QBIT_AI_PROMPT") return false;
      ask(String(message.message || "").slice(0, 12000))
        .then(result => sendResponse(result))
        .catch(error => sendResponse({ ok: false, error: error?.message || String(error), provider }));
      return true;
    });
  }

  if (!window.qbitBrowserAI || typeof window.qbitBrowserAI.onPrompt !== "function") { log("El puente nativo de QBIT Browser no está disponible."); return; }
  // En cada reinyección reemplazamos el callback del puente. El preload mantiene un único handler.
  window.qbitBrowserAI.onPrompt(async (message,id)=>{
    log("Solicitud recibida de QBIT:",String(message||"").slice(0,80));
    try {
      const result=await ask(String(message||"").slice(0,12000));
      window.qbitBrowserAI.respond({id,ok:true,answer:result.answer,provider});
    } catch(error) {
      window.qbitBrowserAI.respond({id,ok:false,error:error?.message||String(error),provider});
    }
  });
  window.__QBIT_AI_PROVIDER_READY__ = true;

  // Diagnóstico reactivo: informa cuando el editor aparece, incluso si el sitio tarda en montarlo.
  const editorObserver = new MutationObserver(() => {
    if (findFirstVisible("editor")) {
      editorObserver.disconnect();
      log("Editor detectado:", provider, "| diagnóstico:", diagSummary());
    }
  });
  if (!findFirstVisible("editor")) editorObserver.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
})();
