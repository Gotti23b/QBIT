const status = document.getElementById("status");

async function sendAction(action) {
  status.textContent = "Procesando...";
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !/^https:\/\/(chatgpt\.com|chat\.openai\.com)\//i.test(tab.url || "")) {
      throw new Error("Abrí primero una pestaña de ChatGPT.");
    }

    const response = await chrome.tabs.sendMessage(tab.id, { type: "QBIT_DOM_INSPECTOR", action })
      .catch(async () => {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
        return chrome.tabs.sendMessage(tab.id, { type: "QBIT_DOM_INSPECTOR", action });
      });

    if (!response?.ok) throw new Error(response?.error || "No se pudo completar la acción.");
    status.textContent = response.message || "Listo.";
  } catch (error) {
    status.textContent = error.message || String(error);
  }
}

document.getElementById("export").addEventListener("click", () => sendAction("export"));
document.getElementById("inspect").addEventListener("click", () => sendAction("inspect"));
document.getElementById("stop").addEventListener("click", () => sendAction("stop"));
