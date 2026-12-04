# QBIT Browser (v1.6.66)

Navegador integrado de QBIT Desktop, reconstruido desde cero. Vive en `windows/electron/browser/`
y se conecta con el resto de QBIT solo a través de `main.cjs` (abrir el navegador, acciones del
agente y consultas de IA).

## Qué incluye

**Segundo plano**
- Ninguna ventana de QBIT (chat, mascota, navegador) se pausa al minimizarse, quedar tapada o
  perder el foco (`backgroundThrottling: false` y modificadores de Chromium).
- Las pestañas que no están a la vista siguen funcionando.
- Al cerrar la última ventana del navegador, la ventana se oculta y sus pestañas siguen activas.
  Así las pestañas de IA que usa QBIT siguen respondiendo. "Cerrar QBIT Browser" (menú ⋮) la cierra del todo.
- QBIT Extension se mantiene activa: si Chromium detiene su *service worker*, se reinicia solo.

**QBIT Extension integrada**
- Se carga siempre desde la carpeta `browser-extension` (no se puede quitar ni deshabilitar).
- Se conecta sola al conector de QBIT Desktop (puerto 17614).
- El conector ahora acepta varias extensiones a la vez: la integrada y la de Chrome/Edge ya no se
  desconectan entre sí. Las consultas de IA van primero a la de Chrome/Edge (las pestañas de IA de
  QBIT Browser se atienden directamente).

**Extensiones de Chrome Web Store**
- Botón "Agregar a Chrome" de la tienda (pide confirmación y muestra los permisos).
- Instalación pegando la URL de la extensión (`qbit://extensions`).
- APIs `chrome.*`: tabs, windows, action (popups e insignias), contextMenus, cookies,
  notifications, storage, runtime, webNavigation, etc. (librería `electron-chrome-extensions`).
- `chrome.runtime.onInstalled` emulado (Electron no lo dispara), para que las extensiones creen sus menús.
- Íconos en la barra con insignia y popup; menú de extensiones (🧩) para fijar o desfijar.
- Página `qbit://extensions`: habilitar o deshabilitar, quitar, opciones, panel lateral, fijar,
  buscar actualizaciones y modo desarrollador (cargar descomprimida).
- Actualización automática de las extensiones de la tienda.

**Descargas**
- Página propia `qbit://downloads` (Ctrl+J): buscar, pausar, reanudar, cancelar, reintentar,
  abrir, mostrar en la carpeta, copiar vínculo, eliminar el archivo y quitar de la lista.
- Botón en la barra con anillo de progreso y burbuja con las descargas recientes.
- Las descargas cortadas por la red se reanudan donde quedaron, incluso después de cerrar QBIT.
- Carpeta configurable, opción "preguntar dónde guardar" y aviso del sistema al terminar.

**Menús**
- Menú ⋮ con el diseño de siempre (mosaicos y "Tu navegador"), corregido. El menú anterior llamaba a
  una función inexistente y no abría. Submenús de Historial, Favoritos, Extensiones, Más herramientas y Ayuda.
  También tiene zoom en línea, fila de edición y todas las opciones funcionando.
- Menús contextuales: página, enlace, imagen, video/audio, texto seleccionado, campos editables
  (con corrector ortográfico), pestaña, barra de favoritos, carpeta de favoritos, ícono de
  extensión, barra de direcciones ("Pegar e ir") y botones Atrás/Adelante (historial).
- Las opciones que agregan las extensiones aparecen en el clic derecho.

**Funciones de navegador**
- Pestañas: arrastrar para reordenar, fijar, silenciar, duplicar, mover a otra ventana, cerrar
  otras o las de la derecha, reabrir cerradas (con su historial) y buscar pestañas (Ctrl+Mayús+A).
- Ventanas normales, privadas (sesión aislada que se borra al cerrar) y emergentes (`window.open`
  con `window.opener`, necesario para iniciar sesión con Google o Microsoft).
- Barra de direcciones con sugerencias (historial, favoritos, pestañas abiertas y el buscador),
  autocompletado y atajos (Alt+Intro, Ctrl+Intro).
- Favoritos con barra, carpetas y administrador (`qbit://bookmarks`). Se puede importar desde un
  archivo HTML o directamente desde Chrome, Edge o Brave, y exportar.
