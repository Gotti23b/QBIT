<!-- QBIT project landing page -->
<p align="center">
  <img src="qbit-icon.svg" alt="QBIT logo" width="104">
</p>

<h1 align="center">QBIT</h1>

<p align="center">
  <strong>Your AI-powered workspace across devices.</strong><br>
  One place to chat, work with AI, use tools and connect your devices.
</p>

<p align="center">
  <a href="https://qbit.uno/"><strong>Open QBIT</strong></a>
  ·
  <a href="https://qbit.uno/about.html"><strong>About QBIT</strong></a>
  ·
  <a href="https://github.com/Gotti23b/QBIT/releases"><strong>Downloads</strong></a>
  ·
  <a href="docs/extension-setup.md"><strong>Extension setup</strong></a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-1.6.70-22d3ee?style=flat-square" alt="Version 1.6.70">
  <img src="https://img.shields.io/badge/platform-Web%20%7C%20Windows%20%7C%20Android-0b7285?style=flat-square" alt="Platforms: Web, Windows and Android">
  <a href="https://github.com/Gotti23b/QBIT/actions/workflows/build-windows.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/Gotti23b/QBIT/build-windows.yml?branch=main&style=flat-square&label=Windows%20build" alt="Windows build status">
  </a>
</p>

## Download QBIT — Free

<p align="center">
  <a href="https://github.com/Gotti23b/QBIT/releases/download/v1.6.70/QBIT-Setup-1.6.70.exe">
    <img src="https://img.shields.io/badge/Download_for_Windows-FREE-22d3ee?style=for-the-badge&logo=windows&logoColor=07111f" alt="Download QBIT for Windows — Free">
  </a>
  &nbsp;
  <a href="https://github.com/Gotti23b/QBIT/releases/download/android-v1.6.70/QBIT-Android-v1.6.70.apk">
    <img src="https://img.shields.io/badge/Download_for_Android-FREE-22d3ee?style=for-the-badge&logo=android&logoColor=07111f" alt="Download QBIT for Android — Free">
  </a>
</p>

<p align="center">
  <sub>Latest release · Version 1.6.70 · Direct downloads</sub>
</p>

---

## Overview

