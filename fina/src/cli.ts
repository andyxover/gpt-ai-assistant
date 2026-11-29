import {pathToFileURL} from 'node:url';
import {addWorkdays, isWorkday, todayISO} from './calendar.js';
import {dueDate, newPeriod, updateStep} from './close.js';
import {dailyText, matrixText, reviewText} from './report.js';
import {loadCalendar, loadOrg, loadPeriod, savePeriod} from './store.js';
import type {CloseCalendar, Org, Period} from './types.js';

const org = loadOrg();
const cal = loadCalendar();
const [cmd = 'status', periodArg, asOfArg] = process.argv.slice(2);
const period = periodArg ?? '2026-11';

/** Deterministic sample progress so the demo looks the same every run. */
export function seedDemo(o: Org, c: CloseCalendar, per: string, asOf: string, full = false, d0?: string): Period {
  const p = newPeriod(per, o, c, 'cfo', `${asOf}T00:00:00Z`, d0);
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  o.cinemas.forEach((cin, ci) => {
    let carry = ci === 8 ? 3 : ci === 2 || ci === 12 ? 1 : 0; // a few cinemas run late
    for (const s of c.steps) {
      const due = dueDate(p, s, o);
      const slip = carry + (s.id === 'S5' && rnd() < 0.3 ? 1 : 0) - (s.id === 'S2' && rnd() < 0.7 ? 1 : 0);
      const doneOn = addWorkdays(due, slip, o);
      if (full || doneOn <= asOf) updateStep(p, c, cin.id, s.id, 'done', 'demo', `${doneOn}T09:00:00Z`, full ? doneOn : asOf, slip > 0 ? '示範資料：延後完成' : undefined, doneOn);
      else if (due <= asOf) { updateStep(p, c, cin.id, s.id, 'in_progress', 'demo', `${asOf}T09:00:00Z`, asOf, s.id === 'S5' ? '行動支付撥款明細尚未取得' : '進行中'); break; }
      else break;
      if (slip > carry) carry = slip;
    }
  });
  return p;
}

const direct = import.meta.url === pathToFileURL(process.argv[1] ?? '').href; // only act when run as a command, not when imported
if (!direct) {
  // imported for seedDemo
} else if (cmd === 'demo') {
  // With no arguments the demo is anchored to today: the close reached D0 three working days ago, so it is mid-flight right now.
  let asOf = asOfArg ?? todayISO();
  if (!asOfArg) while (!isWorkday(asOf, org)) asOf = addWorkdays(asOf, -1, org);
  const d0 = periodArg ? undefined : addWorkdays(asOf, -3, org);
  const per = periodArg ?? d0!.slice(0, 7);
  const p = seedDemo(org, cal, per, asOf, false, d0);
  savePeriod(p);
  console.log(matrixText(p, org, cal, asOf), '\n');
  console.log(dailyText(p, org, cal, asOf), '\n');
  console.log(reviewText(seedDemo(org, cal, per, asOf, true, d0), org, cal, addWorkdays(asOf, 30, org)));
} else {
  const p = loadPeriod(period);
  if (!p) { console.error(`尚未開立 ${period}。先執行 npm run demo，或由 Fina 呼叫 close_open_period。`); process.exit(1); }
  const asOf = asOfArg ?? todayISO();
  console.log(cmd === 'daily' ? dailyText(p, org, cal, asOf) : cmd === 'review' ? reviewText(p, org, cal, asOf) : matrixText(p, org, cal, asOf));
}
