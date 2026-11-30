import {extract} from '../core/extract.js';
import type {Google} from './client.js';

/**
 * Drive as Tina's own account sees it: the folders people have shared with her, and what she adds to them.
 * She can read and add. Nothing here deletes a file or changes who a file is shared with.
 * https://developers.google.com/workspace/drive/api/reference/rest/v3/files
 */
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
export const FOLDER = 'application/vnd.google-apps.folder';
const FIELDS = 'id,name,mimeType,size,modifiedTime,parents,webViewLink,capabilities(canAddChildren),owners(emailAddress)';
// corpora=allDrives so that files inside shared drives Tina is a member of are found, not only My Drive and items shared with her directly.
const ALL = {supportsAllDrives: true, includeItemsFromAllDrives: true, corpora: 'allDrives'} as const;
const MAX_BYTES = 15 * 1024 * 1024;
const MAX_UPLOAD = 5 * 1024 * 1024; // Google's limit for a single-request (multipart) upload

export interface DriveItem { id: string; name: string; type: string; folder: boolean; size?: number; modified?: string; link?: string; canAdd: boolean; owner?: string }
const item = (f: any): DriveItem => ({id: String(f.id), name: String(f.name ?? ''), type: String(f.mimeType ?? ''), folder: f.mimeType === FOLDER, size: f.size ? Number(f.size) : undefined, modified: f.modifiedTime, link: f.webViewLink, canAdd: f.capabilities?.canAddChildren === true, owner: f.owners?.[0]?.emailAddress});
const lit = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, '\\\'')}'`;
const idOk = (id: string) => { if (!/^[A-Za-z0-9_-]{10,}$/.test(id)) throw new Error(`Not a Drive id: ${id}`); return id; };

/** The folders Tina works in: the ones named in the configuration, or failing that every folder shared with her. */
export async function folders(g: Google): Promise<DriveItem[]> {
  if (g.settings.folders.length) return Promise.all(g.settings.folders.map(async (f) => ({...(await meta(g, f.id)), name: f.name})));
  const r = await g.call('GET', `${API}/files`, {query: {...ALL, q: `sharedWithMe = true and mimeType = ${lit(FOLDER)} and trashed = false`, fields: `files(${FIELDS})`, pageSize: 100, orderBy: 'name'}});
  const shared: DriveItem[] = (r?.files ?? []).map(item);
  const seen = new Set(shared.map((f) => f.id));
  return [...shared, ...(await sharedDrives(g)).filter((d) => !seen.has(d.id))];
}

/**
 * Shared drives Tina is a member of. Being a member is not "shared with me", so they need their own listing.
 * A shared drive's id is also the id of its top folder, so each one is offered as a folder.
 */
export async function sharedDrives(g: Google): Promise<DriveItem[]> {
  const r = await g.call('GET', `${API}/drives`, {query: {pageSize: 100, fields: 'drives(id,name,capabilities(canAddChildren))'}});
  return (r?.drives ?? []).map((d: any): DriveItem => ({id: String(d.id), name: String(d.name ?? ''), type: FOLDER, folder: true, canAdd: d.capabilities?.canAddChildren === true}));
}

export async function meta(g: Google, id: string): Promise<DriveItem> {
  return item(await g.call('GET', `${API}/files/${idOk(id)}`, {query: {supportsAllDrives: true, fields: FIELDS}}));
}

/** A folder given by the name people use for it, or by id. */
export async function folder(g: Google, nameOrId: string): Promise<DriveItem> {
  const want = nameOrId.trim();
  const named = (await folders(g)).filter((f) => f.name.toLowerCase() === want.toLowerCase());
  if (named.length > 1) throw new Error(`More than one shared folder is called "${want}". Use the folder's id instead.`);
  const f = named[0] ?? (/^[A-Za-z0-9_-]{10,}$/.test(want) ? await meta(g, want) : undefined);
  if (!f) throw new Error(`No folder called "${want}" is shared with Tina. Use drive_folders to see the folders she has.`);
  if (!f.folder) throw new Error(`"${f.name}" is a file, not a folder.`);
  return f;
}

export async function list(g: Google, folderId: string, max = 100): Promise<DriveItem[]> {
  const r = await g.call('GET', `${API}/files`, {query: {...ALL, q: `${lit(idOk(folderId))} in parents and trashed = false`, fields: `files(${FIELDS})`, pageSize: Math.min(max, 200), orderBy: 'folder,name'}});
  return (r?.files ?? []).map(item);
}

