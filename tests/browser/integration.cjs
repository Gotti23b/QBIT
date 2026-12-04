"use strict";
// Prueba de integración: arranca QBIT Desktop completo (chat, conector, mascota) y verifica
// el navegador integrado, el segundo plano y el conector con varias extensiones.
// Uso (Linux, usuario no root): xvfb-run -a npx electron --disable-setuid-sandbox tests/browser/integration.cjs
// Arranca QBIT Desktop completo (main.cjs) con datos temporales y prueba la integración.
const path=require('path'),os=require('os'),fs=require('fs');
const {app,BrowserWindow,webContents}=require('electron');
app.setPath('userData',fs.mkdtempSync(path.join(os.tmpdir(),'integ-')));
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const out=[];const ok=(n,c,d='')=>{out.push((c?'✔ ':'✘ ')+n+(d?' · '+d:''));};
app.on('ready',()=>setTimeout(async()=>{
  try{
    const main=BrowserWindow.getAllWindows().find(w=>w.getTitle().includes('Asistente')||w.webContents.getURL().endsWith('index.html'));
    ok('Ventana principal de QBIT', !!main);
    ok('La ventana del chat no se pausa en segundo plano', main && main.webContents.getBackgroundThrottling()===false);
    const pet=BrowserWindow.getAllWindows().find(w=>w.getTitle()==='Mascota QBIT');
    ok('La mascota no se pausa en segundo plano', !pet || pet.webContents.getBackgroundThrottling()===false);
    await main.webContents.executeJavaScript('window.qbitPC.openQbitBrowser("qbit://home")');
    await wait(2500);
    const browserWin=BrowserWindow.getAllWindows().find(w=>w.getTitle().includes('QBIT Browser'));
    ok('Abrir QBIT Browser desde el chat', !!browserWin, browserWin&&browserWin.getTitle());
    const r=await main.webContents.executeJavaScript('window.qbitPC.browserAction({action:"navigate",url:"qbit://about"})');
    await wait(1200);
    const tabs=await main.webContents.executeJavaScript('window.qbitPC.browserAction({action:"list_tabs"})');
    ok('Control del navegador desde el chat (navigate + list_tabs)', /qbit:\/\/about/.test(tabs.message), r.message);
    // Conector: QBIT Extension integrada debe conectarse sola al puerto 17614
    let connected=false;
    for(let i=0;i<40&&!connected;i++){ await wait(250); connected=await main.webContents.executeJavaScript('window.qbitPC.getConnectorStatus().then(s=>s.connected)').catch(()=>null); }
    ok('QBIT Extension integrada se conecta al conector de QBIT', connected===true, String(connected));
    // Segunda extensión (como la de Chrome) conectada al mismo tiempo que la integrada.
    const WebSocket=require('ws');
    const ext=new WebSocket('ws://127.0.0.1:17614/qbit-extension',{headers:{Origin:'chrome-extension://'+'k'.repeat(32)}});
    await new Promise((res,rej)=>{ext.on('open',res);ext.on('error',rej);});
    ext.send(JSON.stringify({type:'hello',role:'qbit-extension',version:'1.5.59'}));
    ext.on('message',raw=>{const m=JSON.parse(raw);if(m.type==='dispatch_ai')ext.send(JSON.stringify({type:'ai_result',id:m.id,ok:true,answer:'respuesta externa',provider:'Prueba'}));});
    await wait(1500);
    const stillBoth=await main.webContents.executeJavaScript('window.qbitPC.getConnectorStatus().then(s=>s.connected)');
    ok('Dos extensiones conectadas a la vez sin desconectarse', ext.readyState===1 && stillBoth===true);
    const ans=await main.webContents.executeJavaScript('window.qbitPC.askBrowserAI("hola")');
    ok('Las consultas de IA van a la extensión externa (Chrome)', ans && ans.answer==='respuesta externa', JSON.stringify(ans));
    ext.close(); await wait(500);
    const after=await main.webContents.executeJavaScript('window.qbitPC.getConnectorStatus().then(s=>s.connected)');
    ok('Al cerrarse la externa, sigue conectada la integrada', after===true);
    browserWin.minimize(); await wait(300);
    const page=webContents.getAllWebContents().find(w=>w.getURL().startsWith('qbit://about'));
    const t0=await page.executeJavaScript('performance.now()'); await page.executeJavaScript('window.__t=0;setInterval(()=>window.__t++,100)'); await wait(2000);
    const ticks=await page.executeJavaScript('window.__t');
    ok('El navegador minimizado sigue activo', ticks>=15, ticks+' ticks en 2 s');
    await main.webContents.executeJavaScript('window.__m=0;setInterval(()=>window.__m++,100)'); main.minimize(); await wait(2000);
    const m=await main.webContents.executeJavaScript('window.__m');
    ok('El chat minimizado sigue activo', m>=15, m+' ticks en 2 s');
  }catch(e){ out.push('✘ ERROR '+(e.stack||e)); }
  console.log('INTEG\n'+out.join('\n'));
  app.exit(out.some(l=>l.startsWith('✘'))?1:0);
},4000));
require(require('path').join(__dirname,'..','..','windows','electron','main.cjs'));
