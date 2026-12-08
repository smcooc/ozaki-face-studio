// 写真本体と台帳を同じトランザクションで保存。検索では写真Blobを読み込まない。
const DB_NAME='ozaki-sim-cases', STORE='cases', INDEX='case-index';
/**
 * 写真・スキャンの大きさと形式（Blob の size と type だけ。中身は読まない）。バックアップに入るかの判定
 * （backup.js の checkCaseBackup・checkIndexedCase）に使い、台帳の索引にも入れて、一覧では写真を読まずに印を出す。
 * 2026-12-08（点検 B11）より前に保存した索引の行には無い（判定は「分からない」になり、印を出さない）。
 * 索引に足すだけなので IndexedDB の版は上げない（版を上げると、開いたままの旧版のタブが台帳を開けなくなる）。
 */
export const CASE_SIZES_VERSION=1;
const blobInfo=b=>b instanceof Blob?{size:b.size,type:b.type}:null;
const blobsOf=(o,f)=>Object.fromEntries(Object.entries(o&&typeof o==='object'?o:{}).filter(([,b])=>b instanceof Blob).map(([k,b])=>[k,f(b)]));
export function caseSizes(r) {
  const c=r?.capture&&typeof r.capture==='object'?r.capture:null;
  return {v:CASE_SIZES_VERSION,photo:blobInfo(r?.photo),profile:r?.profile?{photo:blobInfo(r.profile.photo)}:null,original:blobInfo(r?.originalPhoto),
    capture:c?{photos:blobsOf(c.photos,blobInfo),originals:blobsOf(c.originalPhotos,b=>b.size),scan:c.scan?.blob instanceof Blob?c.scan.blob.size:null}:null};
}
function summary(r) { return {id:r.id,label:r.label,savedAt:r.savedAt,thumb:r.thumb,preset:r.preset,clinical:r.clinical||null,
  saveUid:r.saveUid, captureViews:Object.keys(r.capture?.photos||{}),hasScan:!!r.capture?.scan,sizes:caseSizes(r)}; }
function openDB() {return new Promise((resolve,reject)=>{
  const req=indexedDB.open(DB_NAME,2);
  req.onupgradeneeded=()=>{const db=req.result;
    if(!db.objectStoreNames.contains(STORE))db.createObjectStore(STORE,{keyPath:'id',autoIncrement:true});
    if(!db.objectStoreNames.contains(INDEX)) {
      const index=db.createObjectStore(INDEX,{keyPath:'id'});index.createIndex('patientId','clinical.patientId');index.createIndex('caseUid','clinical.caseUid');
      const cursor=req.transaction.objectStore(STORE).openCursor();cursor.onsuccess=()=>{const c=cursor.result;if(c){index.put(summary(c.value));c.continue();}};
    }
  };req.onsuccess=()=>{req.result.onversionchange=()=>req.result.close();resolve(req.result);};req.onerror=()=>reject(req.error);
  req.onblocked=()=>reject(new Error('別のタブを閉じてから再試行してください。'));
});}
async function transaction(mode,action) {const db=await openDB();return new Promise((resolve,reject)=>{
  const tx=db.transaction([STORE,INDEX],mode);let result;
  tx.oncomplete=()=>{db.close();resolve(result);};tx.onerror=tx.onabort=()=>{db.close();reject(tx.error||new Error('症例保存が中断されました。'));};
  try{action(tx.objectStore(STORE),tx.objectStore(INDEX),value=>{result=value;});}catch(e){tx.abort();reject(e);}
});}
export function saveCase(record) {return transaction('readwrite',(store,index,done)=>{
  const entry={...record,savedAt:Date.now(),saveUid:crypto.randomUUID()}, req=store.add(entry);req.onsuccess=()=>{index.put(summary({...entry,id:req.result}));done(req.result);};
});}
// 同じ ZIP を別のタブから同時に読んでも、照合と保存が同じトランザクションで順番に走る。
export function restoreCase(record, matches) {
  return transaction('readwrite', (store, index, done) => {
    const request = index.getAll();
    request.onsuccess = () => {
      const existing = request.result.filter(matches);
      if (existing.length) {
        if (existing.length !== 1 || !record.originalPhoto?.size) { done(false); return; }
        const found = store.get(existing[0].id);
        found.onsuccess = () => {
          const current = found.result;
          if (!current || current.originalPhoto?.size) { done(false); return; }
          const updated = { ...current, originalPhoto: record.originalPhoto };
          store.put(updated);
          index.put(summary(updated));   // 補った撮影元の大きさを索引にも入れる（台帳の印。2026-12-08 B11）
          done(true);
        };
        return;
      }
      const { id, ...entry } = record;
      const add = store.add(entry);
      add.onsuccess = () => { index.put(summary({ ...entry, id: add.result })); done(true); };
    };
  });
}
/**
 * 索引の行を、保存されている完全レコードから作り直す（大きさの記録 sizes が無い、この版より前の行のため）。
 * バックアップを作る前に、症例を読んだついでに呼ぶ（backup-ui.js）。同じトランザクションで読み直すので、
 * 消えた症例の行は作らない（索引だけの行を残さない）。戻り値は作り直した行の数。
 */
export function refreshCaseSizes(ids) {
  const list=[...new Set((Array.isArray(ids)?ids:[]).filter(id=>id!=null))];
  if(!list.length) return Promise.resolve(0);
  return transaction('readwrite',(store,index,done)=>{
    let left=list.length, updated=0;
    for(const id of list){const req=store.get(id);req.onsuccess=()=>{if(req.result){index.put(summary(req.result));updated++;}if(--left===0)done(updated);};}
  });
}
export function listCases() {return transaction('readonly',(_store,index,done)=>{const req=index.getAll();req.onsuccess=()=>done(req.result.sort((a,b)=>b.savedAt-a.savedAt));});}

let caseDateFormatter;
export function formatCaseDate(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return date.toString();
  caseDateFormatter ??= new Intl.DateTimeFormat('ja-JP', { dateStyle: 'short', timeStyle: 'short' });
  return caseDateFormatter.format(date);
}
export function getCase(id) {return transaction('readonly',(store,_index,done)=>{const req=store.get(id);req.onsuccess=()=>done(req.result);});}
export function deleteCase(id) {return transaction('readwrite',(store,index)=>{store.delete(id);index.delete(id);});}
