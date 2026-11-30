import assert from 'node:assert/strict';
import {test} from 'node:test';
import {importStaff, readStaffList} from '../src/staff.js';
import type {Org} from '../src/types.js';

const org: Org = {name: 'T', users: [{id: 'principal', name: 'P', role: 'principal'}, {id: 'andy', name: 'Andy', role: 'admin_staff'}], holidays: [], makeupWorkdays: []};

test('Staff list: reads email,name,role with a header, a default role, and reports every problem at once', () => {
  const ok = readStaffList('﻿email,name,role\nA.Lee@School.test, "Amy Lee" ,Teacher\nbob@school.test,Bob Wu\n\ncarol@school.test,Carol,admin staff\n');
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(ok.rows, [{email: 'a.lee@school.test', name: 'Amy Lee', role: 'teacher'}, {email: 'bob@school.test', name: 'Bob Wu', role: 'teacher'}, {email: 'carol@school.test', name: 'Carol', role: 'admin_staff'}]);
  const bad = readStaffList('email,name,role\nnot-an-email,X,teacher\na@s.test,A,janitor\na@s.test,,teacher\nb@s.test,B\nb@s.test,B again');
  assert.equal(bad.problems.length, 4);
  assert.equal(bad.rows.length, 1);
});

test('Staff import: adds new people, keeps the id of someone already known by that address, and refuses a second principal', () => {
  const owner = (e: string) => (e === 'andy@school.test' ? org.users[1] : undefined);
  const r = importStaff(org, [{email: 'andy@school.test', name: 'Andy S', role: 'admin_staff'}, {email: 'amy.lee@school.test', name: 'Amy', role: 'teacher'}, {email: 'andy@other.test', name: 'Other Andy', role: 'teacher'}], owner);
  assert.deepEqual(r.added, ['amy.lee', 'andy.2']);
  assert.deepEqual(r.updated, ['andy']);
  assert.deepEqual(r.links, [{email: 'andy@school.test', id: 'andy'}, {email: 'amy.lee@school.test', id: 'amy.lee'}, {email: 'andy@other.test', id: 'andy.2'}]);
  assert.equal(org.users.length, 2, 'the list passed in is not changed');
  assert.throws(() => importStaff(org, [{email: 'x@school.test', name: 'X', role: 'principal'}], () => undefined), /only one principal/);
});
