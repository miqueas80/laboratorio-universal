import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
test('Lens y Voz cargan como módulos separados con la misma API',()=>{
 const sandbox={console,setTimeout,clearTimeout,setInterval,clearInterval,URL,
  location:{href:'https://escuela.example/'},navigator:{onLine:true,mediaDevices:{}},
  document:{querySelector:()=>null,querySelectorAll:()=>[],addEventListener:()=>{}}};
 sandbox.globalThis=sandbox; sandbox.window=sandbox;
 sandbox.NexusSecurityIds={escapeHtml:s=>String(s),norm:s=>String(s).toLowerCase(),safeExternalUrl:()=>null,qrExtractId:()=>'',normalizeLensNexusCode:s=>String(s)};
 sandbox.NexusCalendarDomain={resolveNaturalCalendarDate:()=>null,parseNaturalCalendarDraft:()=>null,cleanCalendarTaskText:s=>String(s)};
 vm.createContext(sandbox);
 vm.runInContext(readFileSync(resolve(root,'core/voice.js'),'utf8'),sandbox);
 vm.runInContext(readFileSync(resolve(root,'core/lens-voice.js'),'utf8'),sandbox);
 const ctx={DOM:sandbox.document,$:()=>null,location:sandbox.location,navigator:sandbox.navigator,
  state:{inventory:[],docs:[]},DOC_DB:'d',DOC_STORE:'s',writeStorage:()=>{},removeStorage:()=>{},
  toast:()=>{},showModal:()=>{},hideModal:()=>{},saveActivity:()=>{},fetchTimeout:async()=>{},setView:()=>{}};
 const mod=sandbox.NexusLensVoice.createLensVoiceModule(ctx);
 for(const fn of ['startLensCamera','stopLensCamera','runNexusLensPipeline','startVoiceRecognition','stopVoiceRecognition','speakText','initVoice'])
  assert.equal(typeof mod[fn],'function',fn);
});
test('voice.js va antes que lens-voice.js en index y service worker',()=>{
 const index=readFileSync(resolve(root,'index.html'),'utf8');
 const sw=readFileSync(resolve(root,'sw.js'),'utf8');
 assert.ok(index.indexOf('core/voice.js')<index.indexOf('core/lens-voice.js'));
 assert.ok(sw.includes("'./core/voice.js'"));
});
test('initVoice no rompe el arranque por referencias a Lens',()=>{
 const voice=readFileSync(resolve(root,'core/voice.js'),'utf8');
 assert.ok(!/(?<![\w.])saveLensVisualReference/.test(voice));
 assert.match(voice,/ctx\.saveLensVisualReference/);
});
