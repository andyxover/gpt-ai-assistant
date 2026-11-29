import assert from 'node:assert/strict';
import {test} from 'node:test';
import {canOpenPeriod, canUpdate, currentUser, visibleCinemas} from '../src/auth.js';
import {addWorkdays, lastWorkdayOfMonth, workdaysBetween} from '../src/calendar.js';
import {delays, dueDate, lightFor, matrix, newPeriod, review, summarize, updateStep} from '../src/close.js';
import type {CloseCalendar, Org} from '../src/types.js';

const org: Org = {
  name: 'T', holidays: ['2026-12-25'], makeupWorkdays: [],
  cinemas: [{id: 'C01', name: '影城 01'}, {id: 'C02', name: '影城 02'}],
  users: [{id: 'cfo', name: 'CFO', role: 'cfo'}, {id: 'gm', name: 'GM', role: 'executive'}, {id: 'a1', name: 'A1', role: 'cinema_accounting', cinemas: ['C01']}],
};
const cal: CloseCalendar = {steps: [
  {id: 'S1', offset: -1, name: '應付截止', ownerRole: '影城會計', dependsOn: []},
  {id: 'S2', offset: 0, name: '營收截止', ownerRole: '影城會計', dependsOn: []},
  {id: 'S3', offset: 1, name: '營收對帳', ownerRole: '影城會計', dependsOn: ['S2']},
  {id: 'S4', offset: 2, name: '關帳', ownerRole: '總部會計', dependsOn: ['S3']},
]};
const NOW = '2026-12-01T00:00:00Z';

test('working-day math skips weekends and holidays', () => {
  assert.equal(lastWorkdayOfMonth('2026-11', org), '2026-11-30'); // Monday
  assert.equal(lastWorkdayOfMonth('2026-10', org), '2026-10-30'); // 31st is Saturday
  assert.equal(addWorkdays('2026-11-30', -1, org), '2026-11-27'); // back over the weekend
  assert.equal(addWorkdays('2026-12-24', 1, org), '2026-12-28'); // skips holiday Fri + weekend
  assert.equal(workdaysBetween('2026-11-27', '2026-11-30', org), 1);
  assert.equal(workdaysBetween('2026-11-30', '2026-11-30', org), 0);
});

test('due dates follow D-offsets from D0', () => {
  const p = newPeriod('2026-11', org, cal, 'cfo', NOW);
  assert.equal(p.d0, '2026-11-30');
  assert.deepEqual(cal.steps.map((s) => dueDate(p, s, org)), ['2026-11-27', '2026-11-30', '2026-12-01', '2026-12-02']);
});

test('lights: grey before due, yellow at 1 day late, red at 2', () => {
  const st = {status: 'in_progress' as const};
  assert.deepEqual(lightFor(st, '2026-12-01', '2026-12-01', org), {light: 'grey', daysLate: 0});
  assert.deepEqual(lightFor(st, '2026-12-01', '2026-12-02', org), {light: 'yellow', daysLate: 1});
  assert.deepEqual(lightFor(st, '2026-12-01', '2026-12-03', org), {light: 'red', daysLate: 2});
  // a Friday deadline checked on Monday is one working day late, not three
  assert.equal(lightFor(st, '2026-11-27', '2026-11-30', org).light, 'yellow');
  // done late stays green but remembers the slip for the review
  assert.deepEqual(lightFor({status: 'done', doneOn: '2026-12-03'}, '2026-12-01', '2026-12-10', org), {light: 'green', daysLate: 2});
});

test('delays list is sorted and flags red items for the manager', () => {
  const p = newPeriod('2026-11', org, cal, 'cfo', NOW);
  updateStep(p, cal, 'C01', 'S1', 'done', 'a1', NOW, '2026-11-27');
  updateStep(p, cal, 'C01', 'S2', 'done', 'a1', NOW, '2026-11-30');
  const d = delays(p, org, cal, '2026-12-02');
  // C02 has S1 (3 days late), S2 (2 days), S3 (1 day); C01 has S3 (1 day)
  assert.deepEqual(d.map((x) => `${x.cinemaId}/${x.stepId}/${x.daysLate}/${x.notifyManager}`), ['C02/S1/3/true', 'C02/S2/2/true', 'C01/S3/1/false', 'C02/S3/1/false']);
  assert.deepEqual(d.find((x) => x.cinemaId === 'C02' && x.stepId === 'S3')!.blockedBy, ['S2']);
  const s = summarize(p, org, cal, '2026-12-02');
  assert.equal(s.dayLabel, 'D+2');
  assert.deepEqual(s.redCinemas, ['C02']);
  assert.deepEqual(s.yellowCinemas, ['C01']);
  assert.equal(s.slowest?.cinemaId, 'C02');
});

