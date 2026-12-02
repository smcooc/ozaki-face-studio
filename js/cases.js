// 写真本体と台帳を同じトランザクションで保存。検索では写真Blobを読み込まない。
const DB_NAME='ozaki-sim-cases', STORE='cases', INDEX='case-index';
function summary(r) { return {id:r.id,label:r.label,savedAt:r.savedAt,thumb:r.thumb,preset:r.preset,clinical:r.clinical||null,
  saveUid:r.saveUid, captureViews:Object.keys(r.capture?.photos||{}),hasScan:!!r.capture?.scan}; }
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
          store.put({ ...current, originalPhoto: record.originalPhoto });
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
export function listCases() {return transaction('readonly',(_store,index,done)=>{const req=index.getAll();req.onsuccess=()=>done(req.result.sort((a,b)=>b.savedAt-a.savedAt));});}
export function getCase(id) {return transaction('readonly',(store,_index,done)=>{const req=store.get(id);req.onsuccess=()=>done(req.result);});}
export function deleteCase(id) {return transaction('readwrite',(store,index)=>{store.delete(id);index.delete(id);});}