/** Search what Tina's account can see: file names and contents. Optionally only directly inside one folder. */
export async function search(g: Google, text: string, folderId?: string, max = 20): Promise<DriveItem[]> {
  const q = [`(fullText contains ${lit(text)} or name contains ${lit(text)})`, 'trashed = false', ...(folderId ? [`${lit(idOk(folderId))} in parents`] : [])].join(' and ');
  const r = await g.call('GET', `${API}/files`, {query: {...ALL, q, fields: `files(${FIELDS})`, pageSize: Math.min(max, 50)}});
  return (r?.files ?? []).map(item);
}

const EXPORTS: Record<string, string> = {'application/vnd.google-apps.document': 'text/plain', 'application/vnd.google-apps.spreadsheet': 'text/csv', 'application/vnd.google-apps.presentation': 'text/plain'};
const MAX_TEXT = 80_000;

/** A file's contents as text, when it is a kind Tina can read. `note` says what was read and whether it was cut. */
export async function readText(g: Google, id: string): Promise<{file: DriveItem; text: string; note: string}> {
  const f = await meta(g, id);
  if (f.folder) throw new Error(`"${f.name}" is a folder. Use drive_list to see what is in it.`);
  const as = EXPORTS[f.type];
  if (as) {
    const raw = (await g.call('GET', `${API}/files/${f.id}/export`, {query: {mimeType: as}, raw: true}) as Buffer).toString('utf8').replace(/^﻿/, '');
    return {file: f, text: raw.slice(0, MAX_TEXT), note: `Google ${f.type.split('.').pop()} read as ${as === 'text/csv' ? 'CSV (first sheet only)' : 'plain text'}${raw.length > MAX_TEXT ? '; cut short, only the first part is shown' : ''}`};
  }
  if (f.type.startsWith('application/vnd.google-apps.')) throw new Error(`"${f.name}" is a Google ${f.type.split('.').pop()}, which Tina cannot read as text.`);
  if ((f.size ?? 0) > MAX_BYTES) throw new Error(`"${f.name}" is larger than 15 MB, so Tina did not read it.`);
  const data = await download(g, f.id);
  const x = await extract({filename: f.name, mime: f.type, size: data.length, data});
  if (x === undefined) throw new Error(`"${f.name}" (${f.type}) is not a kind of file Tina can read from Drive as text. She can read Google Docs, Sheets and Slides, Word .docx, Excel .xlsx, CSV and text files. A PDF can be sent to her as an attachment instead.`);
  if (typeof x === 'string') throw new Error(`"${f.name}" could not be read: ${x}`);
  return {file: f, text: x.text, note: x.note};
}

export async function download(g: Google, id: string): Promise<Buffer> {
  return await g.call('GET', `${API}/files/${idOk(id)}`, {query: {alt: 'media', supportsAllDrives: true}, raw: true}) as Buffer;
}

function mustTakeFiles(f: DriveItem): void {
  if (!f.folder) throw new Error(`"${f.name}" is not a folder.`);
  if (!f.canAdd) throw new Error(`Tina may not add to the folder "${f.name}". Whoever owns it must share it with her as an editor.`);
}

/** Add a file to a shared folder. A file of the same name is not replaced: Drive keeps both. */
export async function upload(g: Google, o: {name: string; mime: string; data: Buffer; folder: DriveItem}): Promise<DriveItem> {
  mustTakeFiles(o.folder);
  if (o.data.length > MAX_UPLOAD) throw new Error(`"${o.name}" is larger than 5 MB, which is more than Tina can file in one go.`);
  const boundary = `tina_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({name: o.name, parents: [o.folder.id]})}\r\n--${boundary}\r\nContent-Type: ${o.mime || 'application/octet-stream'}\r\n\r\n`),
    o.data, Buffer.from(`\r\n--${boundary}--`),
  ]);
  return item(await g.call('POST', UPLOAD, {query: {uploadType: 'multipart', supportsAllDrives: true, fields: FIELDS}, headers: {'content-type': `multipart/related; boundary=${boundary}`}, body}));
}

export async function createFolder(g: Google, name: string, parent: DriveItem): Promise<DriveItem> {
  mustTakeFiles(parent);
  if (!name.trim() || /[\\/]/.test(name)) throw new Error('A folder name cannot be empty or contain a slash.');
  return item(await g.call('POST', `${API}/files`, {query: {supportsAllDrives: true, fields: FIELDS}, json: {name: name.trim(), mimeType: FOLDER, parents: [parent.id]}}));
}
