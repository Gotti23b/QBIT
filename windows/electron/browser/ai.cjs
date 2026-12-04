"use strict";
// Integración de IA de QBIT Browser:
//  • Detecta pestañas de proveedores (ChatGPT, Gemini, Claude, DeepSeek, Qwen, Arena, Meta AI).
//  • Inyecta el puente ai-provider.js para que QBIT pueda enviar consultas a esa pestaña.
//  • Acciones del agente de navegación (leer página, clic, escribir, desplazar...).

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { ipcMain } = require("electron");

const PROVIDERS = new Map([
  ["chatgpt.com", "ChatGPT"], ["chat.openai.com", "ChatGPT"], ["gemini.google.com", "Gemini"], ["claude.ai", "Claude"],
  ["chat.deepseek.com", "DeepSeek"], ["chat.qwen.ai", "Qwen"], ["arena.ai", "Arena"], ["meta.ai", "Meta AI"], ["www.meta.ai", "Meta AI"]
]);

function providerFor(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    for (const [domain, name] of PROVIDERS) if (host === domain || host.endsWith("." + domain)) return name;
  } catch {}
  return null;
}

class BrowserAI {
  constructor(browser, extensionDir) {
    this.browser = browser;
    this.extensionDir = extensionDir;
    this.source = null;
    this.pending = new Map();
    ipcMain.on("qbit:browser-ai-result", (event, payload) => {
      const tab = browser.tabByWebContents(event.sender);
      if (!tab || !payload || typeof payload.id !== "string") return;
      const job = this.pending.get(payload.id);
      if (!job || job.tabId !== tab.id) return;
      clearTimeout(job.timer);
      this.pending.delete(payload.id);
      if (payload.ok && typeof payload.answer === "string") job.resolve({ answer: payload.answer, provider: String(payload.provider || job.provider) });
      else job.reject(new Error(String(payload.error || "La IA no pudo responder.")));
    });
  }

  providerFor(url) { return providerFor(url); }

  initTab(tab) {
    if (!tab || tab.destroyed || tab.webContents.isDestroyed()) return Promise.resolve(false);
    const wc = tab.webContents;
    const provider = providerFor(wc.getURL());
    if (!provider) { tab.aiReady = false; return Promise.resolve(false); }
    if (tab.aiReady) return Promise.resolve(true);
    if (tab.aiInitPromise) return tab.aiInitPromise;
    tab.aiInitPromise = (async () => {
      try {
        if (!this.source) this.source = fs.readFileSync(path.join(this.extensionDir, "ai-provider.js"), "utf8");
        const expected = wc.getURL();
        await wc.executeJavaScript(this.source);
        for (let attempt = 0; attempt < 40; attempt++) {
          if (wc.isDestroyed() || wc.getURL() !== expected) return false;
          const ready = await wc.executeJavaScript("window.__QBIT_AI_PROVIDER_READY__===true").catch(() => false);
          if (ready) { tab.aiReady = true; tab.changed("ai"); return true; }
          await new Promise(r => setTimeout(r, 250));
        }
        return false;
      } catch (error) {
        console.warn("[QBIT Browser] No se pudo preparar la IA integrada:", error?.message || error);
        return false;
      } finally { tab.aiInitPromise = null; }
    })();
    return tab.aiInitPromise;
  }

