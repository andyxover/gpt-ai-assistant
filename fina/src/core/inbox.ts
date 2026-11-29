import {appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DATA_DIR} from '../store.js';
import {registerFile} from './files.js';
import type {Attachment, Inbound} from './types.js';

const dir = () => join(DATA_DIR, 'inbox');
const seenFile = () => join(DATA_DIR, 'seen.txt');

/** True the first time a message id is seen; false for redeliveries. */
export function firstTime(channel: string, messageId: string): boolean {
  const k = `${channel}:${messageId}`;
  mkdirSync(DATA_DIR, {recursive: true});
  const seen = existsSync(seenFile()) ? readFileSync(seenFile(), 'utf8').split('\n') : [];
  if (seen.includes(k)) return false;
  appendFileSync(seenFile(), `${k}\n`);
  return true;
}

const safe = (s: string) => s.replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(0, 80) || 'file';

/** Keep every inbound message and its attachments on disk, so nothing a person sends is lost. */
export function store(msg: Inbound, userId: string | undefined): Attachment[] {
  const day = msg.receivedAt.slice(0, 10);
  const base = join(dir(), day, `${msg.channel}-${safe(msg.messageId)}`);
  mkdirSync(base, {recursive: true});
  const saved = msg.attachments.map((a, i) => {
    const path = join(base, `${i + 1}-${safe(a.filename)}`);
    if (a.data) writeFileSync(path, a.data);
    // files from identified people get a number, so Fina's tools can be pointed at them
    const id = userId && a.data ? registerFile(userId, a.filename, a.mime, a.size, path, msg.receivedAt) : undefined;
    return {...a, path, id};
  });
  writeFileSync(join(base, 'message.json'), JSON.stringify({channel: msg.channel, messageId: msg.messageId, senderKey: msg.senderKey, senderVerified: msg.senderVerified, userId: userId ?? null, subject: msg.subject, text: msg.text, receivedAt: msg.receivedAt, attachments: saved.map(({data: _d, ...rest}) => rest)}, null, 2));
  return saved;
}
