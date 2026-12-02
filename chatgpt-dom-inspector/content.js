(() => {
  if (window.__qbitDomInspectorInstalled) return;
  window.__qbitDomInspectorInstalled = true;

  const MAX_TEXT = 1200;
  const MAX_HTML = 3500;
  let inspectMode = false;
  let hovered = null;
  let overlay = null;
  let panel = null;

  const clean = (value, max = MAX_TEXT) => String(value || "").replace(/\\s+/g, " ").trim().slice(0, max);

  function cssEscape(value) {
    return window.CSS?.escape ? CSS.escape(value) : String(value).replace(/[^a-zA-Z0-9_-]/g, "\\$&");
  }

  function selectorFor(el) {
    if (!(el instanceof Element)) return "";
    if (el.id) return "#" + cssEscape(el.id);
    const parts = [];
    let node = el;
    while (node && node.nodeType === Node.ELEMENT_NODE && parts.length < 7) {
      let part = node.localName;
      if (node.id) {
        part += "#" + cssEscape(node.id);
        parts.unshift(part);
        break;
      }
      const testId = node.getAttribute("data-testid");
      if (testId) part += '[data-testid="' + testId.replace(/"/g, '\\"') + '"]';
      else {
        const siblings = node.parentElement ? [...node.parentElement.children].filter(x => x.localName === node.localName) : [];
        if (siblings.length > 1) part += ":nth-of-type(" + (siblings.indexOf(node) + 1) + ")";
      }
      parts.unshift(part);
      node = node.parentElement;
    }
    return parts.join(" > ");
  }

  function isVisible(el) {
    const style = getComputedStyle(el);
    const rects = el.getClientRects();
    return !!rects.length && style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) !== 0;
  }

  function rectOf(el) {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), left: Math.round(r.left), width: Math.round(r.width), height: Math.round(r.height) };
  }

  function describe(el, index) {
    const attrs = {};
    for (const attr of el.attributes || []) attrs[attr.name] = attr.value;
    const style = getComputedStyle(el);
    const text = clean(el.innerText || el.textContent);
    const role = el.getAttribute("role") || "";
    const label = el.getAttribute("aria-label") || el.getAttribute("title") || "";
    const tag = el.tagName.toLowerCase();
    const editable = el.isContentEditable || el.getAttribute("contenteditable") !== null;
    const buttonLike = tag === "button" || role === "button" || (tag === "input" && /button|submit/i.test(el.type || ""));
    const editorLike = editable || tag === "textarea" || (tag === "input" && /text|search/i.test(el.type || "")) || role === "textbox";
    const sendLike = buttonLike && /send|enviar|submit/i.test([label, text, el.getAttribute("data-testid"), el.getAttribute("name")].join(" "));
    const stopLike = buttonLike && /stop|detener|parar/i.test([label, text, el.getAttribute("data-testid")].join(" "));

    return {
      index,
      tag,
      id: el.id || "",
      className: typeof el.className === "string" ? el.className : "",
      role,
      ariaLabel: label,
      name: el.getAttribute("name") || "",
      type: el.getAttribute("type") || "",
      testId: el.getAttribute("data-testid") || "",
      contenteditable: el.getAttribute("contenteditable"),
      isContentEditable: !!el.isContentEditable,
      disabled: "disabled" in el ? !!el.disabled : false,
      visible: isVisible(el),
      rect: rectOf(el),
      selector: selectorFor(el),
      text,
      attributes: attrs,
      computed: {
        display: style.display,
        visibility: style.visibility,
        opacity: style.opacity,
        position: style.position,
        zIndex: style.zIndex,
        pointerEvents: style.pointerEvents,
        overflow: style.overflow
      },
      outerHTML: clean(el.outerHTML, MAX_HTML),
      flags: { editorLike, buttonLike, sendLike, stopLike }
    };
  }

  function collectElements(root, output) {
    for (const el of root.querySelectorAll("*")) {
      output.push(el);
      if (el.shadowRoot) collectElements(el.shadowRoot, output);
    }
  }

  function downloadJSON(data, filename) {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.style.display = "none";
    document.documentElement.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  function exportReport() {
    const elements = [];
    collectElements(document, elements);
    const records = elements.map((el, i) => describe(el, i));
    const report = {
      tool: "QBIT DOM Inspector",
      version: "1.0.0",
      capturedAt: new Date().toISOString(),
      page: { url: location.href, title: document.title, language: document.documentElement.lang || "", readyState: document.readyState },
      viewport: { width: innerWidth, height: innerHeight, devicePixelRatio },
      document: { elementCount: records.length, scrollWidth: document.documentElement.scrollWidth, scrollHeight: document.documentElement.scrollHeight },
      summary: {
        visible: records.filter(x => x.visible).length,
        hidden: records.filter(x => !x.visible).length,
        editors: records.filter(x => x.flags.editorLike),
        buttons: records.filter(x => x.flags.buttonLike),
        sendCandidates: records.filter(x => x.flags.sendLike),
        stopCandidates: records.filter(x => x.flags.stopLike)
      },
      elements: records,
      notes: [
        "Se registran elementos del DOM accesibles y sus atributos actuales.",
        "Los valores de outerHTML y texto se limitan por elemento para evitar informes descontrolados.",
        "No se pueden enumerar de forma fiable los listeners internos de React ni acceder a Shadow DOM cerrado o al contenido de iframes de otro origen."
      ]
    };
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    downloadJSON(report, "qbit-chatgpt-dom-" + stamp + ".json");
    return { count: records.length, editors: report.summary.editors.length, sends: report.summary.sendCandidates.length };
  }

  function removeInspector() {
    inspectMode = false;
    hovered = null;
    overlay?.remove();
    panel?.remove();
    overlay = null;
    panel = null;
    document.removeEventListener("mousemove", onMove, true);
    document.removeEventListener("click", onPick, true);
    document.removeEventListener("keydown", onKey, true);
  }

  function ensureUI() {
    if (overlay) return;
    overlay = document.createElement("div");
    overlay.style.cssText = "position:fixed;z-index:2147483646;pointer-events:none;border:2px solid #20d8ce;background:rgba(32,216,206,.12);box-shadow:0 0 0 99999px rgba(0,0,0,.08);display:none;";
    panel = document.createElement("div");
    panel.style.cssText = "position:fixed;z-index:2147483647;right:16px;bottom:16px;width:min(360px,calc(100vw - 32px));max-height:45vh;overflow:auto;background:#101719;color:#e8f5f4;border:1px solid #20bdb5;border-radius:10px;padding:12px;font:12px/1.45 Segoe UI,Arial,sans-serif;box-shadow:0 8px 30px #0008;";
    panel.innerHTML = '<b style="color:#43d9d0">QBIT · Inspector</b><div style="margin-top:6px">Mové el cursor sobre un elemento y hacé clic para ver sus datos. ESC para salir.</div><pre style="white-space:pre-wrap;overflow-wrap:anywhere"></pre>';
    document.documentElement.append(overlay, panel);
  }

  function onMove(event) {
    if (!inspectMode) return;
    const el = document.elementFromPoint(event.clientX, event.clientY);
    if (!el || el === overlay || panel?.contains(el)) return;
    hovered = el;
    const r = el.getBoundingClientRect();
    Object.assign(overlay.style, { display: "block", left: r.left + "px", top: r.top + "px", width: r.width + "px", height: r.height + "px" });
  }

  function onPick(event) {
    if (!inspectMode || !hovered || panel?.contains(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    const data = describe(hovered, -1);
    const pre = panel.querySelector("pre");
    pre.textContent = JSON.stringify(data, null, 2);
    const copy = document.createElement("button");
    copy.textContent = "Copiar selector CSS";
    copy.style.cssText = "margin-top:8px;padding:7px 10px;border:0;border-radius:6px;background:#087f79;color:white;cursor:pointer;";
    copy.onclick = () => navigator.clipboard.writeText(data.selector).then(() => { copy.textContent = "Selector copiado"; }).catch(() => { copy.textContent = "No se pudo copiar"; });
    const save = document.createElement("button");
    save.textContent = "Exportar este elemento";
    save.style.cssText = "margin:8px 0 0 6px;padding:7px 10px;border:0;border-radius:6px;background:#18504d;color:white;cursor:pointer;";
    save.onclick = () => downloadJSON({ page: location.href, capturedAt: new Date().toISOString(), element: data }, "qbit-selected-element.json");
    panel.append(copy, save);
  }

  function onKey(event) {
    if (event.key === "Escape") removeInspector();
  }

  function startInspector() {
    removeInspector();
    ensureUI();
    inspectMode = true;
    document.addEventListener("mousemove", onMove, true);
    document.addEventListener("click", onPick, true);
    document.addEventListener("keydown", onKey, true);
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== "QBIT_DOM_INSPECTOR") return;
    try {
      if (message.action === "export") {
        const result = exportReport();
        sendResponse({ ok: true, message: "Informe generado: " + result.count + " elementos; " + result.editors + " posibles editores; " + result.sends + " posibles botones de envío." });
      } else if (message.action === "inspect") {
        startInspector();
        sendResponse({ ok: true, message: "Modo inspección activo. Hacé clic en un elemento de la página; ESC para salir." });
      } else if (message.action === "stop") {
        removeInspector();
        sendResponse({ ok: true, message: "Modo inspección desactivado." });
      } else {
        sendResponse({ ok: false, error: "Acción desconocida." });
      }
    } catch (error) {
      sendResponse({ ok: false, error: error.message || String(error) });
    }
    return true;
  });
})();