test('updateStep warns on open upstream, rejects future dates and closed periods', () => {
  const p = newPeriod('2026-11', org, cal, 'cfo', NOW);
  const r = updateStep(p, cal, 'C01', 'S3', 'done', 'a1', NOW, '2026-12-01');
  assert.match(r.warnings[0], /S2/);
  assert.throws(() => updateStep(p, cal, 'C01', 'S2', 'done', 'a1', NOW, '2026-12-01', undefined, '2026-12-05'), /不可晚於今天/);
  assert.throws(() => updateStep(p, cal, 'C99', 'S1', 'done', 'a1', NOW, '2026-12-01'), /找不到影城/);
  p.closedOn = '2026-12-05';
  assert.throws(() => updateStep(p, cal, 'C01', 'S1', 'done', 'a1', NOW, '2026-12-06'), /已關帳/);
});

test('review reports close days, variance and the bottleneck step', () => {
  const p = newPeriod('2026-11', org, cal, 'cfo', NOW);
  const done = (c: string, s: string, on: string) => updateStep(p, cal, c, s, 'done', 'x', NOW, on, undefined, on);
  done('C01', 'S1', '2026-11-27'); done('C01', 'S2', '2026-11-30'); done('C01', 'S3', '2026-12-01'); done('C01', 'S4', '2026-12-02');
  done('C02', 'S1', '2026-11-27'); done('C02', 'S2', '2026-11-30'); done('C02', 'S3', '2026-12-03'); done('C02', 'S4', '2026-12-04');
  const r = review(p, org, cal, '2026-12-10');
  assert.equal(r.closed, true);
  assert.equal(r.closeDays, 4); // slowest cinema finished on D+4
  assert.equal(r.plannedCloseDays, 2);
  assert.deepEqual(r.planVariance.find((v) => v.stepId === 'S3'), {stepId: 'S3', stepName: '營收對帳', due: '2026-12-01', lateCinemas: 1, avgDaysLate: 2, maxDaysLate: 2, originated: 1});
  // S4 was late only because S3 was: inherited, not a bottleneck of its own
  assert.equal(r.planVariance.find((v) => v.stepId === 'S4')!.originated, 0);
  assert.equal(r.shortenCandidates.some((s) => s.stepId === 'S4'), false);
  assert.deepEqual(r.workload.find((w) => w.ownerRole === '總部會計'), {ownerRole: '總部會計', steps: 1, lateItems: 1, originatedItems: 0, totalDaysLate: 2});
  assert.ok(r.shortenCandidates.some((s) => s.stepId === 'S3'));
  assert.equal(r.slowestCinemas[0].cinemaId, 'C02');
  assert.equal(r.incomplete, 0);
});

test('permissions: identity from the environment, cinema staff see only their own', () => {
  assert.throws(() => currentUser(org, undefined), /未設定使用者身分/);
  assert.throws(() => currentUser(org, 'chairman'), /未授權/);
  const a1 = currentUser(org, 'a1'); const cfo = currentUser(org, 'cfo'); const gm = currentUser(org, 'gm');
  assert.deepEqual(visibleCinemas(a1), ['C01']);
  assert.equal(visibleCinemas(cfo), undefined);
  assert.equal(canUpdate(a1, 'C01'), true);
  assert.equal(canUpdate(a1, 'C02'), false);
  assert.equal(canUpdate(gm, 'C01'), false); // executives read only
  assert.equal(canOpenPeriod(a1), false);
  const p = newPeriod('2026-11', org, cal, 'cfo', NOW);
  assert.equal(matrix(p, org, cal, '2026-12-01', visibleCinemas(a1)).every((c) => c.cinemaId === 'C01'), true);
});
