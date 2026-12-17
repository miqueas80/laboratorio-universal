import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildDistribution,listDistributionFiles} from '../scripts/build-distribution.mjs';
import {verifyDistribution} from '../scripts/verify-distribution.mjs';

function fixture(){
  const root=mkdtempSync(join(tmpdir(),'nexus-distribution-'));
  const write=(path,content)=>{mkdirSync(join(root,path,'..'),{recursive:true});writeFileSync(join(root,path),content);};
  write('index.html','<title>NEXUS-X</title>');
  write('app.js','console.log("nexus")');
  write('styles.css','body{}');
  write('sw.js','const VERSION="test"');
  write('manifest.webmanifest','{}');
  write('config.js','globalThis.NEXUS_CONFIG={}');
  write('inventory.json',JSON.stringify({recordCount:0,records:[]}));
  write('catalogo_maestro.json',JSON.stringify({sheets:{Hoja1:{rows:[]}}}));
  write('documents-manifest.json',JSON.stringify({documents:[]}));
  write('offline/v1/vision/mobileclip-s0.onnx','modelo');
  write('tests/no-va.test.mjs','test');
  write('scripts/no-va.mjs','script');
  write('.github/workflows/ci.yml','ci');
  write('package.json','{}');
  return root;
}

test('el paquete excluye desarrollo y conserva la app',()=>{
  const root=fixture();
  const files=listDistributionFiles(root);
  assert.ok(files.includes('index.html'));
  assert.ok(!files.some(file=>file.startsWith('tests/')));
  assert.ok(!files.some(file=>file.startsWith('scripts/')));
  assert.ok(!files.some(file=>file.startsWith('.github/')));
  assert.ok(!files.includes('package.json'));
});

test('el ZIP es reproducible y verificable',()=>{
  const root=fixture();
  const first=buildDistribution(root,join(root,'dist-a'));
  const second=buildDistribution(root,join(root,'dist-b'));
  assert.equal(first.sha256,second.sha256);
  const verified=verifyDistribution(first.zipPath);
  assert.equal(verified.sha256,first.sha256);
  assert.ok(verified.files>=10);
});
