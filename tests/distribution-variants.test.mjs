import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildDistribution,MODEL_BINARY} from '../scripts/build-distribution.mjs';
import {verifyDistribution} from '../scripts/verify-distribution.mjs';
function fixture(){
 const root=mkdtempSync(join(tmpdir(),'nexus-dist-'));
 const files={'index.html':'<html></html>','app.js':'','styles.css':'','sw.js':'','manifest.webmanifest':'{}','config.js':'',
 'inventory.json':JSON.stringify({recordCount:0,records:[]}),
 'catalogo_maestro.json':JSON.stringify({sheets:{Hoja1:{rows:[]}}}),
 'documents-manifest.json':JSON.stringify({documents:[]}),
 'offline/v1/vision/mobileclip-s0.onnx':'modelo-vision',
 'offline/v1/voice/vosk-es.tar.gz':'modelo-voz',
 'offline/v1/vision/prototypes.json':'{}'};
 for(const [name,data] of Object.entries(files)){mkdirSync(join(root,name,'..'),{recursive:true});writeFileSync(join(root,name),data);}
 return root;
}
test('variante completa incluye modelos y verifica',()=>{
 const root=fixture(); const r=buildDistribution(root,join(root,'dist'),'full');
 assert.ok(r.files.some(f=>MODEL_BINARY.test(f)));
 const v=verifyDistribution(r.zipPath); assert.equal(v.variant,'full'); assert.equal(v.modelFiles,2);
});
test('variante liviana excluye modelos pesados y verifica',()=>{
 const root=fixture(); const r=buildDistribution(root,join(root,'dist'),'lite');
 assert.ok(!r.files.some(f=>MODEL_BINARY.test(f)));
 assert.ok(r.files.includes('offline/v1/vision/prototypes.json'));
 const v=verifyDistribution(r.zipPath); assert.equal(v.variant,'lite'); assert.equal(v.modelFiles,0);
});
