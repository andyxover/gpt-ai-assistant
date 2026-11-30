import {renameSync, writeFileSync} from 'node:fs';
import {link} from './core/identity.js';
import {orgFile} from './store.js';
import type {Org, Role, User} from './types.js';

const ROLES: Role[] = ['principal', 'admin_staff', 'teacher'];
const EMAIL = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;

export interface StaffRow { email: string; name: string; role: Role }
export interface StaffPlan { rows: StaffRow[]; problems: string[] }

/**
 * Read a staff list: one person per line, `email,name,role`. The role may be left out (teacher).
 * A header line and blank lines are skipped. Nothing is saved here; every problem is reported at once.
 */
export function readStaffList(text: string): StaffPlan {
  const rows: StaffRow[] = []; const problems: string[] = []; const seen = new Set<string>();
  text.replace(/^﻿/, '').split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    const [email = '', name = '', role = ''] = line.split(',').map((c) => c.trim().replace(/^"(.*)"$/, '$1').trim());
    if (i === 0 && !email.includes('@')) return; // header
    const at = `Line ${i + 1}`;
    const e = email.toLowerCase();
    if (!EMAIL.test(e)) { problems.push(`${at}: "${email}" is not an email address.`); return; }
    if (seen.has(e)) { problems.push(`${at}: ${e} is listed twice.`); return; }
    const r = (role.toLowerCase().replace(/[\s-]+/g, '_') || 'teacher') as Role;
    if (!ROLES.includes(r)) { problems.push(`${at}: role "${role}" is not one of ${ROLES.join(', ')}.`); return; }
    if (!name) { problems.push(`${at}: ${e} has no name.`); return; }
    seen.add(e); rows.push({email: e, name, role: r});
  });
  return {rows, problems};
}

const idFrom = (email: string) => email.slice(0, email.indexOf('@')).replace(/[^a-z0-9]+/g, '.').replace(/^\.+|\.+$/g, '') || 'user';

/**
 * Add the people on a staff list and register their email addresses. A person already known by that
 * address keeps their id. There is exactly one principal: a list that would make a second one is refused.
 */
export function importStaff(org: Org, rows: StaffRow[], emailOwner: (email: string) => User | undefined): {org: Org; added: string[]; updated: string[]; links: {email: string; id: string}[]} {
  const users = org.users.map((u) => ({...u}));
  const added: string[] = []; const updated: string[] = []; const links: {email: string; id: string}[] = [];
  for (const r of rows) {
    let u = users.find((x) => x.id === emailOwner(r.email)?.id);
    if (!u) {
      let id = idFrom(r.email);
      for (let n = 2; users.some((x) => x.id === id); n++) id = `${idFrom(r.email)}.${n}`;
      u = {id, name: r.name, role: r.role}; users.push(u); added.push(id);
    } else if (u.name !== r.name || u.role !== r.role) { u.name = r.name; u.role = r.role; updated.push(u.id); }
    links.push({email: r.email, id: u.id});
  }
  const principals = users.filter((u) => u.role === 'principal');
  if (principals.length > 1) throw new Error(`There can be only one principal, and this list would make ${principals.length}: ${principals.map((p) => p.name).join(', ')}. Nothing was changed.`);
  return {org: {...org, users}, added, updated, links};
}

export function saveStaff(result: ReturnType<typeof importStaff>): void {
  const file = orgFile();
  writeFileSync(`${file}.tmp`, `${JSON.stringify(result.org, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
  for (const l of result.links) link(result.org, 'email', l.email, l.id);
}
