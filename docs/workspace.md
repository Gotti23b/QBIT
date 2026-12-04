# QBIT Workspace

Editor de proyectos de QBIT (pestaña **Workspace**). Abre una carpeta, edita archivos y ejecuta código.

## Editor de código

- Resaltado para JavaScript, TypeScript, JSX/TSX, Python, HTML, CSS/SCSS/Less, JSON, Markdown, C/C++, C#,
  Java, Kotlin, Go, Rust, PHP, Ruby, Swift, SQL, YAML, TOML, INI, Bash, PowerShell, Lua y Perl.
- Cierre automático de paréntesis, comillas y etiquetas; resalta el paréntesis par y la línea actual.
- Sangría según el lenguaje (4 espacios en Python, Java, C#, Go usa tabulaciones; 2 en el resto).
- Pie del editor: lenguaje, línea y columna, selección y caracteres.
- Archivos sin extensión como `Makefile`, `Dockerfile` o `.gitignore` se abren como texto.

| Atajo | Acción |
| --- | --- |
| Ctrl+S | Guardar |
| F5 o Ctrl+Enter | Guardar y ejecutar |
| Ctrl+F / Ctrl+H | Buscar / reemplazar |
| Ctrl+G | Ir a una línea |
| Ctrl+/ | Comentar o descomentar |
| Tab / Shift+Tab | Aumentar / reducir sangría |

**Renombrar** y **Eliminar** actúan sobre el archivo abierto. En QBIT Desktop, eliminar lo manda a la
Papelera; en la web se borra definitivamente (se avisa antes).

## Ejecutar (▶)

Guarda el archivo y lo ejecuta. La salida aparece en la **Consola**, con los errores en rojo, el código de
salida y la duración. Se puede **Detener** y, en QBIT Desktop, escribirle una entrada al programa
(por ejemplo, para `input()` de Python).

**QBIT Desktop (Windows)** — corre en la PC, con la carpeta del archivo como directorio de trabajo:

| Archivo | Con qué se ejecuta |
| --- | --- |
| `.js` `.cjs` `.mjs` `.ts` `.mts` `.cts` | Node.js incluido en QBIT (no hace falta instalarlo; TypeScript sin compilar) |
| `.py` | Python (`py -3`, o `python`) |
| `.ps1` | PowerShell |
| `.bat` `.cmd` | Símbolo del sistema |
| `.sh` | Bash (por ejemplo, Git Bash) |
| `.go` `.java` `.rb` `.php` `.lua` `.pl` | Go, Java, Ruby, PHP, Lua o Perl, si están instalados |
| `.html` `.htm` | Se abre en QBIT Browser |

Si falta el programa necesario, la consola lo dice. La salida se muestra hasta 2 MB. Al cerrar QBIT se
detiene lo que esté corriendo. Ejecutar es siempre una acción de la persona: la IA no puede hacerlo.

**QBIT Web** — JavaScript y HTML se ejecutan en un marco aislado del navegador, sin acceso a QBIT ni a tus
datos; `console.log`, `console.warn`, `console.error` y los errores van a la consola. Si la carpeta se abrió
en modo lectura, se ejecuta lo que está en el editor aunque no se pueda guardar.

## IA del proyecto

El asistente de la derecha propone cambios al archivo abierto y puede crear archivos y carpetas nuevos.
Si la consola tiene salida (por ejemplo, un error), la IA la recibe junto con el archivo: alcanza con pedirle
"arreglá el error".
