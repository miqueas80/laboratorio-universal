import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const source=readFileSync(resolve(root,'core/institutional-context.js'),'utf8');
const app=readFileSync(resolve(root,'app.js'),'utf8');
const sw=readFileSync(resolve(root,'sw.js'),'utf8');
function makeContext(){
  const sandbox={console,URL,setTimeout,clearTimeout,
    location:{href:'https://escuela.example/nexus/',hostname:'escuela.example',pathname:'/nexus/'},
    navigator:{onLine:true},
    document:{querySelector:()=>null,querySelectorAll:()=>[],addEventListener:()=>{}}};
  sandbox.globalThis=sandbox; vm.createContext(sandbox); vm.runInContext(source,sandbox);
  return sandbox.NexusInstitutionalContext.createInstitutionalContext({
    DOM:sandbox.document,location:sandbox.location,
    localStorage:{getItem:()=>null,setItem:()=>{},removeItem:()=>{}},
    navigator:sandbox.navigator,config:{},installScope:'test',storePrefix:'test:',appVersion:'test'});
}
test('salir de Lens apaga la cámara y salir de QR apaga QR',()=>{
  const ctx=makeContext(); let lensStops=0,qrStops=0;
  ctx.stopLensCamera=()=>lensStops++; ctx.stopQr=()=>qrStops++;
  ctx.setView('lens'); assert.equal(lensStops,0); assert.equal(qrStops,1);
  ctx.setView('dashboard'); assert.equal(lensStops,1);
  ctx.setView('qr'); assert.equal(lensStops,2); assert.equal(qrStops,2);
  ctx.setView('inventory'); assert.equal(qrStops,3);
});
test('ocultar o cerrar la página apaga las cámaras',()=>{
  assert.match(app,/visibilitychange/);
  assert.match(app,/pagehide/);
  assert.match(app,/ctx\.stopLensCamera\(\)/);
});
test('versión app y service worker sincronizadas',()=>{
  assert.equal(app.match(/APP_VERSION = '([^']+)'/)[1],sw.match(/VERSION='([^']+)'/)[1]);
});
