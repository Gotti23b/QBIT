# QBIT Extension — instalación y conexión

QBIT utiliza **una sola extensión**: `browser-extension/`. Esa extensión conecta QBIT Web con los proveedores de IA del navegador y, cuando QBIT Desktop está abierto, también permite ejecutar Artifacts autorizados.

## Instalar en Chrome, Edge o Brave

1. Ejecutá `install-qbit-extension.bat` del paquete `QBIT-Extension-Installer.zip` (lo arma GitHub Actions en cada cambio de `main`, en la sección *Artifacts* de la ejecución "Package the single QBIT browser extension"), o abrí manualmente `chrome://extensions`.
2. Activá **Modo de desarrollador** y elegí **Cargar descomprimida**.
3. Seleccioná la carpeta `browser-extension`.
4. Abrí QBIT Web y una pestaña con sesión iniciada en ChatGPT, Gemini, Claude, DeepSeek, Qwen, Arena.ai o Meta AI.
5. Si también vas a usar Artifacts de Windows, abrí QBIT Desktop y activá **Control PC** en QBIT Web.

La extensión consulta las pestañas de IA directamente. No necesita API keys ni una segunda extensión.

## Qué hace la extensión única

- Atiende consultas de QBIT Web y devuelve las respuestas al chat.
- Atiende consultas de QBIT Desktop usando el mismo proveedor del navegador.
- Detecta y lee las respuestas de ChatGPT, Gemini, Claude, DeepSeek, Qwen, Meta AI y Arena.ai.
- Conecta QBIT Web con QBIT Desktop por el canal local para los Artifacts autorizados.
- Conserva las confirmaciones de seguridad de QBIT Desktop antes de ejecutar acciones que las requieren.

El canal local de QBIT Desktop escucha únicamente en `127.0.0.1:17614`. No es otra extensión ni un servicio remoto: es la conexión local que usa la única QBIT Extension para hablar con Desktop.

## Actualizar una instalación anterior

Si tenías cargadas las carpetas antiguas `extension` y `browser-extension`, quitá la extensión antigua de QBIT Web desde `chrome://extensions`. Después recargá la extensión única y las pestañas de QBIT y del proveedor de IA.

La carpeta que se carga a partir de ahora es siempre `browser-extension`.