- Historial (`qbit://history`) con búsqueda y borrado. Configuración (`qbit://settings`) con motor de
  búsqueda, inicio, apariencia, descargas, privacidad, permisos por sitio, idiomas, Google Classroom y
  restablecer. Acerca de, atajos y administrador de tareas (`qbit://about`).
- Buscar en la página, zoom por sitio, pantalla completa, imprimir, guardar página y guardar como
  PDF, código QR (generado localmente), traducir, ver código fuente, abrir archivo y herramientas
  para desarrolladores.
- Permisos por sitio (cámara, micrófono, ubicación, notificaciones...) con "recordar decisión" y
  panel de información del sitio.
- Páginas de error propias, aviso de certificado inválido con opción de continuar, inicio de
  sesión HTTP, confirmación al salir de páginas con cambios sin guardar, aviso si una pestaña falla,
  visor de PDF integrado y confirmación antes de abrir aplicaciones externas (`mailto:`, etc.).
- Sesión: "Continuar donde lo dejaste", tamaño y posición de la ventana.
- Atajos de teclado de Chrome, funcionan con el foco en la página o en la barra.
- Migración automática de los favoritos e historial de la versión anterior.

**Inicio de sesión de Google (v1.6.64)**
- Motor actualizado a Electron 45 (Chromium 156). Con Electron 35 (Chromium 134, de 2025) Google
  rechazaba el acceso con "Es posible que este navegador o la app no sean seguros".
- El agente de usuario es el de Chromium sin la marca "Electron", igual en los encabezados HTTP,
  en JavaScript y en las solicitudes internas (íconos de sitios). Si no coinciden, Google lo toma
  como un navegador incorporado o automatizado.
- En Electron 45 el portapapeles es asíncrono: se adaptaron sus usos en QBIT.

**Inicio de sesión de Google (v1.6.66)**
- Con 1.6.64 y 1.6.65 Google seguía rechazando el acceso: Google bloquea a las apps Electron que ocultan que
  lo son. Ahora, solo en `accounts.google.com` y `accounts.youtube.com`, QBIT Browser se presenta
  como Chromium + `Electron/x` (sin el nombre de la app), en los encabezados y en JavaScript. En el
  resto de los sitios sigue el agente de Chromium sin "Electron".
- Cubre dirección escrita, enlaces, redirecciones (de ida y de vuelta), solicitudes de la página y
  ventanas emergentes de "Acceder con Google" (conservan `window.opener`).
- Prueba: `npm run test:signin` (redirige `accounts.google.com` a un servidor local; 11 pruebas).

## Datos

Todo se guarda en `%APPDATA%\QBIT\QBIT Browser\` (configuración, historial, favoritos, descargas,
permisos, sesión y extensiones de la tienda en `Extensions\`).

## Pruebas

```
npm run test:browser
```

Son 57 pruebas de punta a punta que abren el navegador real y usan su interfaz. En Linux se
necesita `xvfb-run` y un usuario que no sea root: sin el sandbox de Chromium, Electron no inyecta
las APIs `chrome.*` en los *service workers* de las extensiones. La prueba del certificado
inválido necesita `openssl`.

`tests/browser/integration.cjs` arranca QBIT Desktop completo y verifica el chat, el conector, la
mascota y el navegador en segundo plano.

## Lista de verificación en Windows (instalador de GitHub Actions)

1. Abrir QBIT Browser desde QBIT. Debe aparecer la Nueva pestaña y el ícono **Q** de QBIT
   Extension en la barra.
2. Minimizar QBIT y el navegador, usar otra app unos minutos y volver: el chat y las pestañas
   siguen conectados.
3. Entrar a <https://chromewebstore.google.com>, elegir una extensión (por ejemplo uBlock Origin
   Lite o Dark Reader), tocar **Agregar a Chrome** y aceptar. Debe aparecer su ícono y funcionar
   su popup.
4. Descargar un archivo grande, pausar, reanudar y abrir `Ctrl+J`.
5. Probar el menú ⋮ con todas sus opciones y el clic derecho en enlaces, imágenes y texto.
6. Iniciar sesión en Google desde una ventana emergente (por ejemplo, "Acceder con Google" en
   algún sitio).