**QBIT** is a personal workspace that brings AI-provider connections, project editing, tools and connected devices together. Use it from the web, Windows desktop or Android. QBIT does not require its own local AI model: its browser integration works with supported providers where you are already signed in. See the [About page](https://qbit.uno/about.html) for the product architecture and platform details.

<p align="center">
  <a href="https://qbit.uno/">
    <img src="https://img.shields.io/badge/LAUNCH-qbit.uno-07111f?style=for-the-badge&logo=googlechrome&logoColor=22d3ee" alt="Launch QBIT">
  </a>
  <a href="https://github.com/Gotti23b/QBIT/releases">
    <img src="https://img.shields.io/badge/GET_QBIT-Releases-07111f?style=for-the-badge&logo=github&logoColor=22d3ee" alt="Get QBIT releases">
  </a>
</p>

## What you can do with QBIT

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>💬 AI workspace</h3>
      Chat in a focused workspace and connect supported AI providers through the browser integration.
    </td>
    <td width="50%" valign="top">
      <h3>🖥️ Windows desktop</h3>
      Use QBIT Desktop, its built-in browser and desktop tools from one interface.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>📱 Android</h3>
      Take QBIT to mobile and connect supported device features with the QBIT ecosystem.
    </td>
    <td width="50%" valign="top">
      <h3>🧩 Browser integrations</h3>
      Connect QBIT Web or Desktop with supported AI-provider tabs using the QBIT extensions.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>⚙️ Tools and automation</h3>
      Work with QBIT tools for information, apps, files and supported device actions. Actions that require approval keep their confirmation step.
    </td>
    <td width="50%" valign="top">
      <h3>🧊 AI Sandbox</h3>
      Experiment with a 3D environment, objects, physics and AI-planned actions.
    </td>
  </tr>
</table>

## Platforms

| Platform | What it offers | Get started |
| --- | --- | --- |
| **Web** | QBIT's web workspace | [Open qbit.uno](https://qbit.uno/) |
| **Windows** | QBIT Desktop, built-in browser and desktop integration | [Download installer](https://github.com/Gotti23b/QBIT/releases/download/v1.6.70/QBIT-Setup-1.6.70.exe) |
| **Android** | QBIT mobile app and supported device integrations | [Download APK](https://github.com/Gotti23b/QBIT/releases/download/android-v1.6.70/QBIT-Android-v1.6.70.apk) |
| **QBIT Browser** | One browser product: install it as a standalone Windows app or use the same browser from QBIT Desktop. Both use the same source project; profiles remain separate. | [Gotti23b/QBIT-Browser](https://github.com/Gotti23b/QBIT-Browser/releases/latest) |
| **Chrome-based browsers** | One QBIT Extension for QBIT Web, QBIT Desktop and AI providers | [Setup guide](docs/extension-setup.md) |

## QBIT Workspace

Open the independent **Workspace** tab to browse a project folder, edit source files, inspect PDF and image previews, work with spreadsheet/document/presentation content, and request AI-proposed changes. AI edits are shown for review and are never saved automatically. Code files get syntax highlighting for 25+ languages and a **Run** button: QBIT Desktop runs JavaScript/TypeScript (bundled Node.js), Python, PowerShell, batch and more with a live console; QBIT Web runs JavaScript and HTML in an isolated frame. See [docs/workspace.md](docs/workspace.md).

## AI provider connection

QBIT can connect with supported provider tabs, including:

**ChatGPT · Gemini · Claude · DeepSeek · Qwen · Meta AI · Arena.ai**

The browser-extension integration uses an existing signed-in provider tab: it sends the prompt through that page and reads the response shown there. In this mode, you don't need to configure a separate API key. Provider availability and behavior can vary.

The same installed QBIT Extension handles both QBIT Web and QBIT Desktop. It receives QBIT Web requests through content scripts, queries signed-in provider tabs, and sends approved Desktop Artifacts through the existing local connection. No se instala una segunda extensión ni se necesita un relay remoto.

## Get started

### 1. Use QBIT on the web

Open **[qbit.uno](https://qbit.uno/)**.

### 2. Install a desktop or Android build

Visit **[GitHub Releases](https://github.com/Gotti23b/QBIT/releases)** and choose the build for your platform. Follow the instructions included with that release.

### 3. Connect a browser extension

For the manual Chrome setup, see the **[QBIT Extension setup guide](docs/extension-setup.md)**.

## Repository map

| Path | Purpose |
| --- | --- |
| `index.html`, `app.js`, `styles.css` | QBIT Web interface and application logic |
| `windows/electron/` | Windows desktop application (the built-in browser comes from the [`qbit-browser`](https://github.com/Gotti23b/QBIT-Browser) package) |
| `browser-extension/` | The single QBIT browser extension for Web, Desktop and AI providers |
| `android-native/` | Native Android services and QBIT control plugin |
| `qbit-sandbox.html`, `qbit-sandbox.js`, `qbit-sandbox.css` | 3D AI Sandbox |
| `docs/` | Setup and project documentation |

## Development

The Windows desktop app is built with Electron.

```bash
npm install
npm start
```

Run the repository's JavaScript syntax checks:

```bash
npm run check
```

Create a Windows installer:

```bash
npm run dist
```

## Project links

- **Website:** [qbit.uno](https://qbit.uno/)
- **Source code:** [GitHub repository](https://github.com/Gotti23b/QBIT)
- **Downloads and releases:** [GitHub Releases](https://github.com/Gotti23b/QBIT/releases)
- **Extension instructions:** [docs/extension-setup.md](docs/extension-setup.md)

---

<p align="center">
  <sub>QBIT · An evolving project by <a href="https://github.com/Gotti23b">Gotti23b</a></sub>
</p>


## Product analytics

QBIT uses PostHog for page analytics and feature-usage events across the web app and its Windows/Android WebView builds. Events contain the feature/action identifier, platform and app version; chat text, file contents, form values and credentials are excluded. Session recordings are disabled.
