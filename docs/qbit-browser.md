# QBIT Browser

El navegador de QBIT ahora vive en su propio repo: **[Gotti23b/QBIT-Browser](https://github.com/Gotti23b/QBIT-Browser)**.

- QBIT Desktop lo incluye como dependencia (`qbit-browser` en `package.json`, apuntando a una versión
  publicada, por ejemplo `github:Gotti23b/QBIT-Browser#v1.1.0`) y lo carga desde
  `qbit-browser/src/index.cjs`. Para usar una versión nueva del navegador, se cambia esa referencia.
- El mismo navegador también se instala como app independiente, con su propio instalador, ícono,
  actualizaciones y opción de navegador predeterminado.
- Las funciones, las pruebas del navegador y la lista de verificación están en
  [docs/funciones.md](https://github.com/Gotti23b/QBIT-Browser/blob/main/docs/funciones.md) del repo nuevo.

En este repo queda `tests/integration.cjs` (`npm run test:integration`), que arranca QBIT Desktop
completo con el navegador adentro y verifica el chat, el conector, la mascota y el segundo plano.
