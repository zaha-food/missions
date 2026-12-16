/* ============================================================ team scores

   Who's doing well, who needs support — over any period, against the
   period before. Everything comes from team_scores() (file 88): the same
   rules as the end-of-day and Monday messages, so the numbers always
   agree. Temperature fails never count against anyone; a mission nobody
   signed isn't put on a person; closings are judged on the ones a
   person LED. */

let SC_PERIOD = 'thisweek';
let SC_PERSON = null;          // tap a name: openings & closings they were on
let SC_CACHE = null;
let SC_KIND = 'closing';       // which key missions to list: closing | opening | both
let SC_ALL = false;            // show the whole list, not just the latest 20           // the last period fetched (2 min), so a tap doesn't reload

function scPeriod(key) {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: TZ });
  const d = s => new Date(s + 'T12:00:00Z');
  const iso = x => x.toISOString().slice(0, 10);
  const add = (s, n) => { const x = d(s); x.setUTCDate(x.getUTCDate() + n); return iso(x); };
  const dow = d(today).getUTCDay() || 7;            // 1 = Mon … 7 = Sun
  const mon = add(today, 1 - dow);
  switch (key) {
    case 'lastweek': return [add(mon, -7), add(mon, -1), 'Last week'];
    case '4weeks':   return [add(today, -27), today, 'Last 4 weeks'];
    case 'month':    return [today.slice(0, 8) + '01', today, 'This month'];
    case '3months':  return [add(today, -89), today, 'Last 3 months'];
    default:         return [mon, today, 'This week'];
  }
}

