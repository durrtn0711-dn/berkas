'use strict';
const Vault = (() => {
  const LIMIT = 8 * 1024 * 1024;
  const PACKAGE_LIMIT = Math.ceil((LIMIT + 16) / 3) * 4 + 16000;
  const ITERATIONS = 600000;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', {fatal:true});
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  const types = {
    pdf:'application/pdf', jpg:'image/jpeg', jpeg:'image/jpeg', png:'image/png', webp:'image/webp',
    docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  };
  function b64(bytes) {
    let binary = '';
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    for (let i=0; i<view.length; i+=32768) binary += String.fromCharCode(...view.subarray(i,i+32768));
    return btoa(binary);
  }
  function unb64(value) {
    const binary = atob(value);
    return Uint8Array.from(binary, char => char.charCodeAt(0));
  }
  function validB64(value,max) {
    return typeof value === 'string' && value.length > 0 && value.length <= max &&
      value.length % 4 === 0 && (!/[^A-Za-z0-9+/]/.test(value.replace(/={1,2}$/,'')));
  }
  function validEnvelope(value,max) {
    return !!value && validB64(value.iv,16) && value.iv.length === 16 &&
      !value.iv.includes('=') && validB64(value.data,max);
  }
  function validHeader(h) {
    return !!h && h.v === 1 && typeof h.id === 'string' && uuid.test(h.id) && validB64(h.salt,24) &&
      h.salt.length === 24 && unb64(h.salt).length === 16 && validEnvelope(h.proof,256);
  }
  function verifyPacket(p) {
    if (!p || p.format !== 'berkas-pribadi-1' || !validHeader(p.vault) ||
      typeof p.item !== 'string' || !uuid.test(p.item) ||
      !validEnvelope(p.meta,3072) || !validEnvelope(p.location,8192) ||
      !validEnvelope(p.content,Math.ceil((LIMIT+16)/3)*4)) throw new Error('Paket offline tidak valid.');
    return p;
  }
  function random(size) { return crypto.getRandomValues(new Uint8Array(size)); }
  function aad(vault,item,part) { return encoder.encode(['berkas-pribadi-1',vault.id,item,part].join('|')); }
  async function keyFor(pass,vault) {
    if (!crypto?.subtle) throw new Error('Buka aplikasi di Chrome atau browser dengan HTTPS.');
    const input = await crypto.subtle.importKey('raw',encoder.encode(pass),'PBKDF2',false,['deriveKey']);
    return crypto.subtle.deriveKey(
      {name:'PBKDF2',salt:unb64(vault.salt),iterations:ITERATIONS,hash:'SHA-256'},input,
      {name:'AES-GCM',length:256},false,['encrypt','decrypt']);
  }
  async function seal(key,vault,item,part,bytes) {
    const iv = random(12);
    const result = await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad(vault,item,part)},key,bytes);
    return {iv:b64(iv),data:b64(result)};
  }
  async function open(key,vault,item,part,envelope) {
    return crypto.subtle.decrypt({name:'AES-GCM',iv:unb64(envelope.iv),additionalData:aad(vault,item,part)},
      key,unb64(envelope.data));
  }
  function sealText(key,vault,item,part,value) { return seal(key,vault,item,part,encoder.encode(value)); }
  async function openText(key,vault,item,part,envelope) { return decoder.decode(await open(key,vault,item,part,envelope)); }
  async function create(pass) {
    const header = {v:1,id:crypto.randomUUID(),salt:b64(random(16))};
    const key = await keyFor(pass,header);
    header.proof = await sealText(key,header,header.id,'proof','brankas-aktif');
    return {header,key};
  }
  async function unlock(pass,header) {
    if (!validHeader(header)) throw new Error('Identitas arsip tidak valid.');
    const key = await keyFor(pass,header);
    try {
      if (await openText(key,header,header.id,'proof',header.proof) !== 'brankas-aktif') throw new Error();
    } catch (_) { throw new Error('Master password keliru atau data arsip rusak.'); }
    return key;
  }
  function mimeFor(name) {
    const extension = name.split('.').pop().toLowerCase();
    return Object.hasOwn(types,extension) ? types[extension] : '';
  }
  function normalizeName(name) {
    return name.replace(/[\\/\u0000-\u001f\u007f]/g,'_').trim().slice(-180);
  }
  async function readMeta(key,header,item,meta) {
    const result = JSON.parse(await openText(key,header,item,'meta',meta));
    if (!result || typeof result.name !== 'string' || !result.name || normalizeName(result.name) !== result.name ||
      !mimeFor(result.name) || !Number.isInteger(result.size) || result.size <= 0 || result.size > LIMIT ||
      !Number.isFinite(result.date)) throw new Error('Data berkas tidak valid.');
    return result;
  }
  async function readPackage(file) {
    if (!file || !file.size || file.size > PACKAGE_LIMIT) throw new Error('Ukuran paket tidak valid.');
    return verifyPacket(JSON.parse(await file.text()));
  }
  return {LIMIT, PACKAGE_LIMIT, create, unlock, seal, open, sealText, openText, mimeFor, normalizeName,
    readMeta, readPackage, validHeader, verifyPacket};
})();
