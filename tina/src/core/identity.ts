import {randomInt} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DATA_DIR} from '../store.js';
import type {Org, User} from '../types.js';
import type {Channel} from './types.js';

/**
 * Maps a channel identity (email address, Telegram id, Teams user id) to a person in the organisation.
 * Chat apps know nothing about who works here, so each person links their account once with a
 * one-time code an administrator issues for them. Email addresses can be pre-registered instead.
 */
interface Links { links: Record<string, string>; codes: Record<string, {userId: string; expires: number}> }
const file = () => join(DATA_DIR, 'identities.json');
const key = (channel: Channel, senderKey: string) => `${channel}:${senderKey.trim().toLowerCase()}`;

function load(): Links {
  return existsSync(file()) ? (JSON.parse(readFileSync(file(), 'utf8')) as Links) : {links: {}, codes: {}};
}
function save(l: Links): void {
  mkdirSync(DATA_DIR, {recursive: true});
  writeFileSync(`${file()}.tmp`, JSON.stringify(l, null, 2));
  renameSync(`${file()}.tmp`, file());
}

export function resolveUser(org: Org, channel: Channel, senderKey: string): User | undefined {
  const id = load().links[key(channel, senderKey)];
  return id ? org.users.find((u) => u.id === id) : undefined;
}
/** Every channel address linked to a person, e.g. [{channel: 'telegram', address: '555'}]. */
export function addressesFor(userId: string): {channel: Channel; address: string}[] {
  return Object.entries(load().links).filter(([, id]) => id === userId).map(([k]) => ({channel: k.slice(0, k.indexOf(':')) as Channel, address: k.slice(k.indexOf(':') + 1)}));
}
export const linkCount = (): number => Object.keys(load().links).length;
export function link(org: Org, channel: Channel, senderKey: string, userId: string): void {
  if (!org.users.some((u) => u.id === userId)) throw new Error(`No such user: ${userId}`);
  const l = load();
  l.links[key(channel, senderKey)] = userId;
  save(l);
}
/** Issue a 6-digit pairing code for a person. Valid for `ttlMin` minutes, usable once. */
export function issueCode(org: Org, userId: string, ttlMin = 30, now = Date.now()): string {
  if (!org.users.some((u) => u.id === userId)) throw new Error(`No such user: ${userId}`);
  const l = load();
  for (const [c, v] of Object.entries(l.codes)) if (v.expires < now || v.userId === userId) delete l.codes[c];
  let code: string;
  do code = String(randomInt(0, 1_000_000)).padStart(6, '0'); while (l.codes[code]);
  l.codes[code] = {userId, expires: now + ttlMin * 60_000};
  save(l);
  return code;
}
/** Redeem a pairing code sent from a chat account. Returns the linked user, or undefined if the code is wrong or expired. */
export function redeemCode(org: Org, channel: Channel, senderKey: string, text: string, now = Date.now()): User | undefined {
  const m = text.trim().match(/^\D{0,12}(\d{6})\D{0,4}$/);
  if (!m) return undefined;
  const l = load();
  const hit = l.codes[m[1]];
  if (!hit || hit.expires < now) return undefined;
  delete l.codes[m[1]];
  l.links[key(channel, senderKey)] = hit.userId;
  save(l);
  return org.users.find((u) => u.id === hit.userId);
}
