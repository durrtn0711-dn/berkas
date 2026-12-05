'use strict';
const Drive = (() => {
  const API = 'https://www.googleapis.com/drive/v3/';
  const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
  const SCOPE = 'https://www.googleapis.com/auth/drive';
  const FOLDER = 'application/vnd.google-apps.folder';
  const MIME = 'application/octet-stream';
  const CONFIG = 'berkas-pribadi.config.json';
  const META = 'id,name,parents,mimeType,description,trashed,size,owners(emailAddress),capabilities(canAddChildren,canRename,canTrash)';
  const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{10,160}$/.test(value);
  const cleanEmail = value => String(value || '').trim().toLowerCase();
  const safeClient = value => typeof value === 'string' && /^[a-zA-Z0-9-]+\.apps\.googleusercontent\.com$/.test(value);
  const isEmail = value => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value);
  let token = '', expiry = 0, rootId, email, rootOwner, config, uploadIds = new Map();

  function connect(client){
    if (!safeClient(client)) return Promise.reject(new Error('Client ID Google belum valid.'));
    if (!window.google?.accounts?.oauth2) return Promise.reject(new Error('Google Login belum siap. Buka halaman ini saat online, lalu coba lagi.'));
    return new Promise((resolve,reject) => {
      const oauth = google.accounts.oauth2.initTokenClient({
        client_id:client,scope:SCOPE,include_granted_scopes:false,
        callback:response => {
          if (response.error || !response.access_token ||
              !google.accounts.oauth2.hasGrantedAllScopes(response,SCOPE)) {
            reject(new Error('Google belum memberi izin akses Drive.'));
            return;
          }
          token = response.access_token;
          expiry = Date.now()+Number(response.expires_in || 3600)*1000-15000;
          resolve();
        },
        error_callback:issue => reject(new Error(issue.type === 'popup_failed_to_open' ?
          'Izinkan pop-up Google, lalu coba lagi.' : 'Login Google dibatalkan.'))
      });
      oauth.requestAccessToken({prompt:'select_account'});
    });
  }
  function reset(){
    token = '';
    expiry = 0;
    rootId = email = rootOwner = config = undefined;
    uploadIds = new Map();
  }
  function authorize(){
    if (!token || Date.now() >= expiry) throw new Error('Sesi Google habis. Klik Ganti akun untuk masuk kembali.');
  }
  function address(route,params={}){
    const url = new URL(route,API);
    if (url.origin !== 'https://www.googleapis.com') throw new Error('Alamat Drive tidak valid.');
    for (const [key,value] of Object.entries(params)) {
      if (value !== undefined) url.searchParams.set(key,value);
    }
    return url;
  }
  async function fetchDrive(route,{params,method='GET',body,headers={},retry=false}={}){
    authorize();
    const url = address(route,params);
    let response;
    try {
      response = await fetch(url,{method,body,headers:{Authorization:'Bearer '+token,...headers},cache:'no-store'});
    } catch (_) {throw new Error('Koneksi ke Drive terputus. Coba lagi.');}
    if (response.ok) return response;
    if (response.status === 401) {
      token = '';
      throw new Error('Sesi Google habis. Klik Ganti akun untuk masuk kembali.');
    }
    if (retry && [429,500,502,503,504].includes(response.status)) {
      await new Promise(resolve=>setTimeout(resolve,650));
      return fetchDrive(route,{params,method,body,headers});
    }
    const detail = await response.json().catch(()=>({}));
    const reason = detail.error?.errors?.[0]?.reason || '';
    const error = response.status === 404 ? 'Folder atau berkas tidak ditemukan oleh akun ini.' :
      response.status === 403 && ['accessNotConfigured','serviceDisabled'].includes(reason) ?
      'Aktifkan Google Drive API di proyek Google Cloud kamu.' :
      response.status === 403 ? 'Izin Google Drive tidak cukup untuk langkah ini.' :
      response.status === 409 ? 'Berkas dengan ID ini sudah dibuat.' : 'Google Drive gagal memproses permintaan.';
    throw Object.assign(new Error(error),{status:response.status});
  }
  async function json(route,opts={}){
    const response = await fetchDrive(route,opts);
    return response.json();
  }
  function postJson(route,data,method='POST',params={fields:META}){
    return json(route,{params,method,body:JSON.stringify(data),headers:{'Content-Type':'application/json'}});
  }
  function fileRoute(id){
    if (!validId(id)) throw new Error('ID Drive belum valid.');
    return 'files/'+encodeURIComponent(id);
  }
  function getFile(id){
    return json(fileRoute(id),{params:{fields:META},retry:true});
  }
  function queryString(value){
    return "'"+String(value).replace(/\\/g,'\\\\').replace(/'/g,"\\'")+"'";
  }
  async function list(query){
    const files = [];
    let pageToken;
    do {
      const page = await json('files',{params:{q:query,spaces:'drive',fields:'nextPageToken,files('+META+')',pageSize:200,pageToken},retry:true});
      files.push(...(page.files || []));
      if (files.length > 1500) throw new Error('Isi folder melebihi batas 1.500 item.');
      pageToken = page.nextPageToken;
    } while (pageToken);
    return files;
  }
  function children(id,filter=''){
    if (!validId(id)) throw new Error('ID folder tidak valid.');
    return list(queryString(id)+' in parents and trashed = false'+(filter?' and ('+filter+')':''));
  }
  function selectedAccount(){
    if (!email || !rootId) throw new Error('Masuk ke akun Google terlebih dulu.');
  }
  function checkMember(){
    authorize();
    selectedAccount();
    if (!config || ![config.owner,config.second].includes(email)) throw new Error('Akun Google ini tidak diberi akses ke arsip.');
  }
  function canWrite(){
    return !!config && (email === config.owner || email === config.second && config.secondCanWrite);
  }
  function checkWriter(){
    checkMember();
    if (!canWrite()) throw new Error('Akun ini hanya bisa membaca arsip.');
  }
  function owns(file){
    return file.owners?.some(owner=>cleanEmail(owner.emailAddress)===email) || false;
  }
  async function inside(id,ancestor=rootId,folderOnly=false){
    const first = await getFile(id);
    if (folderOnly && first.mimeType !== FOLDER) throw new Error('Lokasi yang dipilih harus berupa folder Drive.');
    const seen = new Set();
    let node = first;
    while (node && !node.trashed && !seen.has(node.id)) {
      if (node.id === ancestor) return first;
      if (node.id === rootId) break;
      seen.add(node.id);
      node = node.parents?.[0] ? await getFile(node.parents[0]) : null;
    }
    throw new Error('Item berada di luar folder arsip.');
  }
  async function permissions(id){
    const all = [];
    let pageToken;
    do {
      const data = await json(fileRoute(id)+'/permissions',{
        params:{fields:'nextPageToken,permissions(type,role,emailAddress,deleted)',pageToken},retry:true});
      all.push(...(data.permissions || []).filter(permission=>!permission.deleted));
      pageToken = data.nextPageToken;
    } while (pageToken);
    return all;
  }
  async function checkPrivacy(allowed){
    const acl = await permissions(rootId);
    if (acl.some(permission => permission.type !== 'user' ||
        !allowed.includes(cleanEmail(permission.emailAddress)))) {
      throw new Error('Atur akses umum folder Drive ke Dibatasi dan hapus akses akun di luar dua email arsip.');
    }
  }
  async function configFiles(){
    return children(rootId,'name = '+queryString(CONFIG));
  }
  function validateConfig(raw){
    const owner=cleanEmail(raw?.owner), second=cleanEmail(raw?.second);
    if (raw?.version !== 1 || !owner || owner !== rootOwner || !isEmail(second) || owner === second ||
        !Vault.validHeader(raw?.vault)) throw new Error('Pengaturan arsip Drive tidak valid.');
    return {version:1,owner,second,secondCanWrite:raw.secondCanWrite===true,vault:raw.vault};
  }
  async function existingSample(id){
    const folders=[id];
    for(let visited=0; folders.length; visited++){
      if(visited>=1500) throw new Error('Arsip melebihi batas 1.500 folder.');
      const page=await children(folders.pop(),'mimeType = '+queryString(FOLDER)+' or name contains '+queryString('.bpk'));
      for(const record of page){
        if(record.mimeType===FOLDER)folders.push(record.id);
        else{
          const sample=item(record);
          if(sample)return {item:sample.id,meta:sample.meta};
        }
      }
    }
    return null;
  }
  async function getVault(folderId){
    authorize();
    if (!validId(folderId)) throw new Error('ID folder Drive belum valid.');
    const [about,root] = await Promise.all([
      json('about',{params:{fields:'user(emailAddress)'},retry:true}),
      getFile(folderId)
    ]);
    if (root.trashed || root.mimeType !== FOLDER || root.id !== folderId) throw new Error('Pilih folder Drive yang aktif.');
    rootId=folderId;
    email=cleanEmail(about.user?.emailAddress);
    rootOwner=cleanEmail(root.owners?.[0]?.emailAddress);
    config=undefined;
    if (!email || !rootOwner) throw new Error('Gunakan folder My Drive yang dimiliki satu akun Google.');
    const files=await configFiles();
    if (files.length > 1) throw new Error('Ada lebih dari satu pengaturan arsip di folder Drive.');
    if (files.length) {
      if (Number(files[0].size)>8192 || cleanEmail(files[0].owners?.[0]?.emailAddress)!==rootOwner) {
        throw new Error('Pengaturan harus dibuat oleh pemilik folder Drive.');
      }
      config=validateConfig(await json(fileRoute(files[0].id),{params:{alt:'media'},retry:true}));
      checkMember();
      if (email===rootOwner) await checkPrivacy([rootOwner,config.second]);
    } else if (email!==rootOwner) throw new Error('Pemilik folder perlu menyiapkan arsip terlebih dahulu.');
    return {profile:email,rootId,canInit:email===rootOwner,canWrite:config?canWrite():email===rootOwner,vault:config?.vault || null,
      sample:config?null:await existingSample(rootId)};
  }
  async function initializeVault(header,secondEmail,writer){
    authorize();
    selectedAccount();
    if (email!==rootOwner || (await configFiles()).length) throw new Error('Arsip sudah disiapkan atau akunmu bukan pemilik.');
    const value=validateConfig({version:1,owner:rootOwner,second:secondEmail,secondCanWrite:writer,vault:header});
    await checkPrivacy([rootOwner,value.second]);
    await multipart({name:CONFIG,mimeType:'application/json',parents:[rootId]},new TextEncoder().encode(JSON.stringify(value)),'application/json');
    const files=await configFiles();
    if (files.length > 1) throw new Error('Pengaturan ganda terdeteksi. Hubungi pemilik folder sebelum mengunggah.');
    config=value;
    return value.vault;
  }
  async function multipart(meta,bytes,mime){
    const boundary = 'berkas-'+crypto.randomUUID();
    const body = new Blob(['--'+boundary+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n',
      JSON.stringify(meta),'\r\n--'+boundary+'\r\nContent-Type: '+mime+'\r\n\r\n',
      bytes,'\r\n--'+boundary+'--\r\n']);
    return json(UPLOAD,{params:{uploadType:'multipart',fields:'id'},method:'POST',body,
      headers:{'Content-Type':'multipart/related; boundary='+boundary}});
  }
  async function resumable(meta,bytes){
    const response=await fetchDrive(UPLOAD,{params:{uploadType:'resumable',fields:'id'},method:'POST',
      body:JSON.stringify(meta),headers:{'Content-Type':'application/json; charset=UTF-8','X-Upload-Content-Type':MIME,
        'X-Upload-Content-Length':String(bytes.byteLength)}});
    const location=response.headers.get('Location');
    if (!location) throw new Error('Browser tidak menerima sesi unggah Drive. Coba ulang dari Chrome.');
    const url=address(location);
    if (!url.pathname.startsWith('/upload/drive/v3/files')) throw new Error('Sesi unggah Drive tidak valid.');
    return json(url.href,{method:'PUT',body:bytes,headers:{'Content-Type':MIME}});
  }
  function item(file){
    if (!file.name?.endsWith('.bpk')) return null;
    try {
      const data=JSON.parse(file.description || '');
      return data.v===1 && UUID.test(data.id) && file.name===data.id+'.bpk' &&
        Vault.validEnvelope(data.meta,3072) && typeof data.iv==='string' &&
        /^[A-Za-z0-9+/]{16}$/.test(data.iv) ? data : null;
    } catch (_) {return null;}
  }
  function decode(value){return Uint8Array.from(atob(value),character=>character.charCodeAt(0));}
  function encode(value){
    let out='';
    const bytes=new Uint8Array(value);
    for(let i=0;i<bytes.length;i+=32768) out+=String.fromCharCode(...bytes.subarray(i,i+32768));
    return btoa(out);
  }
  async function scan(id,archive){
    checkMember();
    const root=await inside(id,rootId,true);
    const folders=[{id:root.id,parentId:null,name:archive?(id===rootId?'Berkas Pribadi':root.name):''}];
    const docs=[];
    const queue=[root.id];
    while (queue.length){
      const group=queue.splice(0,4);
      const page=await Promise.all(group.map(parent=>children(parent)));
      for(const [index,items] of page.entries()){
        const folderId=group[index];
        for(const file of items){
          if(file.mimeType===FOLDER){
            folders.push({id:file.id,parentId:folderId,name:file.name,
              canRename:canWrite()&&!!file.capabilities?.canRename,canDelete:canWrite()&&owns(file)&&!!file.capabilities?.canTrash});
            queue.push(file.id);
          } else {
            const found=item(file);
            if(!found) continue;
            docs.push({id:file.id,folderId,item:found.id,meta:found.meta,size:Number(file.size)-16,
              canDelete:canWrite()&&owns(file)&&!!file.capabilities?.canTrash});
          }
          if(folders.length+docs.length>1500) throw new Error('Arsip melebihi batas 1.500 folder dan file.');
        }
      }
    }
    return {folders,docs};
  }
  function folderName(value){
    const name=String(value || '').trim();
    if(!name || name.length>90 || /[\u0000-\u001f]/.test(name)) throw new Error('Nama folder harus 1–90 karakter.');
    return name;
  }
  async function createVaultFolder(parentId,value){
    checkWriter();
    const folder=await inside(parentId,rootId,true);
    if(!folder.capabilities?.canAddChildren) throw new Error('Akunmu tidak bisa membuat subfolder di sini.');
    const name=folderName(value);
    const matches=await children(parentId,'mimeType = '+queryString(FOLDER)+' and name = '+queryString(name));
    if(matches.length) return matches[0];
    return postJson('files',{name,mimeType:FOLDER,parents:[parentId]});
  }
  async function renameVaultFolder(id,value){
    checkWriter();
    const file=await inside(id,rootId,true);
    if(id===rootId || !file.capabilities?.canRename) throw new Error('Folder ini tidak bisa diganti nama.');
    const name=folderName(value);
    if(file.name===name)return true;
    const matches=await children(file.parents[0],'mimeType = '+queryString(FOLDER)+' and name = '+queryString(name));
    if(matches.some(other=>other.id!==id)) throw new Error('Nama folder sudah dipakai di lokasi ini.');
    return postJson(fileRoute(id),{name},'PATCH');
  }
  async function trash(id,folder){
    checkWriter();
    const file=await inside(id,rootId,folder);
    if(id===rootId || (!folder&&!item(file)) || !owns(file) || !file.capabilities?.canTrash) throw new Error('Akun ini tidak bisa memindahkan item ke Sampah.');
    return postJson(fileRoute(id),{trashed:true},'PATCH');
  }
  async function putVaultFile(folderId,payload){
    checkWriter();
    const folder=await inside(folderId,rootId,true);
    if(!folder.capabilities?.canAddChildren) throw new Error('Akunmu tidak bisa unggah ke folder ini.');
    if(!UUID.test(payload.item)||!Vault.validEnvelope(payload.meta,3072) ||
      !Vault.validEnvelope({iv:payload.iv,data:payload.data},Math.ceil((Vault.LIMIT+16)/3)*4)) throw new Error('Paket unggahan tidak valid.');
    const bytes=decode(payload.data);
    if(bytes.length<=16||bytes.length>Vault.LIMIT+16) throw new Error('Ukuran berkas tidak valid.');
    let id=uploadIds.get(payload.item);
    if(id){
      const existing=await getFile(id).catch(error=>{if(error.status===404)return null;throw error;});
      if(existing){
        const saved=item(existing);
        if(!existing.trashed && existing.parents?.includes(folderId) && saved?.id===payload.item &&
            saved?.iv===payload.iv && saved.meta.iv===payload.meta.iv && saved.meta.data===payload.meta.data) {
          uploadIds.delete(payload.item);
          return {id};
        }
        throw new Error('ID file sudah dipakai.');
      }
    }else{
      const result=await json('files/generateIds',{params:{count:1,space:'drive',type:'files'},retry:true});
      id=result.ids?.[0];
      if(!validId(id)) throw new Error('Drive tidak memberikan ID berkas.');
      uploadIds.set(payload.item,id);
    }
    const description=JSON.stringify({v:1,id:payload.item,iv:payload.iv,meta:payload.meta});
    const meta={id,name:payload.item+'.bpk',mimeType:MIME,parents:[folderId],description};
    const saved=bytes.length>5*1024*1024?await resumable(meta,bytes):await multipart(meta,bytes,MIME);
    uploadIds.delete(payload.item);
    return saved;
  }
  async function readFile(id,ancestor=rootId){
    checkMember();
    const file=await inside(id,ancestor);
    const found=item(file);
    if(!found||Number(file.size)<=16||Number(file.size)>Vault.LIMIT+16)throw new Error('Berkas tidak valid.');
    const response=await fetchDrive(fileRoute(id),{params:{alt:'media'},retry:true});
    return {item:found.id,meta:found.meta,iv:found.iv,data:encode(await response.arrayBuffer())};
  }
  const methods={getVault,initializeVault,indexVault:()=>scan(rootId,false),indexVaultArchive:id=>scan(id,true),
    createVaultFolder,renameVaultFolder,removeVaultFile:id=>trash(id,false),removeVaultFolder:id=>trash(id,true),
    putVaultFile,readVaultFile:id=>readFile(id),readVaultArchiveFile:(folder,id)=>readFile(id,folder)};
  function call(method,...args){
    if(!Object.hasOwn(methods,method)) throw new Error('Operasi Drive tidak tersedia.');
    return methods[method](...args);
  }
  return {connect,reset,call,validId,safeClient,isEmail};
})();
