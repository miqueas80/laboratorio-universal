import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {crc32,MODEL_BINARY} from './build-distribution.mjs';

export function readStoredZip(buffer){
  const entries=new Map();
  let offset=0;
  while(offset+30<=buffer.length && buffer.readUInt32LE(offset)===0x04034b50){
    const method=buffer.readUInt16LE(offset+8);
    const crc=buffer.readUInt32LE(offset+14);
    const size=buffer.readUInt32LE(offset+18);
    const nameLength=buffer.readUInt16LE(offset+26);
    const extraLength=buffer.readUInt16LE(offset+28);
    const nameStart=offset+30;
    const dataStart=nameStart+nameLength+extraLength;
    const name=buffer.subarray(nameStart,nameStart+nameLength).toString('utf8');
    const data=buffer.subarray(dataStart,dataStart+size);
    if(method!==0) throw new Error(`Método ZIP no soportado en ${name}: ${method}`);
    if(crc32(data)!==crc) throw new Error(`CRC inválido en ${name}`);
    entries.set(name,Buffer.from(data));
    offset=dataStart+size;
  }
  if(entries.size===0) throw new Error('ZIP sin entradas legibles');
  return entries;
}

export function verifyDistribution(zipPath){
  const zip=readFileSync(zipPath);
  const entries=readStoredZip(zip);
  const required=['index.html','app.js','styles.css','sw.js','manifest.webmanifest','config.js','inventory.json','catalogo_maestro.json','documents-manifest.json','DISTRIBUTION-MANIFEST.json'];
  for(const name of required){
    if(!entries.has(name)) throw new Error(`Falta ${name} en el paquete`);
  }
  for(const name of entries.keys()){
    if(name.startsWith('.git/')||name.startsWith('tests/')||name.startsWith('scripts/')||name.startsWith('.github/')){
      throw new Error(`Archivo de desarrollo dentro del paquete: ${name}`);
    }
    if(/\.(pdf|docx|xlsx|xls|csv)$/i.test(name)){
      throw new Error(`Documento institucional dentro del paquete: ${name}`);
    }
  }
  const inventory=JSON.parse(entries.get('inventory.json').toString('utf8'));
  if(inventory.recordCount!==0||inventory.records.length!==0) throw new Error('El inventario distribuido no está vacío');
  const catalog=JSON.parse(entries.get('catalogo_maestro.json').toString('utf8'));
  if(catalog.sheets.Hoja1.rows.length!==0) throw new Error('El catálogo distribuido no está vacío');
  const documents=JSON.parse(entries.get('documents-manifest.json').toString('utf8'));
  if(documents.documents.length!==0) throw new Error('La biblioteca distribuida no está vacía');

  const manifest=JSON.parse(entries.get('DISTRIBUTION-MANIFEST.json').toString('utf8'));
  for(const file of manifest.files){
    const data=entries.get(file.path);
    if(!data) throw new Error(`El manifiesto cita un archivo ausente: ${file.path}`);
    const sha256=createHash('sha256').update(data).digest('hex');
    if(sha256!==file.sha256||data.length!==file.bytes) throw new Error(`Hash o tamaño distinto en ${file.path}`);
  }
  const variant=manifest.variant||'full';
  const modelFiles=[...entries.keys()].filter(name=>MODEL_BINARY.test(name));
  if(variant==='lite'&&modelFiles.length) throw new Error(`La variante lite contiene modelos pesados: ${modelFiles.join(', ')}`);
  if(variant==='full'&&modelFiles.length===0) throw new Error('La variante completa no contiene modelos');
  const sha256=createHash('sha256').update(zip).digest('hex');
  return {files:entries.size,bytes:zip.length,sha256,variant,modelFiles:modelFiles.length};
}

const isMain=process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href;
if(isMain){
  const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
  const zipPath=process.argv[2]?resolve(process.argv[2]):join(root,'dist','NEXUS-X-Universal.zip');
  const result=verifyDistribution(zipPath);
  console.log(`Paquete válido (${result.variant}): ${result.files} archivos, ${result.bytes} bytes, ${result.modelFiles} modelos`);
  console.log(`SHA-256: ${result.sha256}`);
}
