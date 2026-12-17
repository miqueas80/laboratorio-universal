import {createHash} from 'node:crypto';
import {mkdirSync,readFileSync,readdirSync,statSync,writeFileSync} from 'node:fs';
import {dirname,join,relative,resolve,sep} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

export const EXCLUDED_DIRS=new Set(['.git','.github','dist','node_modules','scripts','tests']);
export const EXCLUDED_FILES=new Set(['package.json','package-lock.json','.gitignore']);
// Binarios pesados de modelos: solo van en la variante completa.
export const MODEL_BINARY=/^offline\/v1\/(vision|voice)\/.*\.(onnx|wasm|tar\.gz)$/;
export const VARIANTS={full:{suffix:'',includeModels:true},lite:{suffix:'-Lite',includeModels:false}};
const FIXED_DOS_TIME=0;
const FIXED_DOS_DATE=((2026-1980)<<9)|(12<<5)|17;

export function listDistributionFiles(root,excludeDir=null,variant='full'){
  const includeModels=VARIANTS[variant]?.includeModels??true;
  const files=[];
  const walk=dir=>{
    for(const entry of readdirSync(dir,{withFileTypes:true})){
      const abs=join(dir,entry.name);
      const rel=relative(root,abs).split(sep).join('/');
      if(entry.isDirectory()){
        if(!EXCLUDED_DIRS.has(entry.name) && !entry.name.startsWith('dist-') && resolve(abs)!==excludeDir) walk(abs);
      }else if(entry.isFile() && !EXCLUDED_FILES.has(rel) && (includeModels || !MODEL_BINARY.test(rel))){
        files.push(rel);
      }
    }
  };
  walk(root);
  return files.sort();
}

const CRC_TABLE=Array.from({length:256},(_,n)=>{
  let c=n;
  for(let k=0;k<8;k++) c=(c&1)?(0xedb88320^(c>>>1)):(c>>>1);
  return c>>>0;
});
export function crc32(buffer){
  let crc=0xffffffff;
  for(const byte of buffer) crc=CRC_TABLE[(crc^byte)&0xff]^(crc>>>8);
  return (crc^0xffffffff)>>>0;
}

export function createStoredZip(entries){
  const chunks=[];
  const central=[];
  let offset=0;
  for(const {name,data} of entries){
    const nameBuffer=Buffer.from(name,'utf8');
    const crc=crc32(data);
    const local=Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50,0);
    local.writeUInt16LE(20,4);
    local.writeUInt16LE(0x0800,6); // UTF-8 names
    local.writeUInt16LE(0,8); // stored, no compression: deterministic and dependency-free
    local.writeUInt16LE(FIXED_DOS_TIME,10);
    local.writeUInt16LE(FIXED_DOS_DATE,12);
    local.writeUInt32LE(crc,14);
    local.writeUInt32LE(data.length,18);
    local.writeUInt32LE(data.length,22);
    local.writeUInt16LE(nameBuffer.length,26);
    local.writeUInt16LE(0,28);
    chunks.push(local,nameBuffer,data);

    const header=Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50,0);
    header.writeUInt16LE(20,4);
    header.writeUInt16LE(20,6);
    header.writeUInt16LE(0x0800,8);
    header.writeUInt16LE(0,10);
    header.writeUInt16LE(FIXED_DOS_TIME,12);
    header.writeUInt16LE(FIXED_DOS_DATE,14);
    header.writeUInt32LE(crc,16);
    header.writeUInt32LE(data.length,20);
    header.writeUInt32LE(data.length,24);
    header.writeUInt16LE(nameBuffer.length,28);
    header.writeUInt32LE(offset,42);
    central.push(header,nameBuffer);
    offset+=local.length+nameBuffer.length+data.length;
  }
  const centralSize=central.reduce((sum,chunk)=>sum+chunk.length,0);
  const end=Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50,0);
  end.writeUInt16LE(entries.length,8);
  end.writeUInt16LE(entries.length,10);
  end.writeUInt32LE(centralSize,12);
  end.writeUInt32LE(offset,16);
  return Buffer.concat([...chunks,...central,end]);
}

export function buildDistribution(root,outDir=join(root,'dist'),variant='full'){
  if(!VARIANTS[variant]) throw new Error(`Variante desconocida: ${variant}`);
  const names=listDistributionFiles(root,resolve(outDir),variant);
  const entries=names.map(name=>({name,data:readFileSync(join(root,name))}));
  const manifest={
    product:'NEXUS-X — Edición Institucional',
    generatedFrom:'main',
    variant,
    files:entries.map(({name,data})=>({
      path:name,
      bytes:data.length,
      sha256:createHash('sha256').update(data).digest('hex')
    }))
  };
  entries.push({name:'DISTRIBUTION-MANIFEST.json',data:Buffer.from(JSON.stringify(manifest,null,2)+'\n')});
  entries.sort((a,b)=>a.name.localeCompare(b.name));
  const zip=createStoredZip(entries);
  const sha256=createHash('sha256').update(zip).digest('hex');
  mkdirSync(outDir,{recursive:true});
  const zipName=`NEXUS-X-Universal${VARIANTS[variant].suffix}.zip`;
  const zipPath=join(outDir,zipName);
  writeFileSync(zipPath,zip);
  writeFileSync(zipPath+'.sha256',`${sha256}  ${zipName}\n`);
  return {zipPath,sha256,variant,files:entries.map(entry=>entry.name),bytes:zip.length};
}

const isMain=process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href;
if(isMain){
  const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
  const variant=process.argv.includes('--lite')?'lite':'full';
  const result=buildDistribution(root,join(root,'dist'),variant);
  console.log(`Variante: ${result.variant}`);
  console.log(`ZIP: ${result.zipPath}`);
  console.log(`Archivos: ${result.files.length}`);
  console.log(`Bytes: ${result.bytes}`);
  console.log(`SHA-256: ${result.sha256}`);
}
