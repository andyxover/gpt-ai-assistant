import {mkdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {z} from 'zod';
import {DOCX_MIME, makeDocx} from './core/docx.js';
import {registerFile} from './core/files.js';
import type {OutFile} from './core/types.js';
import {type TinaTool, type ToolCtx, type ToolResult, tool} from './skills.js';
import {DATA_DIR} from './store.js';

/**
 * Handing a document back. The principal sends a Word file to proofread; Tina returns the corrected text as a
 * new Word file attached to her reply, on the same channel. It goes only to the person she is answering, so it
 * needs no confirmation. The file is also numbered, so it can then be filed in Drive or attached to an email.
 */
const MAX_FILES = 3;
const safe = (s: string) => s.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').trim().slice(0, 120) || 'document';

export function documentTools(ctx: ToolCtx, out: OutFile[]): TinaTool[] {
  if (ctx.user.role !== 'principal') return [];
  return [tool(ctx, 'return_document', 'Send back a Word document', 'Makes a Word (.docx) file from text and attaches it to your reply to the person you are talking to. Use it to return a proofread or drafted document. Write the full final text: "# ", "## ", "### " start headings, a blank line separates paragraphs, "- " starts a bullet, **text** is bold. The original file\'s fonts, tables, images and layout are not carried over, so say so when the original had them, and say in your reply what you changed.', false,
    {filename: z.string().min(1).max(120).describe('file name, e.g. "Staff letter (proofread).docx"'), content: z.string().min(1).max(200_000).describe('the complete text of the document')},
    async (a: {filename: string; content: string}): Promise<ToolResult> => {
      if (out.length >= MAX_FILES) throw new Error(`At most ${MAX_FILES} files can go with one reply.`);
      const filename = `${safe(a.filename.replace(/\.docx?$/i, ''))}.docx`;
      const data = await makeDocx(a.content);
      const at = new Date().toISOString();
      const dir = join(DATA_DIR, 'outgoing', at.slice(0, 10));
      mkdirSync(dir, {recursive: true});
      const path = join(dir, `${at.slice(11, 19).replace(/:/g, '')}-${filename}`);
      writeFileSync(path, data);
      const id = registerFile(ctx.user.id, filename, DOCX_MIME, data.length, path, at);
      out.push({filename, mime: DOCX_MIME, data});
      return {text: `"${filename}" is attached to your reply (file number ${id}, ${Math.max(1, Math.round(data.length / 1024))} KB). Tell the person it is attached and what you changed. To file it in Drive or email it, use its file number.`};
    })];
}