  /** Envía la consulta a una pestaña de IA abierta. Devuelve null si no hay ninguna lista. */
  async ask(message) {
    const tabs = this.browser.allTabs()
      .filter(t => !t.destroyed && !t.webContents.isDestroyed() && providerFor(t.webContents.getURL()))
      .sort((a, b) => Number(b.window.activeTab === b) - Number(a.window.activeTab === a));
    for (const tab of tabs) {
      const wc = tab.webContents;
      if (wc.isLoading()) continue;
      if (!tab.aiReady) await this.initTab(tab);
      if (!tab.aiReady || wc.isDestroyed()) continue;
      const provider = providerFor(wc.getURL());
      const id = crypto.randomUUID();
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error("La IA sigue procesando la consulta. El mensaje no se perdió: revisá la pestaña del proveedor."));
        }, 900000);
        this.pending.set(id, { resolve, reject, timer, provider, tabId: tab.id });
        try { wc.send("qbit:browser-ai-prompt", { id, message: String(message).slice(0, 12000) }); }
        catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
      });
    }
    return null;
  }

  rejectAll(message) {
    for (const [id, job] of this.pending) { clearTimeout(job.timer); job.reject(new Error(message)); this.pending.delete(id); }
  }

  // ── Agente de navegación ──────────────────────────────────────────────────
  async executeAction(p = {}) {
    const b = this.browser;
    const action = String(p.action || "").toLowerCase();
    const win = await b.ensureWindow();
    const active = () => win.activeTab;
    if (action === "new_tab") {
      win.createTab({ url: p.url ? b.resolveInput(p.url) : null, active: true });
      return { ok: true, message: "Nueva pestaña abierta." };
    }
    if (action === "navigate") {
      const url = b.resolveInput(p.url || p.text || "");
      if (!active()) win.createTab({ url, active: true });
      else await active().loadURL(url);
      return { ok: true, message: "Navegando a " + url };
    }
    if (action === "list_tabs") {
      const tabs = b.allTabs().map(t => ({ id: String(t.id), title: t.title, url: t.url, active: t.window.activeTab === t }));
      return { ok: true, message: "Pestañas abiertas: " + JSON.stringify(tabs) };
    }
    if (action === "select_tab") {
      const tab = b.tabById(p.id);
      if (!tab) throw new Error("No existe esa pestaña.");
      tab.window.activate(tab);
      return { ok: true, message: "Pestaña seleccionada." };
    }
    if (action === "close_tab") {
      const tab = p.id ? b.tabById(p.id) : active();
      if (!tab) throw new Error("No hay una pestaña activa.");
      b.closeTab(tab, { force: true });
      return { ok: true, message: "Pestaña cerrada." };
    }
    const tab = active();
    if (!tab || tab.webContents.isDestroyed()) throw new Error("Primero abrí QBIT Browser.");
    const wc = tab.webContents;
    const waitForLoad = async () => {
      if (!wc.isLoading()) return;
      await new Promise(resolve => { const timer = setTimeout(resolve, 20000); wc.once("did-stop-loading", () => { clearTimeout(timer); resolve(); }); });
    };
    if (["read_page", "click", "type", "scroll", "press"].includes(action)) await waitForLoad();
    if (action === "back") { if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack(); return { ok: true, message: "Volviendo a la página anterior." }; }
    if (action === "forward") { if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward(); return { ok: true, message: "Avanzando a la página siguiente." }; }
    if (action === "reload") { tab.reload(); return { ok: true, message: "Página recargada." }; }
    if (action === "read_page") {
      const page = await wc.executeJavaScript("(()=>({title:document.title,url:location.href,text:(document.body?.innerText||'').slice(0,11000),links:[...document.querySelectorAll('a[href]')].slice(0,35).map(a=>({text:(a.innerText||a.getAttribute('aria-label')||'').trim().slice(0,100),url:a.href})).filter(x=>x.text||x.url),buttons:[...document.querySelectorAll('button,[role=button],input[type=submit]')].slice(0,35).map(b=>(b.innerText||b.getAttribute('aria-label')||b.value||'').trim().slice(0,80)).filter(Boolean)}))()", true);
      return { ok: true, message: ["Página: " + page.title, "URL: " + page.url, "", "Contenido:", page.text, "", "Enlaces: " + JSON.stringify(page.links), "", "Botones: " + JSON.stringify(page.buttons)].join("\n") };
    }
    if (action === "click") {
      const target = String(p.text || p.target || "").trim().toLocaleLowerCase("es");
      const selector = typeof p.selector === "string" ? p.selector.slice(0, 240) : "";
      const script = `(()=>{let el=null;try{if(${JSON.stringify(selector)})el=document.querySelector(${JSON.stringify(selector)})}catch{};if(!el&&${JSON.stringify(target)}){const n=${JSON.stringify(target)};const all=[...document.querySelectorAll('a,button,[role=button],input[type=submit],summary')];el=all.find(x=>(x.innerText||x.getAttribute('aria-label')||x.value||'').trim().toLocaleLowerCase('es')===n)||all.find(x=>(x.innerText||x.getAttribute('aria-label')||x.value||'').trim().toLocaleLowerCase('es').includes(n))};if(!el)return{ok:false,error:'No encontré ese control en la página.'};el.scrollIntoView({block:'center',inline:'center'});el.click();return{ok:true,label:(el.innerText||el.getAttribute('aria-label')||el.value||'control').trim().slice(0,120)}})()`;
      const r = await wc.executeJavaScript(script, true);
      return r?.ok ? { ok: true, message: "Clic realizado en: " + (r.label || target) } : { ok: false, message: r?.error || "No se pudo hacer clic." };
    }
    if (action === "type") {
      const text = String(p.text || "").slice(0, 5000);
      const selector = typeof p.selector === "string" ? p.selector.slice(0, 240) : "";
      if (!text) throw new Error("No hay texto para escribir.");
      const T = JSON.stringify(text), S = JSON.stringify(selector);
      const script = `(()=>{let el=null;try{if(${S})el=document.querySelector(${S})}catch{};if(!el){const a=document.activeElement;if(a&&((a.tagName==='TEXTAREA')||(a.tagName==='INPUT'&&['text','search','email','url','tel'].includes((a.type||'text').toLowerCase()))||a.isContentEditable))el=a;}if(!el)el=[...document.querySelectorAll('textarea,input:not([type]),input[type=text],input[type=search],input[type=email],[contenteditable=true],[role=textbox]')].find(x=>x.getClientRects().length&&!x.disabled);if(!el)return{ok:false,error:'No encontré un campo de texto visible.'};if(el.tagName==='INPUT'&&['password','file','hidden'].includes((el.type||'').toLowerCase()))return{ok:false,error:'No escribo en campos de contraseña ni en controles de archivos.'};if(el.disabled)return{ok:false,error:'El campo está deshabilitado.'};if(el.tagName==='INPUT'||el.tagName==='TEXTAREA'){const proto=el.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;const setter=Object.getOwnPropertyDescriptor(proto,'value')?.set;if(setter)setter.call(el,${T});else el.value=${T};}else{el.focus();el.textContent=${T};}el.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:${T}}));el.dispatchEvent(new Event('change',{bubbles:true}));el.focus();return{ok:true}})()`;
      const r = await wc.executeJavaScript(script, true);
      return r?.ok ? { ok: true, message: "Texto escrito en el campo." } : { ok: false, message: r?.error || "No se pudo escribir." };
    }
    if (action === "scroll") {
      const direction = String(p.direction || "down").toLowerCase() === "up" ? -1 : 1;
      const amount = Math.max(100, Math.min(2000, Math.round(Number(p.amount) || 650))) * direction;
      await wc.executeJavaScript("window.scrollBy({top:" + amount + ",behavior:'smooth'})", true);
      return { ok: true, message: "Página desplazada." };
    }
    if (action === "press") {
      const allowed = { ENTER: "Enter", ESCAPE: "Escape", TAB: "Tab", ARROWDOWN: "Down", ARROWUP: "Up", ARROWLEFT: "Left", ARROWRIGHT: "Right", HOME: "Home", END: "End", SPACE: "Space" };
      const key = allowed[String(p.key || "").toUpperCase()];
      if (!key) throw new Error("Tecla no permitida.");
      wc.focus();
      wc.sendInputEvent({ type: "keyDown", keyCode: key });
      if (key === "Enter" || key === "Space") wc.sendInputEvent({ type: "char", keyCode: key === "Enter" ? "\r" : " " });
      wc.sendInputEvent({ type: "keyUp", keyCode: key });
      return { ok: true, message: "Tecla " + key + " enviada." };
    }
    throw new Error("Acción del navegador no reconocida.");
  }

  /** Agente que usa la IA para ejecutar instrucciones en la pestaña activa (hasta 8 pasos). */
  async control(task, askAI) {
    const instruction = String(task || "").trim();
    if (!instruction || instruction.length > 4000) throw new Error("Escribí una instrucción de hasta 4000 caracteres.");
    const history = [];
    for (let step = 0; step < 8; step++) {
      const page = await this.executeAction({ action: "read_page" }).catch(error => ({ ok: false, message: error.message }));
      const prompt = [
        "Sos el agente de control de QBIT Browser. Tu trabajo es ejecutar la instrucción del usuario en la pestaña activa del navegador.",
        "Respondé en español. Analizá el contenido actual de la página y elegí el siguiente paso.",
        "Para ejecutar una acción, devolvé EXACTAMENTE un bloque de código qbit con JSON válido y sin texto adicional. Ejemplos:",
        "```qbit", '{"action":"navigate","url":"https://example.com"}', "```",
        "```qbit", '{"action":"click","text":"Iniciar sesión"}', "```",
        "Acciones disponibles: read_page, navigate(url), back, forward, reload, new_tab(url opcional), list_tabs, select_tab(id), close_tab(id opcional), click(text o selector), type(text, selector opcional), scroll(direction up/down, amount 100-2000), press(key ENTER/ESCAPE/TAB/ARROWDOWN/ARROWUP/ARROWLEFT/ARROWRIGHT/HOME/END/SPACE).",
        "Podés devolver una sola acción por turno. Después recibís el resultado y la página actualizada. Máximo 8 acciones.",
        "No inventes que una acción se completó: esperá el resultado. Si falta información o necesitás autorización del usuario para algo sensible, preguntá en texto normal sin bloque qbit.",
        "No envíes formularios de compra, pagos, eliminación de cuentas ni mensajes/publicaciones a terceros sin pedir confirmación explícita.",
        "Cuando termines, respondé en texto normal, breve y claro, sin bloque qbit.",
        "", "INSTRUCCIÓN DEL USUARIO:", instruction, "", "PASOS YA REALIZADOS:", history.length ? history.join("\n") : "Ninguno.", "", "PESTAÑA ACTUAL:", page.message || "No se pudo leer el contenido de la página."
      ].join("\n");
      const response = await askAI(prompt);
      const answer = String(response?.answer || "").trim();
      const match = answer.match(/```qbit\s*([\s\S]*?)```/i);
      if (!match) return { ok: true, provider: response?.provider || "IA", message: answer || "La IA terminó sin devolver texto.", steps: step };
      let command;
      try { command = JSON.parse(match[1].trim()); } catch { throw new Error("La IA devolvió una acción qbit con JSON inválido."); }
      if (!command || typeof command !== "object" || Array.isArray(command) || typeof command.action !== "string") throw new Error("La IA devolvió una acción sin formato válido.");
      const result = await this.executeAction(command);
      history.push("Acción " + (step + 1) + ": " + command.action + " → " + (result?.message || "completada"));
    }
    return { ok: true, provider: "IA", message: "Llegué al límite de 8 acciones. Revisá la pestaña actual para continuar.", steps: 8 };
  }
}

module.exports = { BrowserAI, providerFor, PROVIDERS };
