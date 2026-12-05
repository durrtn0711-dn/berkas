const UploadQueue = (() => {
  function entries(files){
    return Array.from(files,file => {
      const name = Vault.normalizeName(file.name);
      const invalid = file.size < 1 ? 'File kosong.' :
        file.size > Vault.LIMIT ? 'Ukuran melebihi 8 MB.' :
        !Vault.mimeFor(name) ? 'Jenis file belum didukung.' : '';
      return {file,name,status:invalid?'invalid':'waiting',detail:invalid,payload:null};
    });
  }
  async function run(rows,{prepare,send,active,update}){
    for (const row of rows) {
      if (!active()) return;
      if (row.status === 'invalid' || row.status === 'done') continue;
      try {
        if (!row.payload) {
          row.status = 'encrypting';
          row.detail = '';
          update();
          row.payload = await prepare(row);
        }
      } catch (error) {
        if (!active()) return;
        row.status = 'failed';
        row.detail = error.message || 'File gagal dibaca.';
        update();
        continue;
      }
      if (!active()) return;
      row.status = 'sending';
      row.detail = '';
      update();
      try {
        await send(row.payload);
      } catch (error) {
        if (!active()) return;
        row.status = 'failed';
        row.detail = error.message || 'Gagal mengunggah file.';
        update();
        return;
      }
      if (!active()) return;
      row.status = 'done';
      row.payload = null;
      update();
    }
  }
  return {entries,run};
})();
const FolderZip = (() => {
  const LIMIT = 100 * 1024 * 1024;
  const encoder = new TextEncoder();
  const table = Uint32Array.from({length:256},(_,number) => {
    for (let bit = 0; bit < 8; bit++) number = number & 1 ? (number >>> 1) ^ 0xedb88320 : number >>> 1;
    return number;
  });
  function checksum(bytes){
    let crc = 0xffffffff;
    for (const byte of bytes) crc = (crc >>> 8) ^ table[(crc ^ byte) & 255];
    return (crc ^ 0xffffffff) >>> 0;
  }
  function clean(value,limit=125){
    let name = Array.from(String(value).normalize('NFKC')
      .replace(/[<>:"/\\|?*\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,'_')
      .trim().replace(/[ .]+$/,'')).slice(0,limit).join('').replace(/[ .]+$/,'');
    if (!name || name === '.' || name === '..') name = 'item';
    if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(\.|$)/i.test(name)) name = '_'+name;
    return name;
  }
  function unique(value,used,preserveExtension=false){
    const name = clean(value,preserveExtension ? 190 : 125);
    const lastDot = name.lastIndexOf('.');
    const extension = preserveExtension && lastDot > 0 ? name.slice(lastDot) : '';
    const stem = clean(extension ? name.slice(0,-extension.length) : name,125-extension.length);
    let selected = stem+extension;
    for (let n = 2; used.has(selected.toLowerCase()); n++) selected = stem+' ('+n+')'+extension;
    used.add(selected.toLowerCase());
    return selected;
  }
  function writer(size){
    const bytes = new Uint8Array(size);
    const view = new DataView(bytes.buffer);
    return {bytes,u16:(offset,value)=>view.setUint16(offset,value,true),u32:(offset,value)=>view.setUint32(offset,value,true)};
  }
  function create(){
    const parts = [], directory = [];
    const empty = new Uint8Array();
    let offset = 0, directorySize = 0, dataSize = 0, count = 0;
    function add(path,data=null,date){
      const folder = data === null;
      const bytes = folder ? empty : new Uint8Array(data);
      const name = encoder.encode(folder ? path+'/' : path);
      dataSize += bytes.length;
      if (dataSize > LIMIT || count >= 65535 || name.length > 65535) throw new Error('Folder melebihi batas ZIP.');
      const crc = checksum(bytes);
      const timestamp = new Date(date);
      const validDate = Number.isFinite(timestamp.getTime()) && timestamp.getFullYear() >= 1980 && timestamp.getFullYear() <= 2107;
      const zipDate = validDate ? (timestamp.getFullYear()-1980)*512+(timestamp.getMonth()+1)*32+timestamp.getDate() : 33;
      const zipTime = validDate ? timestamp.getHours()*2048+timestamp.getMinutes()*32+(timestamp.getSeconds()>>1) : 0;
      const local = writer(30);
      local.u32(0,0x04034b50);
      local.u16(4,20);
      local.u16(6,2048);
      local.u16(10,zipTime);
      local.u16(12,zipDate);
      local.u32(14,crc);
      local.u32(18,bytes.length);
      local.u32(22,bytes.length);
      local.u16(26,name.length);
      parts.push(local.bytes,name,bytes);
      const central = writer(46);
      central.u32(0,0x02014b50);
      central.u16(4,20);
      central.u16(6,20);
      central.u16(8,2048);
      central.u16(12,zipTime);
      central.u16(14,zipDate);
      central.u32(16,crc);
      central.u32(20,bytes.length);
      central.u32(24,bytes.length);
      central.u16(28,name.length);
      central.u32(38,folder ? 16 : 0);
      central.u32(42,offset);
      directory.push(central.bytes,name);
      directorySize += central.bytes.length + name.length;
      offset += local.bytes.length + name.length + bytes.length;
      count++;
    }
    function finish(){
      const ending = writer(22);
      ending.u32(0,0x06054b50);
      ending.u16(8,count);
      ending.u16(10,count);
      ending.u32(12,directorySize);
      ending.u32(16,offset);
      return new Blob([...parts,...directory,ending.bytes],{type:'application/zip'});
    }
    return {add,finish};
  }
  return {LIMIT,clean,unique,create};
})();
function folderLabel(folder){
  return folder.name || 'Berkas Pribadi';
}
function folderRow(folder,showPath){
  const row = document.createElement('article');
  row.className = 'item';
  const name = showPath ? pathName(folder.id) : folderLabel(folder);
  const actions = document.createElement('div');
  actions.className = 'actions';
  actions.append(button('Unduh ZIP',()=>archiveDialog(folder)));
  if (state.config.canWrite && folder.canRename) actions.prepend(button('Edit nama',() =>
    nameDialog('Edit nama folder',value=>rpc('renameVaultFolder',folder.id,value),folder.name)));
  if (folder.canDelete) actions.append(button('Hapus folder',()=>removeDialog(folder,true),'danger'));
  row.append(button(name+'  ›',()=>go(folder.id),'folder-name'),actions);
  return row;
}
function removeDialog(item,folder=false){
  const epoch = state.epoch;
  const name = folder ? folderLabel(item) : item.name;
  const result = paragraph('','status');
  result.setAttribute('role','status');
  const remove = button('Pindahkan ke Sampah',event => busy(event.currentTarget,async () => {
    const cancel = $('dialog-body').querySelector('[data-cancel]');
    cancel.disabled = true;
    result.textContent = 'Memindahkan '+(folder?'folder':'berkas')+'…';
    try {
      await rpc(folder?'removeVaultFolder':'removeVaultFile',item.id);
      if (!isCurrent(epoch)) return;
      if (folder && state.current === item.id) state.current = item.parentId || state.config.rootId;
      $('dialog').close();
      try { await load(); }
      catch (_) {
        message('Sudah dipindahkan ke Sampah Drive. Klik Muat ulang untuk menyegarkan daftar.',true);
        return;
      }
      message((folder?'Folder':'Berkas')+' dipindahkan ke Sampah Drive.');
    } catch (error) {
      result.textContent = friendly(error);
      result.dataset.error = 'true';
    } finally {
      cancel.disabled = false;
    }
  }),'primary');
  const cancel = closeButton();
  cancel.textContent = 'Batal';
  cancel.dataset.cancel = 'true';
  const warning = folder ?
    'Folder '+name+' beserta isinya akan dipindahkan ke Sampah Google Drive.' :
    name+' akan dipindahkan ke Sampah Google Drive.';
  showDialog(folder?'Hapus folder?':'Hapus berkas?',paragraph(warning),result,remove,cancel);
}
function archiveDialog(folder){
  const detail = paragraph('ZIP berisi file yang sudah dibuka enkripsinya, termasuk isi subfolder. Maksimal 100 MB per folder.','hint');
  const result = paragraph('','status');
  result.setAttribute('role','status');
  const progress = document.createElement('progress');
  progress.className = 'upload-progress';
  progress.setAttribute('aria-label','File diproses untuk ZIP');
  progress.hidden = true;
  const cancel = closeButton();
  const start = button('Siapkan ZIP',event => busy(event.currentTarget,async () => {
    const epoch = state.epoch;
    const key = state.key;
    const vault = state.vault;
    cancel.disabled = true;
    progress.hidden = true;
    result.textContent = 'Membaca isi folder…';
    result.dataset.error = 'false';
    try {
      const tree = await rpc('indexVaultArchive',folder.id);
      if (!isCurrent(epoch)) return;
      const plan = planArchive(tree,folder.id);
      if (plan.bytes > FolderZip.LIMIT) throw new Error('Isi folder melebihi 100 MB. Pilih subfolder yang lebih kecil.');
      const archive = FolderZip.create();
      for (const path of plan.paths.values()) archive.add(path);
      progress.max = tree.docs.length || 1;
      progress.value = 0;
      progress.hidden = !tree.docs.length;
      for (const [index,doc] of tree.docs.entries()) {
        if (!isCurrent(epoch)) return;
        result.textContent = 'Memproses file '+(index+1)+' dari '+tree.docs.length+'…';
        const meta = await Vault.readMeta(key,vault,doc.item,doc.meta);
        const payload = await rpc('readVaultArchiveFile',folder.id,doc.id);
        if (!isCurrent(epoch)) return;
        if (payload.item !== doc.item || payload.meta.iv !== doc.meta.iv || payload.meta.data !== doc.meta.data) {
          throw new Error('Ada file yang berubah. Coba siapkan ZIP lagi.');
        }
        const bytes = await Vault.open(key,vault,doc.item,'content',payload);
        if (!isCurrent(epoch)) return;
        if (bytes.byteLength !== meta.size || doc.size !== meta.size) throw new Error('Ukuran berkas tidak cocok.');
        const name = FolderZip.unique(meta.name,plan.names.get(doc.folderId),true);
        archive.add(plan.paths.get(doc.folderId)+'/'+name,bytes,meta.date);
        progress.value = index+1;
      }
      if (!isCurrent(epoch)) return;
      const file = downloadButton(archive.finish(),plan.root+'.zip','Unduh ZIP');
      showDialog('ZIP siap diunduh',paragraph(tree.docs.length+' file di folder '+folderLabel(folder)+'.'),file,closeButton());
    } catch (error) {
      result.textContent = friendly(error);
      result.dataset.error = 'true';
    } finally {
      cancel.disabled = false;
    }
  }),'primary');
  showDialog('Unduh folder · '+folderLabel(folder),detail,result,progress,start,cancel);
}
function planArchive(tree,rootId){
  const paths = new Map();
  const names = new Map();
  const root = FolderZip.clean(tree.folders[0]?.name || 'Berkas Pribadi');
  if (tree.folders[0]?.id !== rootId) throw new Error('Folder arsip tidak cocok.');
  for (const folder of tree.folders) {
    if (paths.has(folder.id)) throw new Error('Struktur folder tidak valid.');
    if (folder.id === rootId) paths.set(folder.id,root);
    else {
      const parent = paths.get(folder.parentId);
      if (!parent) throw new Error('Struktur folder tidak valid.');
      paths.set(folder.id,parent+'/'+FolderZip.unique(folder.name,names.get(folder.parentId)));
    }
    names.set(folder.id,new Set());
  }
  let bytes = 0;
  for (const doc of tree.docs) {
    if (!paths.has(doc.folderId) || !Number.isInteger(doc.size) || doc.size < 1 || doc.size > Vault.LIMIT) {
      throw new Error('Ada berkas dengan data ukuran yang tidak valid.');
    }
    bytes += doc.size;
  }
  return {paths,names,root,bytes};
}
'use strict';
const $ = id => document.getElementById(id);
const state = {vault:null,key:null,current:null,folders:new Map(),files:[],epoch:0,busy:0};
const sortId = new Intl.Collator('id',{sensitivity:'base',numeric:true});
const urls = new Set();
function message(value,isError=false) {
  const status = $('vault').hidden ? $('auth-status') : $('status');
  status.textContent = value;
  status.dataset.error = String(isError);
}
function button(label,action,style) {
  const element = document.createElement('button');
  element.type = 'button';
  element.textContent = label;
  if (style) element.className = style;
  element.addEventListener('click',action);
  return element;
}
function paragraph(value,className) {
  const element = document.createElement('p');
  if (className) element.className = className;
  element.textContent = value;
  return element;
}
function rpc(method,...args){
  return Drive.call(method,...args);
}
function friendly(error) { return error?.message || 'Terjadi kesalahan. Coba lagi.'; }
async function busy(element,job){
  if (element.disabled || state.busy) return;
  element.disabled = true;
  state.busy++;
  try { await job(); } catch (error) { message(friendly(error),true); }
  finally { state.busy--; element.disabled = false; }
}
function isCurrent(epoch) { return state.key && epoch === state.epoch; }
function revokeAll(){
  for (const url of urls) URL.revokeObjectURL(url);
  urls.clear();
}
function showDialog(title,...children){
  const dialog = $('dialog');
  $('dialog-title').textContent = title;
  $('dialog-body').replaceChildren(...children);
  if (!dialog.open) dialog.showModal();
}
function closeButton() { return button('Tutup',() => $('dialog').close()); }
function downloadButton(blob,name,title) {
  const url = URL.createObjectURL(blob);
  urls.add(url);
  const link = document.createElement('a');
  link.href = url;
  link.className = 'button primary';
  link.textContent = title;
  link.download = name;
  link.target = '_blank';
  link.rel = 'noopener';
  return link;
}
function autoLock(){
  if (state.key) lock();
}
function lock(){
  state.epoch++;
  state.key = null;
  state.files = [];
  state.folders.clear();
  $('dialog').close();
  revokeAll();
  $('dialog-body').replaceChildren();
  $('files').replaceChildren();
  $('folders').replaceChildren();
  $('crumb').replaceChildren();
  $('query').value = '';
  $('vault').hidden = $('bar').hidden = true;
  $('welcome').hidden = $('auth').hidden = false;
  showPassword(false);
  $('password').value = '';
  $('confirm-password').value = '';
  message('Arsip terkunci.');
}
let lockTimer;
function resetLockTimer(){
  clearTimeout(lockTimer);
  lockTimer = setTimeout(autoLock,5*60*1000);
}
for (const event of ['pointerdown','keydown']) document.addEventListener(event,resetLockTimer,{passive:true});
addEventListener('pagehide',autoLock);

function showPassword(visible){
  $('password').type = $('confirm-password').type = visible ? 'text' : 'password';
  $('show-password').textContent = visible ? 'Sembunyikan' : 'Lihat';
  $('show-password').setAttribute('aria-pressed',String(visible));
}
$('show-password').onclick = () => showPassword($('password').type === 'password');

const settingsKey = 'berkas-pribadi-drive:'+new URL('./',location.href).pathname;
function readSettings(){
  try{return JSON.parse(localStorage.getItem(settingsKey) || '{}');}
  catch(_){return {};}
}
function normalizeFolder(value){
  const text=value.trim();
  try{
    const url=new URL(text);
    if(url.origin!=='https://drive.google.com')return '';
    return url.pathname.match(/\/folders\/([A-Za-z0-9_-]+)/)?.[1] || '';
  }catch(_){return text;}
}
function toggleSetup(creating){
  $('auth-title').textContent = creating ? 'Siapkan arsip' : 'Buka arsip';
  $('auth-submit').textContent = creating ? 'Simpan pengaturan' : 'Buka arsip';
  $('password').autocomplete = creating ? 'new-password' : 'current-password';
  $('confirm-password').autocomplete = 'new-password';
  $('setup-fields').hidden = $('confirm-label').hidden = $('setup-hint').hidden = !creating;
  $('second-email').required = creating;
  $('confirm-password').required = creating;
  $('migration').open = creating && !!state.config?.sample;
}
function resetAccount(){
  if (state.key) lock();
  Drive.reset();
  state.config = state.vault = null;
  $('auth').hidden = $('change-locked').hidden = true;
  $('google-access').hidden = false;
  $('password').value = $('confirm-password').value = $('vault-header').value = '';
  showPassword(false);
  message('');
}
async function connectGoogle(){
  const client = $('client-id').value.trim();
  const id = normalizeFolder($('root-id').value);
  if (!Drive.safeClient(client) || !Drive.validId(id)) {
    $('drive-settings').open = true;
    throw new Error('Isi Client ID Google dan ID folder Drive terlebih dahulu.');
  }
  message('Menunggu izin Google…');
  try{
    await Drive.connect(client);
    state.config=await rpc('getVault',id);
    state.vault=state.config.vault;
    state.current=state.config.rootId;
    try{localStorage.setItem(settingsKey,JSON.stringify({client,id}));}catch(_){}
    $('profile').textContent=state.config.profile;
    $('new-folder').hidden=$('upload').hidden=!state.config.canWrite;
    $('google-access').hidden=true;
    $('auth').hidden=$('change-locked').hidden=false;
    toggleSetup(!state.vault);
    message(state.config.sample?'Folder berisi arsip lama. Tempel VAULT_HEADER lama dan masukkan master password yang sama.':'');
  }catch(error){
    Drive.reset();
    throw error;
  }
}
$('connect-google').onclick=event=>busy(event.currentTarget,connectGoogle);
$('change-account').onclick=$('change-locked').onclick=resetAccount;
const savedSettings=readSettings();
$('client-id').value=String(savedSettings.client || '');
$('root-id').value=String(savedSettings.id || '');
$('drive-settings').open=!savedSettings.client || !savedSettings.id;

$('auth-form').addEventListener('submit',event => {
  event.preventDefault();
  busy($('auth-submit'),async () => {
    const pass=$('password').value;
    if (!state.vault) {
      const second=$('second-email').value.trim().toLowerCase();
      if (!Drive.isEmail(second) || second === state.config.profile) throw new Error('Masukkan email Google kedua yang berbeda.');
      if (pass !== $('confirm-password').value) throw new Error('Kedua isian master password harus sama.');
      const imported=$('vault-header').value.trim();
      let created;
      if (imported) {
        let header;
        try{header=JSON.parse(imported);}catch(_){throw new Error('VAULT_HEADER lama bukan JSON yang valid.');}
        const key=await Vault.unlock(pass,header);
        if (state.config.sample) {
          const {item,meta}=state.config.sample;
          try{await Vault.readMeta(key,header,item,meta);}
          catch(_){throw new Error('VAULT_HEADER ini tidak cocok dengan berkas lama di folder Drive.');}
        }
        created={header,key};
      } else {
        if (state.config.sample) throw new Error('Tempel VAULT_HEADER lama agar dokumen yang sudah ada tetap bisa dibuka.');
        if (pass.trim().length < 14) throw new Error('Buat master password minimal 14 karakter.');
        created=await Vault.create(pass);
      }
      state.vault=await rpc('initializeVault',created.header,second,$('second-write').checked);
      state.key=created.key;
      toggleSetup(false);
    } else state.key=await Vault.unlock(pass,state.vault);
    $('password').value=$('confirm-password').value=$('vault-header').value='';
    showPassword(false);
    $('auth').hidden=$('welcome').hidden=true;
    $('vault').hidden=$('bar').hidden=false;
    resetLockTimer();
    await load();
  });
});
async function load(){
  const epoch = state.epoch;
  const key = state.key;
  const vault = state.vault;
  message('Memuat daftar berkas…');
  const result = await rpc('indexVault');
  if (!isCurrent(epoch)) return;
  const folders = new Map(result.folders.map(f => [f.id,f]));
  const files = [];
  let blocked = 0;
  for (const row of result.docs) {
    try { files.push({...row,...await Vault.readMeta(key,vault,row.item,row.meta)}); }
    catch (_) { blocked++; }
  }
  if (!isCurrent(epoch)) return;
  state.folders = folders;
  state.files = files;
  if (!folders.has(state.current)) state.current = state.config.rootId;
  render();
  message(blocked ? blocked + ' berkas gagal diverifikasi.' : '',blocked>0);
}
function folderTrail(id){
  const out = [];
  const seen = new Set();
  let cursor = state.folders.get(id);
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    out.unshift(cursor);
    cursor = state.folders.get(cursor.parentId);
  }
  return out;
}
function pathName(id){
  return folderTrail(id).map(x => x.name).filter(Boolean).join(' / ');
}
function go(id){
  state.current = id;
  $('query').value = '';
  render();
}
function render(){
  if (!state.key) return;
  const q = $('query').value.trim().toLocaleLowerCase('id');
  const match = value => value.toLocaleLowerCase('id').includes(q);
  const folders = [...state.folders.values()].filter(folder => q ?
    folder.id !== state.config.rootId && match(pathName(folder.id)) : folder.parentId === state.current);
  const files = state.files.filter(file => q ?
    match(file.name + ' ' + pathName(file.folderId)) : file.folderId === state.current);
  $('crumb').replaceChildren(...folderTrail(state.current).map(folder =>
    button(folder.name || 'Semua folder',() => go(folder.id),'link')));
  $('folder-title').textContent = q ? 'Hasil pencarian' : state.folders.get(state.current)?.name || 'Semua folder';
  $('folders').replaceChildren(...folders.sort((a,b) => sortId.compare(a.name,b.name)).map(folder => folderRow(folder,!!q)));
  $('zip-folder').hidden = !state.folders.has(state.current);
  $('files').replaceChildren(...files.sort((a,b) => sortId.compare(a.name,b.name)).map(fileRow));
  if (!folders.length && !files.length) $('files').append(paragraph(q ? 'Tidak ada hasil.' : 'Folder ini masih kosong.','empty'));
}
function fileRow(file){
  const section = document.createElement('article');
  section.className = 'item';
  const info = document.createElement('div');
  info.className = 'info';
  const name = document.createElement('strong');
  name.textContent = file.name;
  info.append(name,paragraph([pathName(file.folderId) || 'Semua folder',Math.ceil(file.size/1024)+' KB'].join(' · '),'meta'));
  const actions = document.createElement('div');
  actions.className = 'actions';
  actions.append(button('Buka',e => busy(e.currentTarget,() => openFile(file))));
  if (file.canDelete) actions.append(button('Hapus',()=>removeDialog(file),'danger'));
  section.append(info,actions);
  return section;
}
async function openFile(file){
  const epoch = state.epoch;
  const key = state.key;
  const vault = state.vault;
  const packet = await rpc('readVaultFile',file.id);
  if (!isCurrent(epoch)) return;
  if (packet.item !== file.item) throw new Error('Berkas berubah. Muat ulang daftar.');
  const title = await Vault.readMeta(key,vault,packet.item,packet.meta);
  const bytes = await Vault.open(key,vault,packet.item,'content',{iv:packet.iv,data:packet.data});
  if (!isCurrent(epoch)) return;
  if (bytes.byteLength !== title.size) throw new Error('Ukuran berkas tidak cocok.');
  const type = Vault.mimeFor(title.name);
  const blob = new Blob([bytes],{type});
  const download = downloadButton(blob,title.name,'Unduh salinan');
  const children = [];
  if (type.startsWith('image/')) {
    const preview = document.createElement('img');
    preview.src = download.href;
    preview.alt = title.name;
    preview.className = 'preview-image';
    children.push(preview);
  }
  if (type === 'application/pdf') {
    const open = document.createElement('a');
    open.className = 'button';
    open.href = download.href;
    open.target = '_blank';
    open.rel = 'noopener';
    open.textContent = 'Buka PDF';
    children.push(open);
  }
  if (file.canDelete) children.push(button('Hapus berkas',()=>removeDialog(file),'danger'));
  showDialog(title.name,...children,download,closeButton());
}
function nameDialog(label,job,initialName=''){
  const form = document.createElement('form');
  const field = document.createElement('input');
  field.required = true;
  field.maxLength = 90;
  field.value = initialName;
  const wrap = document.createElement('label');
  wrap.textContent = 'Nama folder';
  wrap.append(field);
  const submit = button('Simpan',()=>{},'primary');
  submit.type = 'submit';
  const status = paragraph('','status');
  status.setAttribute('role','status');
  form.append(wrap,status,submit,closeButton());
  form.addEventListener('submit',event => {
    event.preventDefault();
    busy(submit,async () => {
      try { await job(field.value); }
      catch (error) {
        status.textContent = friendly(error);
        status.dataset.error = 'true';
        return;
      }
      $('dialog').close();
      await load();
    });
  });
  showDialog(label,form);
}
function uploadDialog(){
  const parent = state.current;
  const form = document.createElement('form');
  const field = document.createElement('input');
  field.type = 'file';
  field.multiple = true;
  field.accept = '.pdf,.jpg,.jpeg,.png,.webp,.docx,.xlsx';
  const label = document.createElement('label');
  label.className = 'upload-picker';
  label.textContent = 'Pilih satu atau beberapa file';
  label.append(field);
  const summary = paragraph('Belum ada file dipilih.','hint');
  summary.setAttribute('role','status');
  const list = document.createElement('ul');
  list.className = 'upload-list';
  const progress = document.createElement('progress');
  progress.className = 'upload-progress';
  progress.setAttribute('aria-label','File berhasil diunggah');
  const submit = button('Unggah',()=>{},'primary');
  submit.type = 'submit';
  const close = closeButton();
  const actions = document.createElement('div');
  actions.className = 'actions';
  actions.append(submit,close);
  form.append(paragraph('Folder tujuan · '+(pathName(parent) || 'Semua folder'),'hint'),
    label,paragraph('PDF, JPG, PNG, WebP, DOCX, XLSX · maksimal 8 MB per file.','hint'),
    summary,progress,list,actions);

  const labels = {
    waiting:'Menunggu',invalid:'Dilewati',encrypting:'Mengenkripsi',
    sending:'Mengunggah',done:'Tersimpan',failed:'Gagal'
  };
  let rows = [];
  let running = false;
  let firstRun = true;
  function update(){
    const total = rows.filter(row => row.status !== 'invalid').length;
    const done = rows.filter(row => row.status === 'done').length;
    const failed = rows.some(row => row.status === 'failed');
    const invalid = rows.length - total;
    progress.hidden = !total || firstRun;
    progress.max = total || 1;
    progress.value = done;
    summary.textContent = rows.length ?
      (firstRun ? total+' siap diunggah' : done+' dari '+total+' tersimpan') +
      (invalid ? ' · '+invalid+' dilewati' : '') :
      'Belum ada file dipilih.';
    submit.disabled = running || done === total;
    submit.textContent = running ? 'Mengunggah…' : failed ? 'Coba lagi' : 'Unggah '+(total - done)+' file';
    close.disabled = running;
    field.disabled = running;
    list.replaceChildren(...rows.map(row => {
      const item = document.createElement('li');
      const name = document.createElement('span');
      name.textContent = row.name;
      const status = document.createElement('span');
      status.className = 'upload-state';
      status.dataset.error = String(['failed','invalid'].includes(row.status));
      status.textContent = labels[row.status];
      item.append(name,status);
      if (row.detail) item.append(paragraph(row.detail,'hint'));
      return item;
    }));
  }
  field.onchange = () => {
    rows = UploadQueue.entries(field.files);
    firstRun = true;
    update();
  };
  form.addEventListener('submit',event => {
    event.preventDefault();
    busy(submit,async () => {
      const epoch = state.epoch;
      const key = state.key;
      const vault = state.vault;
      const active = () => isCurrent(epoch) && form.isConnected;
      const previousCount = rows.filter(row => row.status === 'done').length;
      firstRun = false;
      running = true;
      update();
      try {
        await UploadQueue.run(rows,{
          active,update,
          prepare:async row => {
            const item = crypto.randomUUID();
            const meta = await Vault.sealText(key,vault,item,'meta',
              JSON.stringify({name:row.name,size:row.file.size,date:Date.now()}));
            const content = await Vault.seal(key,vault,item,'content',await row.file.arrayBuffer());
            return {item,meta,...content};
          },
          send:payload => rpc('putVaultFile',parent,payload)
        });
        if (!active()) return;
        const count = rows.filter(row => row.status === 'done').length;
        if (count > previousCount) await load();
        if (!active()) return;
        if (rows.every(row => row.status === 'done') && count) {
          $('dialog').close();
          message(count+' file tersimpan di Drive.');
        }
      } finally {
        running = false;
        if (active()) update();
      }
    }).then(() => { if (form.isConnected) update(); });
  });
  showDialog('Unggah berkas',form);
  update();
}
$('dialog').addEventListener('cancel',event => { if (state.busy) event.preventDefault(); });
$('dialog').addEventListener('close',() => {
  if ($('dialog').open || state.busy) return;
  revokeAll();
  $('dialog-body').replaceChildren();
});
$('new-folder').onclick = () => {
  const parent = state.current;
  nameDialog('Folder baru',name => rpc('createVaultFolder',parent,name));
};
$('upload').onclick = uploadDialog;
$('zip-folder').onclick = () => {
  const folder = state.folders.get(state.current);
  if (folder) archiveDialog(folder);
};
$('refresh').onclick = event => busy(event.currentTarget,load);
$('lock').onclick = lock;
$('query').oninput = render;

let installPrompt;
window.addEventListener('beforeinstallprompt',event=>{
  event.preventDefault();
  installPrompt=event;
});
$('install-app').hidden=matchMedia('(display-mode: standalone)').matches;
$('install-app').onclick=async()=>{
  if(!installPrompt){
    $('install-help').hidden=!$('install-help').hidden;
    return;
  }
  await installPrompt.prompt();
  installPrompt=null;
};
window.addEventListener('appinstalled',()=>{
  $('install-app').hidden=true;
  $('install-help').hidden=true;
});
if('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(()=>{});