async function viewScores() {
  const m = $('main');
  const [from, to, label] = scPeriod(SC_PERIOD);
  let S, error;
  if (SC_CACHE && SC_CACHE.key === from + to && Date.now() - SC_CACHE.at < 120000) S = SC_CACHE.S;
  else {
    m.innerHTML = `<h1>Team scores</h1><p class="sub">Loading…</p>`;
    ({ data: S, error } = await db.rpc('team_scores', { p_from: from, p_to: to }));
    if (!error) SC_CACHE = { key: from + to, S, at: Date.now() };
  }
  if (VIEW !== 'scores') return;
  if (error) return m.innerHTML = `<h1>Team scores</h1><div class="empty">${esc(error.message)}${
    /team_scores/.test(error.message) ? '<br><br>File 88 needs to be run in Supabase first.' : ''}</div>`;

  const pct = (a, b) => b > 0 ? Math.round(a * 100 / b) : null;
  const pctTxt = v => v == null ? '—' : v + '%';
  const delta = (now, before) => now == null || before == null ? ''
    : now > before ? `<span class="scup">▲ ${now - before}</span>`
    : now < before ? `<span class="scdown">▼ ${before - now}</span>` : `<span class="scsame">= same</span>`;
  const day = s => new Date(s + 'T12:00:00').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  const T = S.team, P = S.prev_team;
  const tone = v => v == null ? '' : v >= 90 ? 'pass' : v >= 75 ? 'warn' : 'fail';

  let html = `<h1>Team scores</h1>
    <p class="sub">${esc(label)} · ${day(S.from)} – ${day(S.to)}. ▲▼ compare with the ${S.to === S.from ? 'day' : 'same length of time'} before (${day(S.prev_from)} – ${day(S.prev_to)}).</p>
    <div class="bar">${[['thisweek', 'This week'], ['lastweek', 'Last week'], ['4weeks', 'Last 4 weeks'],
                         ['month', 'This month'], ['3months', 'Last 3 months']]
      .map(([k, l]) => `<button class="btn ${SC_PERIOD === k ? 'on' : ''}" data-scp="${k}">${l}</button>`).join('')}</div>`;

  // ---- the team
  const cards = [
    ['Done', pct(T.done, T.due), pct(P.done, P.due), `${T.done} of ${T.due} missions`],
    ['On time', pct(T.on_time, T.done), pct(P.on_time, P.done), `${T.on_time} of ${T.done} done`],
    ['Complete', pct(T.complete, T.done), pct(P.complete, P.done), `${T.complete} had every line done`],
    ['Lines ticked', pct(T.lines_done, T.lines_total), pct(P.lines_done, P.lines_total), `${T.lines_done} of ${T.lines_total}`],
    ['Closings complete', pct(T.closings_complete, T.closings_done), pct(P.closings_complete, P.closings_done),
      `${T.closings_complete} of ${T.closings_done} closings`]];
  html += `<div class="glab">The team <span class="ln"></span></div><div class="stats">${cards.map(([l, v, b, s]) =>
    `<div class="stat"><div class="statn ${tone(v)}">${pctTxt(v)}</div><div class="statl">${l}</div>
       <div class="scsub">${esc(s)}</div><div class="scd">${delta(v, b)}</div></div>`).join('')}</div>`;
  if (S.temp_fails || S.problems) html += `<p class="scfacts">Also in this period: ${[
      S.temp_fails ? `🌡 ${S.temp_fails} temperature${S.temp_fails === 1 ? '' : 's'} out of range` : '',
      S.problems ? `⚠️ ${S.problems} problem${S.problems === 1 ? '' : 's'} reported` : ''].filter(Boolean).join(' · ')} — facts, not counted in anyone's score.</p>`;

  const people = S.people || [];
  if (!people.length) {
    m.innerHTML = html + `<div class="empty">Nothing signed in this period yet.</div>` + scHow();
    return scWire(m);
  }

  // ---- doing well / needs support
  const by = st => people.filter(p => p.status.status === st);
  const pcard = (p, cls, icon) => `<button class="sccard ${cls}" data-scn="${esc(p.name)}">
      <b>${icon} ${esc(p.name)}</b>${p.job ? ` <span class="chip grey">${esc(p.job)}</span>` : ''}
      <span>${esc(p.status.why)}</span></button>`;
  const well = by('well'), sup = by('support'), fresh = by('new');
  html += `<div class="sccols">
      <div><div class="glab">Doing well <span class="ln"></span></div>${
        well.map(p => pcard(p, 'well', '🏆')).join('') || '<div class="scnone">Nobody yet in this period.</div>'}</div>
      <div><div class="glab">Needs support <span class="ln"></span></div>${
        sup.map(p => pcard(p, 'support', '🤝')).join('') || '<div class="scnone">Nobody — good.</div>'}</div>
    </div>`;
  if (fresh.length) html += `<p class="scfacts">New — not enough missions yet to judge: ${fresh.map(p => esc(p.name)).join(', ')}</p>`;

  // ---- everyone
  const order = { support: 0, steady: 1, well: 2, new: 3 };
  const rows = people.slice().sort((a, b) => order[a.status.status] - order[b.status.status] || b.lines - a.lines);
  const chip = st => ({ well: '<span class="chip pass">Doing well</span>', steady: '<span class="chip grey">Steady</span>',
                        support: '<span class="chip warn">Needs support</span>', new: '<span class="chip grey">New</span>' })[st];
  const barTd = v => v == null ? '<td>—</td>'
    : `<td><span class="scbar"><i class="${tone(v)}" style="width:${v}%"></i></span> ${v}%</td>`;
  html += `<div class="glab">Everyone <span class="ln"></span></div>
    <p class="scfacts">Tap a name to see the openings and closings they were on.</p>
    <div class="wtablewrap"><table class="wtable sctable"><tr>
      <th>Name</th><th>Status</th><th>Missions</th><th>On time</th><th>vs before</th><th>Lines</th>
      <th>Closings led</th><th>Led complete</th><th>Closings helped</th><th>Days</th></tr>
      ${rows.map(p => {
        const ot = pct(p.on_time, p.missions), pot = pct(p.prev_on_time, p.prev_missions);
        const lc = pct(p.led_lines_done, p.led_lines_total);
        return `<tr class="${SC_PERSON === p.name ? 'scsel' : ''}">
          <td><button class="sclink" data-scn="${esc(p.name)}">${esc(p.name)}</button>${p.job ? `<br><small>${esc(p.job)}</small>` : ''}</td>
          <td>${chip(p.status.status)}</td>
          <td>${p.missions}${p.late ? ` <small>(${p.late} late)</small>` : ''}</td>
          ${barTd(ot)}<td>${delta(ot, pot) || '<small>—</small>'}</td>
          <td>${p.lines}</td><td>${p.closings_led}</td>${barTd(lc)}
          <td>${p.closings_joined}</td><td>${p.days}</td></tr>`; }).join('')}
    </table></div>`;

  // ---- 8 weeks of trend: on time % per person, one box per week
  const weeks = (S.weeks || []).filter((w, i, a) => w.team.due > 0 || a.slice(0, i).some(x => x.team.due > 0));
  if (weeks.length > 1) {
    const wk = w => new Date(w + 'T12:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
    const box = v => `<span class="scwk ${v == null ? 'none' : tone(v)}">${v == null ? '' : v + '%'}</span>`;
    const teamVals = weeks.map(w => pct(w.team.on_time, w.team.done));
    html += `<div class="glab">On time, week by week <span class="ln"></span></div>
      <p class="scfacts">Each box is one week, oldest on the left. Green 90%+ · amber 75–89% · red below 75% · blank = didn't work that week.</p>
      <div class="wtablewrap"><div class="sctrend" style="--w:${weeks.length}">
        <div class="sctr head"><b></b>${weeks.map(w => `<span class="scwh">w/c ${wk(w.week)}</span>`).join('')}</div>
        <div class="sctr"><b>Team</b>${teamVals.map(box).join('')}</div>
        ${rows.map(p => {
          const vals = weeks.map(w => { const x = (w.people || []).find(q => q.id === p.id); return x && x.missions ? pct(x.on_time, x.missions) : null; });
          return vals.some(v => v != null) ? `<div class="sctr"><b>${esc(p.name)}</b>${vals.map(box).join('')}</div>` : '';
        }).join('')}
      </div></div>`;
  }

  // ---- every opening and closing
  let keys = (S.key_missions || []).filter(k => SC_KIND === 'both' || k.kind === SC_KIND);
  if (SC_PERSON) keys = keys.filter(k => (k.people || []).includes(SC_PERSON));
  const kname = { closing: 'Closings', opening: 'Openings', both: 'Openings &amp; closings' }[SC_KIND];
  const total = keys.length;
  if (!SC_ALL) keys = keys.slice(0, 20);
  html += `<div class="glab sckeyhead">${kname}${SC_PERSON ? ` with ${esc(SC_PERSON)}` : ''} <span class="ln"></span></div>
    <div class="bar">${[['closing', 'Closings'], ['opening', 'Openings'], ['both', 'Both']]
      .map(([k, l]) => `<button class="btn ${SC_KIND === k ? 'on' : ''}" data-sck="${k}">${l}</button>`).join('')}
      ${SC_PERSON ? `<button class="btn" data-scn="">← Everyone's</button>` : ''}</div>`;
  if (!keys.length) html += `<div class="empty">None in this period.</div>`;
  else html += `<div class="sckeys">${keys.map(k => {
      const lp = k.lines_total ? Math.round(k.lines_done * 100 / k.lines_total) : null;
      const state = !k.done ? '<span class="chip fail">Not done</span>'
        : k.late ? `<span class="chip warn">${k.minutes_late || ''} min late</span>` : '<span class="chip pass">On time</span>';
      return `<div class="sckey ${!k.done ? 'miss' : lp != null && lp < 100 ? 'short' : ''}">
        <div class="sckd"><b>${day(k.date)}</b><span>${esc(k.task)}${k.side && k.side !== 'Guide' ? ' · ' + esc(k.side) : ''}</span></div>
        <div class="sckp">${k.done ? (k.people || []).map(n => n === k.signer ? `<b>${esc(n)}</b>` : esc(n)).join(' + ')
          + (k.people && k.people.length > 1 ? ' <small>(bold = led)</small>' : '') + ` · ${hhmm(k.signed_at)}` : '—'}</div>
        <div class="sckl">${lp != null ? `<span class="scbar"><i class="${tone(lp)}" style="width:${lp}%"></i></span> ${k.lines_done}/${k.lines_total}` : ''}</div>
        <div>${state}</div>
        ${k.not_done && k.not_done.length ? `<div class="scknd">Not done: ${k.not_done.map(esc).join(', ')}</div>` : ''}
      </div>`; }).join('')}</div>
    ${total > keys.length ? `<div class="bar"><button class="btn" data-scall>Show all ${total}</button></div>` : ''}`;

  m.innerHTML = html + scHow();
  scWire(m);
}

function scHow() {
  return `<details class="schow"><summary>How the scores work</summary>
    <p><b>Done</b> — missions with a "done by" time that were signed. "Any time" tasks and ones marked "not needed" aren't counted.</p>
    <p><b>On time</b> — signed by the "done by" time. <b>Complete</b> — every line done, including lines finished later.</p>
    <p><b>Status</b> — <b>New</b>: fewer than 5 missions and 2 closings in the period. <b>Needs support</b>: on time below 75%, or the closings they led were below 90% complete. <b>Doing well</b>: 90%+ on time and the closings they led 97%+ complete. <b>Steady</b>: in between.</p>
    <p><b>Fair by design</b> — temperature fails never count against anyone (finding one is the system working). A mission nobody signed isn't put on a person — that waits for the rota. Closings are judged on the ones a person <b>led</b>; helping on someone else's never counts against you. Lines are credited to whoever ticked them, so it's only accurate when everyone taps <b>Join</b>.</p>
  </details>`;
}

function scWire(m) {
  m.querySelectorAll('[data-scp]').forEach(b => b.onclick = () => { SC_PERIOD = b.dataset.scp; SC_PERSON = null; SC_ALL = false; viewScores(); });
  m.querySelectorAll('[data-sck]').forEach(b => b.onclick = () => { SC_KIND = b.dataset.sck; SC_ALL = false; viewScores(); });
  const all = m.querySelector('[data-scall]'); if (all) all.onclick = () => { SC_ALL = true; viewScores(); };
  m.querySelectorAll('[data-scn]').forEach(b => b.onclick = () => {
    SC_PERSON = b.dataset.scn && SC_PERSON !== b.dataset.scn ? b.dataset.scn : null;
    viewScores().then(() => { const k = m.querySelector('.sckeyhead'); if (SC_PERSON && k) k.scrollIntoView({ behavior: 'smooth', block: 'start' }); });
  });
}
