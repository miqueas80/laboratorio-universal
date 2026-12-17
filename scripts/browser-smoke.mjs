import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {mkdtempSync,readFileSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,extname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
import {existsSync} from 'node:fs';
const chrome=process.env.CHROME_BIN||['google-chrome','google-chrome-stable','chromium','chromium-browser'].find(c=>existsSync('/usr/bin/'+c))||'google-chrome';
const types={'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.css':'text/css','.json':'application/json','.webmanifest':'application/manifest+json','.svg':'image/svg+xml','.png':'image/png','.webp':'image/webp','.wasm':'application/wasm'};

const server=createServer((req,res)=>{
  const pathname=decodeURIComponent(new URL(req.url,'http://localhost').pathname);
  const rel=pathname==='/'?'index.html':pathname.slice(1);
  const path=resolve(root,rel);
  if(!path.startsWith(root)){res.writeHead(403);res.end();return;}
  try{
    const data=readFileSync(path);
    res.writeHead(200,{'content-type':types[extname(path)]||'application/octet-stream','cache-control':'no-store'});
    res.end(data);
  }catch{res.writeHead(404);res.end('not found');}
});
await new Promise(resolvePromise=>server.listen(0,'127.0.0.1',resolvePromise));
const port=server.address().port;
const profile=mkdtempSync(join(tmpdir(),'nexus-smoke-'));
const debugPort=9223;
const browser=spawn(chrome,[
  '--headless=new','--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--no-first-run','--remote-debugging-address=127.0.0.1',
  `--remote-debugging-port=${debugPort}`,`--user-data-dir=${profile}`,'about:blank'
] ,{stdio:['ignore','pipe','pipe']});
let chromeLog='';
browser.stdout.on('data',d=>chromeLog+=d);
browser.stderr.on('data',d=>chromeLog+=d);
browser.on('error',e=>{console.error('No se pudo abrir Chrome ('+chrome+'): '+e.message);process.exit(1);});

const sleep=ms=>new Promise(resolvePromise=>setTimeout(resolvePromise,ms));
async function waitForTarget(){
  for(let i=0;i<50;i++){
    try{
      const targets=await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
      const page=targets.find(target=>target.type==='page');
      if(page) return page;
    }catch{}
    await sleep(200);
  }
  throw new Error('Chrome no abrió el puerto de depuración. Salida: '+chromeLog.slice(-500));
}

let nextId=1;
const pending=new Map();
const target=await waitForTarget();
const socket=new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolvePromise,reject)=>{
  socket.addEventListener('open',resolvePromise,{once:true});
  socket.addEventListener('error',reject,{once:true});
});
socket.addEventListener('message',event=>{
  const message=JSON.parse(event.data);
  if(message.id&&pending.has(message.id)){
    const {resolvePromise,reject}=pending.get(message.id);
    pending.delete(message.id);
    if(message.error) reject(new Error(JSON.stringify(message.error)));
    else resolvePromise(message.result);
  }
});
const send=(method,params={})=>new Promise((resolvePromise,reject)=>{
  const id=nextId++;
  pending.set(id,{resolvePromise,reject});
  socket.send(JSON.stringify({id,method,params}));
});
async function evaluate(expression){
  const result=await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
  if(result.exceptionDetails) throw new Error(result.exceptionDetails.text||'Error evaluando en la página');
  return result.result.value;
}
async function waitForText(text){
  for(let i=0;i<60;i++){
    const body=await evaluate('document.body ? document.body.innerText : ""');
    if(body.includes(text)) return body;
    await sleep(500);
  }
  throw new Error(`No apareció el texto esperado: ${text}`);
}

try{
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Page.navigate',{url:`http://127.0.0.1:${port}/`});
  await waitForText('NEXUS-X');
  const inventory=await evaluate('document.querySelector("#statInventory")?.textContent?.trim()');
  if(inventory!=='0') throw new Error(`Arranque limpio esperado con 0 registros; se leyó: ${inventory}`);
  const swState=await evaluate(`Promise.race([navigator.serviceWorker.ready.then(r=>({ready:true,active:r.active?.state||null})),new Promise(res=>setTimeout(async()=>{const r=await navigator.serviceWorker.getRegistration('./');res({ready:false,installing:r?.installing?.state||null,waiting:r?.waiting?.state||null,active:r?.active?.state||null,caches:await caches.keys()});},15000))])`);
  if(!swState.ready) throw new Error('serviceWorker.ready timeout: '+JSON.stringify(swState));
  await sleep(1500);
  // E2E de arranque con datos sintéticos: el dashboard debe mostrarlos tras recargar.
  await evaluate(`localStorage.setItem('nexus-x-institutional:%2F:nexus_x_inventory_v1', JSON.stringify([{id:'NEXUS-X-0001',record:1,name:'PRUEBA Agua sintética',formula:'H2O',location:'Armario PRUEBA A1'}]))`);
  await send('Page.reload',{ignoreCache:false});
  for(let i=0;i<40;i++){const v=await evaluate('document.querySelector("#statInventory")?.textContent?.trim()');if(v==='1')break;await sleep(500);}
  const seeded=await evaluate('document.querySelector("#statInventory")?.textContent?.trim()');
  if(seeded!=='1') throw new Error(`Arranque con datos sintéticos: se esperaba 1 registro; se leyó: ${seeded}`);
  const diag=await evaluate('document.querySelector("#settingsDiag")?.textContent||""');
  if(diag.includes('"boot": "ERROR"')) throw new Error('El arranque reportó boot ERROR con datos sintéticos');
  await send('Network.emulateNetworkConditions',{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0});
  await send('Page.reload',{ignoreCache:false});
  await waitForText('NEXUS-X');
  const offlineInventory=await evaluate('document.querySelector("#statInventory")?.textContent?.trim()');
  if(offlineInventory!=='1') throw new Error(`Recarga offline inesperada; registros: ${offlineInventory}`);
  console.log('Smoke Chromium OK: arranque limpio, datos sintéticos en dashboard y recarga offline.');
}finally{
  socket.close();
  browser.kill('SIGTERM');
  server.close();
}
