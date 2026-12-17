import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const contextSource=readFileSync(resolve(root,'core/institutional-context.js'),'utf8');
const appSource=readFileSync(resolve(root,'app.js'),'utf8');
const swSource=readFileSync(resolve(root,'sw.js'),'utf8');

function makeContext(storage){
  const sandbox={
    console,
    URL,
    setTimeout,
    clearTimeout,
    location:{href:'https://escuela.example/nexus/',hostname:'escuela.example',pathname:'/nexus/'},
    navigator:{onLine:true},
    document:{querySelector:()=>null,querySelectorAll:()=>[],addEventListener:()=>{}}
  };
  sandbox.globalThis=sandbox;
  vm.createContext(sandbox);
  vm.runInContext(contextSource,sandbox);
  return sandbox.NexusInstitutionalContext.createInstitutionalContext({
    DOM:sandbox.document,
    location:sandbox.location,
    localStorage:storage,
    navigator:sandbox.navigator,
    config:{},
    installScope:'test',
    storePrefix:'test:',
    appVersion:'test'
  });
}

test('la lectura estricta no confunde un error con datos ausentes',()=>{
  const ctx=makeContext({
    getItem(){throw Object.assign(new Error('denied'),{name:'SecurityError'});},
    setItem(){},
    removeItem(){}
  });
  assert.equal(ctx.readStorage('clave'),null);
  assert.throws(()=>ctx.readStorageStrict('clave'),/no permite guardar datos locales/);
});

test('un JSON corrupto se preserva antes de devolver el fallback',()=>{
  const data=new Map([['test:nexus_x_calendar_v1','{corrupto']]);
  const ctx=makeContext({
    getItem:key=>data.has(key)?data.get(key):null,
    setItem:(key,value)=>data.set(key,value),
    removeItem:key=>data.delete(key)
  });
  assert.deepEqual(ctx.readJsonStorage('nexus_x_calendar_v1',[]),[]);
  assert.equal(data.get('test:nexus_x_calendar_v1'),'{corrupto');
  assert.equal(data.get('test:nexus_x_calendar_v1_corrupt_backup_v1'),'{corrupto');
});

test('loadMaster usa lectura estricta y no instala base vacía ante error',()=>{
  assert.match(appSource,/raw = readStorageStrict\(DB_KEY\)/);
  assert.match(appSource,/no se modificó ningún dato/);
});

test('versión de app y service worker sincronizadas',()=>{
  const appVersion=appSource.match(/APP_VERSION = '([^']+)'/)[1];
  const swVersion=swSource.match(/VERSION='([^']+)'/)[1];
  assert.equal(appVersion,swVersion);
});
