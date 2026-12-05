'use strict';
const $ = id => document.getElementById(id);
const urls = new Set();
const state = {db:null,header:null,key:null,files:[],epoch:0};
const sortId = new Intl.Collator('id',{sensitivity:'base',numeric:true});
let installPrompt;
let lockTimer;
let busyCount = 0;
function msg(text,error=false){
  $('status').textContent = text;
  $('status').dataset.error = String(error);
}
function errorMessage(error){return error?.message || 'Operasi gagal. Coba lagi.';}
function button(label,fn,style=''){
  const node = document.createElement('button');
  node.type = 'button';
  node.className = style;
  node.textContent = label;
  node.addEventListener('click',fn);
  return node;
}
function paragraph(value,style=''){
  const node = document.createElement('p');
  node.className = style;
  node.textContent = value;
  return node;
}
function openDB(){
  return new Promise((resolve,reject) => {
    const scope = new URL('./',location.href).pathname;
    const request = indexedDB.open('berkas-pribadi-offline:' + scope,1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore('records',{keyPath:'item'});
      db.createObjectStore('contents');
      db.createObjectStore('settings');
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(new Error('Penyimpanan perangkat tidak tersedia.'));
    request.onblocked = () => reject(new Error('Tutup tab Berkas Pribadi lain lalu muat ulang.'));
  });
}
function requestResult(request){
  return new Promise((resolve,reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
function transactionDone(transaction){
  return new Promise((resolve,reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = transaction.onerror = () => reject(transaction.error || new Error('Penyimpanan lokal gagal.'));
  });
}
function readState(store,key){
  return requestResult(state.db.transaction(store).objectStore(store).get(key));
}
function setState(key,value){
  const tx = state.db.transaction('settings','readwrite');
  const done = transactionDone(tx);
  tx.objectStore('settings').put(value,key);
  return done;
}
function savePacket(packet){
  const tx = state.db.transaction(['settings','records','contents'],'readwrite');
  const done = transactionDone(tx);
  const settings = tx.objectStore('settings');
  const current = settings.get('vault');
  let conflict = false;
  current.onsuccess = () => {
    if (current.result && !sameHeader(current.result,packet.vault)) {
      conflict = true;
      tx.abort();
      return;
    }
    if (!current.result) settings.put(packet.vault,'vault');
    tx.objectStore('records').put({item:packet.item,meta:packet.meta,location:packet.location});
    tx.objectStore('contents').put(packet.content,packet.item);
  };
  return done.catch(error => {
    if (conflict) throw new Error('Paket ini berasal dari arsip lain.');
    throw error;
  });
}
function sameHeader(a,b){
  return a.id === b.id && a.salt === b.salt && a.proof.iv === b.proof.iv && a.proof.data === b.proof.data;
}
function revokeUrls(){
  for (const url of urls) URL.revokeObjectURL(url);
  urls.clear();
}
function closeDialog(){if ($('dialog').open) $('dialog').close();}
function closeButton(){return button('Tutup',closeDialog);}
function dialog(title,...children){
  $('dialog-title').textContent = title;
  $('dialog-body').replaceChildren(...children);
  if (!$('dialog').open) $('dialog').showModal();
}
$('dialog').addEventListener('close',() => {
  if ($('dialog').open) return;
  revokeUrls();
  $('dialog-body').replaceChildren();
});
function lockedView(){
  $('archive').hidden = $('lock').hidden = true;
  $('welcome').hidden = !!state.header;
  $('unlock').hidden = !state.header;
}
function lock(){
  state.epoch++;
  state.key = null;
  state.files = [];
  $('password').value = $('query').value = '';
  $('list').replaceChildren();
  closeDialog();
  revokeUrls();
  lockedView();
  msg('Arsip terkunci.');
}
function bump(){
  clearTimeout(lockTimer);
  lockTimer = setTimeout(() => {if (state.key) lock();},5*60*1000);
}
for (const event of ['pointerdown','keydown']) document.addEventListener(event,bump,{passive:true});
addEventListener('pagehide',() => {if (state.key) lock();});
function current(epoch){return state.key && state.epoch === epoch;}
async function readRecords(){
  const epoch = state.epoch;
  const key = state.key;
  const header = state.header;
  const list = await requestResult(state.db.transaction('records').objectStore('records').getAll());
  const result = [];
  let invalid = 0;
  for (const row of list) {
    try {
      const meta = await Vault.readMeta(key,header,row.item,row.meta);
      const location = await Vault.openText(key,header,row.item,'path',row.location);
      result.push({...meta,item:row.item,location});
    } catch (_) { invalid++; }
  }
  if (!current(epoch)) return;
  state.files = result;
  $('archive').hidden = $('lock').hidden = false;
  $('unlock').hidden = $('welcome').hidden = true;
  render();
  msg(invalid ? invalid+' salinan rusak dan gagal dibuka.' : '',invalid>0);
}
function render(){
  const value = $('query').value.toLocaleLowerCase('id').trim();
  const files = state.files.filter(row => (row.name+' '+row.location).toLocaleLowerCase('id').includes(value));
  $('count').textContent = files.length+' berkas';
  $('list').replaceChildren(...files.sort((a,b) => sortId.compare(a.name,b.name)).map(row => {
    const article = document.createElement('article');
    article.className = 'item';
    const info = document.createElement('div');
    info.className = 'info';
    const name = document.createElement('strong');
    name.textContent = row.name;
    info.append(name,paragraph((row.location || 'Semua folder')+' · '+Math.ceil(row.size/1024)+' KB','meta'));
    const actions = document.createElement('div');
    actions.className = 'actions';
    actions.append(button('Buka',e=>guard(e.currentTarget,()=>openRecord(row))),
      button('Hapus salinan',() => askRemove(row)));
    article.append(info,actions);
    return article;
  }));
  if (!files.length) $('list').append(paragraph('Tidak ada berkas yang cocok.','empty'));
}
async function guard(element,job){
  if (element.disabled || busyCount || !state.db) return;
  element.disabled = true;
  busyCount++;
  try { await job(); } catch (error) { msg(errorMessage(error),true); }
  finally { busyCount--; element.disabled = false; }
}
async function openRecord(row){
  const epoch = state.epoch;
  const key = state.key;
  const header = state.header;
  const encrypted = await readState('contents',row.item);
  if (!encrypted) throw new Error('Salinan sudah dihapus.');
  const bytes = await Vault.open(key,header,row.item,'content',encrypted);
  if (!current(epoch)) return;
  if (bytes.byteLength !== row.size) throw new Error('Ukuran salinan tidak cocok.');
  const mime = Vault.mimeFor(row.name);
  const url = URL.createObjectURL(new Blob([bytes],{type:mime}));
  urls.add(url);
  const children = [];
  if (mime.startsWith('image/')) {
    const img = document.createElement('img');
    img.src = url;
    img.alt = row.name;
    img.className = 'preview-image';
    children.push(img);
  }
  for (const open of (mime === 'application/pdf' ? [true,false] : [false])) {
    const link = document.createElement('a');
    link.className = open ? 'button' : 'button primary';
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = open ? 'Buka PDF' : 'Unduh salinan';
    if (!open) link.download = row.name;
    children.push(link);
  }
  dialog(row.name,...children,closeButton());
}
function askRemove(row){
  dialog('Hapus salinan offline?',paragraph(row.name+' akan dihapus dari perangkat ini.'),
    button('Hapus',e => guard(e.currentTarget,async () => {
      const tx = state.db.transaction(['records','contents'],'readwrite');
      const done = transactionDone(tx);
      tx.objectStore('records').delete(row.item);
      tx.objectStore('contents').delete(row.item);
      await done;
      closeDialog();
      await readRecords();
      msg('Salinan offline dihapus.');
    }),'primary'),closeButton());
}
async function importPackets(files,pass){
  const epoch = state.epoch;
  let header = state.header;
  let key = state.key;
  let imported = 0;
  const failures = [];
  for (const source of files) {
    try {
      const packet = await Vault.readPackage(source);
      if (header && !sameHeader(header,packet.vault)) throw new Error('Paket ini berasal dari arsip lain.');
      const actualHeader = header || packet.vault;
      const actualKey = key || await Vault.unlock(pass,actualHeader);
      const meta = await Vault.readMeta(actualKey,actualHeader,packet.item,packet.meta);
      await Vault.openText(actualKey,actualHeader,packet.item,'path',packet.location);
      const bytes = await Vault.open(actualKey,actualHeader,packet.item,'content',packet.content);
      if (bytes.byteLength !== meta.size) throw new Error('Ukuran salinan tidak cocok.');
      if (epoch !== state.epoch) return;
      await savePacket(packet);
      header = actualHeader;
      key = actualKey;
      imported++;
    } catch (error) { failures.push(errorMessage(error)); }
  }
  if (imported) state.header = header;
  if (epoch !== state.epoch) return;
  if (imported) {
    state.key = key;
    bump();
    closeDialog();
    try { await navigator.storage?.persist?.(); } catch (_) {}
    await readRecords();
  }
  if (epoch === state.epoch) {
    const distinct = [...new Set(failures)];
    msg((imported ? imported+' paket disimpan offline. ' : '')+distinct.join(' '),distinct.length>0);
  }
}
$('files').onchange = event => {
  const files = [...event.target.files];
  event.target.value = '';
  if (!files.length) return;
  if (state.key) {
    guard($('import'),() => importPackets(files,''));
    return;
  }
  const form = document.createElement('form');
  const field = document.createElement('input');
  field.type = 'password';
  field.autocomplete = 'current-password';
  field.required = true;
  field.maxLength = 256;
  const label = document.createElement('label');
  label.textContent = 'Master password arsip';
  label.append(field);
  const submit = button('Verifikasi & impor',()=>{},'primary');
  submit.type = 'submit';
  const detail = paragraph('','hint');
  detail.setAttribute('role','status');
  form.append(label,detail,submit,closeButton());
  form.addEventListener('submit',event => {
    event.preventDefault();
    guard(submit,async () => {
      detail.textContent = 'Memeriksa paket…';
      const pass = field.value;
      field.value = '';
      await importPackets(files,pass);
      if (form.isConnected) detail.textContent = $('status').textContent;
    });
  });
  dialog('Impor paket offline',form);
};
$('unlock-form').onsubmit = event => {
  event.preventDefault();
  const submit = event.currentTarget.querySelector('button');
  guard(submit,async () => {
    const pass = $('password').value;
    $('password').value = '';
    state.key = await Vault.unlock(pass,state.header);
    bump();
    await readRecords();
  });
};
function setCloudLink(value){
  const link = $('cloud-link');
  link.hidden = !value;
  link.href = value || 'about:blank';
}
$('connect').onclick = () => {
  const form = document.createElement('form');
  const label = document.createElement('label');
  label.textContent = 'URL web app Apps Script';
  const input = document.createElement('input');
  input.type = 'url';
  input.required = true;
  input.value = $('cloud-link').hidden ? '' : $('cloud-link').href;
  label.append(input);
  const submit = button('Simpan link',()=>{},'primary');
  submit.type = 'submit';
  const detail = paragraph('','hint');
  form.append(label,detail,submit,closeButton());
  form.onsubmit = event => {
    event.preventDefault();
    guard(submit,async () => {
      const url = new URL(input.value);
      if (url.origin !== 'https://script.google.com' ||
          !/^\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(url.pathname)) {
        detail.textContent = 'Gunakan URL https://script.google.com/macros/s/.../exec dari Deploy.';
        return;
      }
      const value = url.origin + url.pathname;
      await setState('cloud',value);
      setCloudLink(value);
      closeDialog();
    });
  };
  dialog('Hubungkan arsip online',form);
};
$('import').onclick = () => $('files').click();
$('lock').onclick = lock;
$('query').oninput = render;
addEventListener('beforeinstallprompt',event => {
  event.preventDefault();
  installPrompt = event;
  $('install').hidden = false;
});
$('install').onclick = async () => {
  if (!installPrompt) return;
  await installPrompt.prompt();
  installPrompt = null;
  $('install').hidden = true;
};

async function boot(){
  try {
    state.db = await openDB();
    state.header = await readState('settings','vault');
    if (state.header && !Vault.validHeader(state.header)) throw new Error('Identitas arsip lokal tidak valid.');
    setCloudLink(await readState('settings','cloud'));
    lockedView();
    msg('');
  } catch (error) {msg(errorMessage(error),true);}
}
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {
    $('install').hidden = true;
    msg('Halaman belum siap untuk dipakai offline. Muat ulang saat online.',true);
  });
}
boot();
