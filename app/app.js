console.log('MISSIONS BUILD v3 — floor picker + switcher');
/* Zaha Missions — staff iPad app.
   The device is never signed in. It reads the board, and writes nothing
   except through submit_check(), which refuses to act without a PIN. */

const TZ = 'Europe/London';

/* This screen must be paired before it can read anything. The key it
   receives travels on every request; without it the database returns
   nothing, so the address alone gives away no part of the operation. */
const TOKEN_KEY = 'missions_device_token';
const AREA_KEY  = 'missions_device_area';
const getTok = () => { try { return localStorage.getItem(TOKEN_KEY); } catch { return null; } };
const setTok = t => { try { localStorage.setItem(TOKEN_KEY, t); } catch {} };
const clearTok = () => { try { localStorage.removeItem(TOKEN_KEY); localStorage.removeItem(AREA_KEY); } catch {} };

const makeClient = token => supabase.createClient(window.MISSIONS.url, window.MISSIONS.key,
  token ? { global: { headers: { 'x-device-token': token } } } : undefined);
let db = makeClient(getTok());

/* The iPad's own clock decides what time a record claims to be. A screen
   twenty minutes out would file wrong legal times, so we anchor to the
   server and correct for the difference. */
let CLOCK_OFFSET = 0;              // ms to add to this device's clock
let CLOCK_ANCHORED = false;
const serverNow = () => new Date(Date.now() + CLOCK_OFFSET);

const hhmm = iso => iso ? new Date(iso).toLocaleTimeString('en-GB',
  { hour: '2-digit', minute: '2-digit', timeZone: TZ }) : '—';
const dayTime = iso => iso ? new Date(iso).toLocaleString('en-GB',
  { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit',
    minute: '2-digit', timeZone: TZ }) : null;
const todayLondon = () => new Date().toLocaleDateString('en-CA', { timeZone: TZ });
const esc = s => String(s ?? '').replace(/[&<>"]/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

let STATE = { stations: [], occ: [], shifts: [] };
let JOB = null;       // the check currently open
let LAST_JOB = null;  // kept so the finish screen knows what was just done

const $ = id => document.getElementById(id);
const sheet = () => $('sheet');
// on a one-station screen the open task lives ON the board, not in a pop-up
let INLINE_EL = null;
const panel = () => (JOB && JOB.inline && INLINE_EL) ? INLINE_EL : $('panel');

/* Is someone in the middle of something? Then the screen must not be
   redrawn underneath them. A task open on the board is not "busy" — its
   ticks are kept, and redrawing leaves it exactly as it was. */
function busy() {
  return !!document.querySelector('.ov') || !!(JOB && (!JOB.inline || JOB.hold));
}

/* ---------------------------------------------------------------- board */

/* Which floor is this iPad? Chosen once and remembered. A switcher lets
   anyone look at the other floor, and it snaps back on its own — leftover
   state on a screen that belongs to nobody is how the wrong list reaches
   the next person. */
const HOME_KEY = 'missions_home_area';
const homeArea = () => { try { return localStorage.getItem(HOME_KEY); } catch { return null; } };
const setHomeArea = id => { try { localStorage.setItem(HOME_KEY, id); } catch {} };
let VIEWING = null;
let REVERT_AT = 0;

/* THE ROLE PICKER (Phase 1). Every iPad opens on a picker — Guide, Grill
   Maker, Prep Maker, Team Lead — and remembers the role it was last on.
   It replaces the old "Other floor" switch: any iPad can open any role. */
const ROLE_KEY = 'missions_role';
let ROLE = (() => { try { return localStorage.getItem(ROLE_KEY) || null; } catch { return null; } })();
function setRole(id) {
  if (document.querySelector('.ov')) return;          // never mid-PIN or mid-pop-up
  if (ROLE === LEAD_ROLE) LEAD = null;            // leaving Team Lead locks it
  ROLE = id || null;
  try { ROLE ? localStorage.setItem(ROLE_KEY, ROLE) : localStorage.removeItem(ROLE_KEY); } catch {}
  if (JOB && JOB.inline) JOB = null;
  if (INLINE_EL) INLINE_EL.dataset.occ = '';
  load();
}
window.setRole = setRole;

/* TEAM LEAD — opened with the PIN of someone with Team Lead access (or a
   manager/founder). Never remembered: it locks after 5 minutes untouched
   and goes back to the picker. The PIN is kept in memory only, and sent
   with every Team Lead request so the server checks it each time. */
const LEAD_ROLE = '__lead', LEAD_IDLE_MS = 5 * 60000;
let LEAD = null;                                     // { pin, name, at }
function openLead() {
  askPin(async pin => {
    const { data, error } = await db.rpc('lead_login', { p_pin: pin });
    if (error) return { error: error.message };
    if (!data || !data.ok) return { error: (data && data.error) || 'Could not sign in' };
    LEAD = { pin, name: data.name, at: Date.now() };
    ROLE = LEAD_ROLE;                                // in memory only
    if (INLINE_EL) INLINE_EL.dataset.occ = '';
    JOB = null;
    load();
    return {};
  }, 'Team Lead');
}
function exitLead() {
  LEAD = null;
  if (ROLE === LEAD_ROLE) { ROLE = null; if (sheet().classList.contains('open')) closeSheet(); load(); }
}
document.addEventListener('pointerdown', () => { if (LEAD) LEAD.at = Date.now(); }, true);
setInterval(() => { if (LEAD && Date.now() - LEAD.at > LEAD_IDLE_MS && !document.querySelector('.ov')) exitLead(); }, 15000);
const ROLE_ORDER = ['Guide', 'Maker – Grill', 'Maker – Prep', 'Grill Maker', 'Prep Maker'];

function pairScreen(err) {
  $('msg').classList.remove('hide');
  $('msg').innerHTML = `<h2>Set up this screen</h2>
    <p>Type the next unused code from the card kept with this iPad.
       Each code works once — cross it off after you use it.</p>
    ${err ? `<div class="pairerr">${esc(err)}</div>` : ''}
    <input class="paircode" id="pc" placeholder="XXXXXXXX" maxlength="8"
           autocapitalize="characters" autocomplete="off" spellcheck="false">
    <button class="bigbtn" id="pairgo">Set up</button>
    <p class="pairhelp">No codes left? A manager can issue more from the back
       office, wherever they are. If the screen still will not start, use the
       paper log and tell a manager.</p>`;
  const go = async () => {
    const code = ($('pc').value || '').trim().toUpperCase();
    if (code.length < 4) return;
    $('pairgo').textContent = 'Checking…';
    try {
      const probe = makeClient(null);
      const { data, error } = await probe.rpc('pair_device',
        { p_code: code, p_agent: navigator.userAgent });
      if (error) return pairScreen(error.message);
      if (!data.ok) return pairScreen(data.error);
      setTok(data.token);
      try { localStorage.setItem(AREA_KEY, data.area_id); } catch {}
      setHomeArea(data.area_id);
      db = makeClient(data.token);
      VIEWING = null;
      await pingDevice();
      load();
    } catch (e) { pairScreen('Could not reach the system. Check the wifi.'); }
  };
  $('pairgo').onclick = go;
  $('pc').onkeydown = e => { if (e.key === 'Enter') go(); };
  $('pc').focus();
}

/* Checks in, corrects the clock, and learns if this screen has been
   revoked from the back office. */
async function pingDevice() {
  const t = getTok(); if (!t) return;
  try {
    const sent = Date.now();
    const { data, error } = await db.rpc('ping_device', { p_token: t });
    if (error || !data) return;
    if (data.revoked) {
      clearTok();
      db = makeClient(null);
      return pairScreen('This screen has been unlinked by a manager. Enter a new code.');
    }
    if (data.server_time) {
      const rtt = (Date.now() - sent) / 2;
      CLOCK_OFFSET = new Date(data.server_time).getTime() + rtt - Date.now();
      CLOCK_ANCHORED = true;
      const drift = Math.abs(CLOCK_OFFSET);
      const el = $('clockwarn');
      if (el) {
        if (drift > 120000) {
          el.textContent = `This iPad's clock is ${Math.round(drift/60000)} min out — times are being corrected automatically`;
          el.hidden = false;
        } else el.hidden = true;
      }
    }
  } catch {}
}

function backHome() { VIEWING = null; REVERT_AT = 0; setRole(null); }
window.backHome = backHome;

function switchFloor() {
  const others = (STATE.areas || []).filter(a => a.id !== (VIEWING || homeArea()));
  if (!others.length) return;
  VIEWING = others[0].id;
  REVERT_AT = Date.now() + 120000;   // snaps back after two quiet minutes
  load();
}

async function load() {
  if (!getTok()) return pairScreen();

  const { data: areas, error: e1 } = await db.from('areas')
    .select('id,name,sort,stations(id,name,sort,label,place,live,preview),shifts(id,name,starts,ends,sort)')
    .order('sort');
  if (e1) {
    if (await loadCached()) { refreshQueueBadge(); return; }
    return fail('Could not reach the database', e1.message);
  }
  // a paired screen always sees areas. Nothing back means the link was
  // revoked or the data is gone — send it round to pairing again.
  if (!areas?.length) {
    if (await loadCached()) { refreshQueueBadge(); return; }
    clearTok(); db = makeClient(null);
    return pairScreen('This screen is no longer linked. Enter a code from the card.');
  }
  STATE.areas = areas;
  if (!homeArea() || !areas.some(a => a.id === homeArea())) {
    let a = null; try { a = localStorage.getItem(AREA_KEY); } catch {}
    setHomeArea(a && areas.some(x => x.id === a) ? a : areas[0].id);
  }

  // every side on every floor, for the role picker
  STATE.allStations = areas.flatMap(a => (a.stations || []).map(st => ({ ...st, areaName: a.name, areaSort: a.sort })))
    .sort((x, y) => x.areaSort - y.areaSort || x.sort - y.sort);
  if (ROLE === LEAD_ROLE && !LEAD) ROLE = null;
  const roleSt = STATE.allStations.find(x => x.id === ROLE && x.live !== false);
  if (ROLE && ROLE !== LEAD_ROLE && !roleSt) { ROLE = null; try { localStorage.removeItem(ROLE_KEY); } catch {} }
  const area = roleSt ? areas.find(a => a.id === roleSt.area_id || (a.stations || []).some(x => x.id === roleSt.id))
                      : areas.find(a => a.id === homeArea()) || areas[0];
  STATE.area = area;

  // testing only: the reset button vanishes once the site has a go-live date
  const { data: site } = await db.from('sites').select('go_live,opens_at').limit(1);
  STATE.testing = !!site && site.length > 0 && !site[0].go_live;

  // the board belongs to the chosen role; no role = the picker
  STATE.solo = roleSt ? roleSt.id : null;
  STATE.stations = roleSt ? [roleSt] : STATE.allStations;
  if (!STATE.solo && JOB && JOB.inline) JOB = null;
  STATE.shifts = (area.shifts || []).sort((a, b) => a.sort - b.sort);
  STATE.opensAt = site && site[0] ? site[0].opens_at : null;

  if (!STATE.allStations.length) {
    const home = areas.find(a => a.id === homeArea());
    $('msg').classList.remove('hide');
    $('msg').innerHTML = `<h2>${esc(area.name)} isn't set up yet</h2>
      <p>No stations have been added for this floor, so there is nothing to show.
         A manager can add them in the back end.</p>
      <button class="bigbtn" onclick="backHome()">Back to ${esc(home ? home.name : 'your floor')}</button>`;
    return;
  }

  // reminders are display-only: no schedule, no missions, nothing to sign
  const { data: rem } = await db.from('checks')
    .select('name,intro,station_id')
    .eq('kind', 'reminder')
    .is('archived_at', null)
    .in('station_id', STATE.stations.map(s => s.id));
  STATE.reminders = rem || [];

  const { data: occ, error: e2 } = await db.from('occurrences')
    .select('id,due_at,appears_at,status,station_id,check_version_id,checks(id,name,kind,intro,est_minutes,done_by)')
    .eq('service_date', todayLondon())
    .in('station_id', STATE.allStations.map(s => s.id))
    .order('due_at');
  if (e2) {
    if (await loadCached()) { refreshQueueBadge(); return; }
    return fail('Could not read today’s list', e2.message);
  }

  STATE.allOcc = occ || [];                     // every role's — for the picker tiles
  // PREVIEW roles: their tasks are switched off, so nothing is on the
  // board for them — draw the day from each task's timings instead.
  // Read only: nothing on them can be ticked, signed or sent.
  const pvSt = STATE.allStations.filter(s => s.preview && s.live !== false);
  if (pvSt.length) {
    const pvIds = new Set(pvSt.map(s => s.id));
    STATE.allOcc = STATE.allOcc.filter(o => !pvIds.has(o.station_id));
    try { STATE.allOcc = STATE.allOcc.concat(await previewOcc(pvSt)); } catch {}
  }
  const mineIds = new Set(STATE.stations.map(s => s.id));
  STATE.occ = STATE.allOcc.filter(o => mineIds.has(o.station_id));
  pruneDrafts();
  const lists = [...new Set(STATE.occ.filter(o => o.checks.kind === 'checklist').map(o => o.check_version_id))];
  STATE.estByVer = {};
  if (lists.length) {
    const { data: se } = await db.from('steps').select('check_version_id,est_minutes').in('check_version_id', lists);
    (se || []).forEach(x => { if (x.est_minutes) STATE.estByVer[x.check_version_id] =
      (STATE.estByVer[x.check_version_id] || 0) + x.est_minutes; });
  }
  // who signed each done task, and how much of it is really done —
  // a part-done task stays on the board until its last line is finished
  const { data: dn } = await db.rpc('board_done', { p_date: todayLondon() });
  // readings that were out and still need checking again
  try { const { data: rc, error: re } = await db.rpc('open_rechecks'); STATE.rechecks = re ? [] : (rc || []); }
  catch { STATE.rechecks = []; }
  STATE.done = {};
  (dn || []).forEach(d => STATE.done[d.occurrence_id] = d);
  // Team Lead: today's temperature fails and problem reports
  STATE.lead = null;
  if (ROLE === LEAD_ROLE && LEAD) {
    try {
      const { data: lo } = await db.rpc('lead_overview', { p_pin: LEAD.pin });
      if (lo && lo.ok) STATE.lead = lo; else if (lo && !lo.ok) { exitLead(); return; }
    } catch {}
  }
  IDB.put('board', { k: 'last', stations: STATE.stations, allStations: STATE.allStations, allOcc: STATE.allOcc, role: ROLE, shifts: STATE.shifts,
    opensAt: STATE.opensAt, done: STATE.done, solo: STATE.solo, estByVer: STATE.estByVer,
                     reminders: STATE.reminders, occ: STATE.occ,
                     date: todayLondon(), at: Date.now() }).catch(() => {});
  $('msg').classList.add('hide');
  render();
}

/* with no signal, draw the last board we saw — as long as it is today's */
async function loadCached() {
  try {
    const c = await IDB.get('board', 'last');
    if (!c || c.date !== todayLondon()) return false;
    STATE.stations = c.stations; STATE.shifts = c.shifts; STATE.opensAt = c.opensAt;
    STATE.reminders = c.reminders; STATE.occ = c.occ; STATE.done = c.done || {}; STATE.solo = c.solo || null; STATE.estByVer = c.estByVer || {};
    STATE.allStations = c.allStations || c.stations || []; STATE.allOcc = c.allOcc || c.occ || [];
    if ((c.role || null) !== ROLE) {         // offline and the role changed: rebuild from the cache
      const rs = STATE.allStations.find(x => x.id === ROLE && x.live !== false);
      STATE.solo = rs ? rs.id : null; STATE.stations = rs ? [rs] : STATE.allStations;
      STATE.occ = STATE.allOcc.filter(o => STATE.stations.some(x => x.id === o.station_id));
    }
    $('msg').classList.add('hide');
    render();
    return true;
  } catch { return false; }
}

function fail(t, d) {
  $('msg').classList.remove('hide');
  $('msg').innerHTML = `<h2>${esc(t)}</h2><p>${esc(d)}</p>`;
}

function currentShift() {
  const now = new Date().toLocaleTimeString('en-GB', { hour12: false, timeZone: TZ });
  return STATE.shifts.find(s => now >= s.starts && now < s.ends);
}

/* The escalation ladder, in one place:
     later  – nothing yet
     soon   – within 30 min of due. Amber, quiet.
     due    – inside its window. Clay, takes the hero slot.
     late   – past its "done by" time. Red; the most overdue one pulses.   */
function urgency(o, now) {
  if (o.status !== 'pending' || !o.due_at) return 'later';
  const mins = (new Date(o.due_at) - now) / 60000;
  if (o.preview) {                   // a preview is never late — nobody is doing it yet
    if (mins <= 0) return 'later';
    if (o.appears_at && new Date(o.appears_at) <= now) return 'due';
    return mins <= 120 ? 'next' : 'later';
  }
  if (mins <= 0)   return 'late';    // red the moment "done by" passes
  // inside its window ("any time between 10:00 and 11:20") it is a job
  // for now, not for later — the opening must read as Start at 10:00
  if (o.appears_at && new Date(o.appears_at) <= now) return 'due';
  if (mins <= 120) return 'next';   // the next couple of hours
  return 'later';
}

// its window has not opened — it can be looked at, not signed
function notYet(o) {
  return !!o && !o.preview && o.status === 'pending' && !!o.appears_at && new Date(o.appears_at) > serverNow();
}
// …and actually locked: never while testing (no go-live date), so a 20:00
// task can be tried at 15:00. Setting go-live brings the lock back.
function locked(o) { return notYet(o) && !STATE.testing; }
const opensTag = o => locked(o) ? `Opens ${hhmm(o.appears_at)}`
  : notYet(o) ? `Opens ${hhmm(o.appears_at)} · unlocked for testing` : '';

// signed off, but with lines left undone and not yet finished
function partDone(o) {
  const d = STATE.done && STATE.done[o.id];
  return o.status === 'done' && !!d && d.total > 0 && d.done < d.total;
}

function render() {
  // the anchored clock, not the iPad's own — a screen twenty minutes out
  // would otherwise colour the board wrong as well as file wrong times
  const now = serverNow();
  drawClock();
  $('datesub').textContent =
    now.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: TZ });
  $('shiftname').textContent = '';

  const roleSt = STATE.solo ? (STATE.allStations || []).find(x => x.id === STATE.solo) : null;
  const isLead = ROLE === LEAD_ROLE && LEAD;
  $('areaname').textContent = isLead ? 'Team Lead' : roleSt ? (roleSt.label || roleSt.name) : 'Missions';
  $('areaname').className = 'areaname';
  $('viewbar').hidden = true;
  const swb2 = $('switchbtn');
  if (swb2) swb2.hidden = !roleSt && !isLead;     // "Roles" only on a board or Team Lead

  const rbar = $('rembar');
  if (rbar) {
    const r = STATE.reminders || [];
    rbar.hidden = true;                 // reminder bar off on the iPad (user, 2026-11-30)
    rbar.querySelector('.remtext').innerHTML = r.length
      ? r.map(x => `<b>${esc(x.name)}</b> — ${esc(x.intro || '')}`).join(' · ')
      : 'No reminders set';
  }

  const rb = $('resetbtn');
  if (rb) rb.style.display = STATE.testing ? '' : 'none';
  const tb = $('testbtn');
  if (tb) tb.style.display = STATE.testing ? '' : 'none';

  const cols = $('cols');
  if (!STATE.solo) { cols.classList.remove('issolo'); const pb0 = $('probbtn'); if (pb0) pb0.hidden = true;
    return isLead ? renderLead(now) : renderPicker(now); }

  // Worked out before the columns are drawn: a row has to be able to say
  // how late it is, and only ONE row should pulse. Six pulsing rows is the
  // same as none — the eye stops picking any of them out.
  const lates = STATE.occ.filter(o => o.checks.kind !== 'incident'
                                   && urgency(o, now) === 'late')
                         .sort((a, b) => new Date(a.due_at) - new Date(b.due_at));
  const worstId = lates.length ? lates[0].id : null;
  const lateAgo = o => {
    const m = Math.round((now - new Date(o.due_at)) / 60000);
    return m >= 60 ? Math.floor(m / 60) + 'h ' + (m % 60) + 'm late' : m < 1 ? 'Just late' : m + ' min late';
  };

  // Reporting a problem is not a scheduled job and never "completes", so
  // it does not belong in a column or in the day's count. It sits in the bar.
  const inc = STATE.occ.filter(o => o.checks.kind === 'incident' && o.status === 'pending');
  const pb = $('probbtn');
  if (pb) {
    pb.hidden = !inc.length;
    pb.onclick = () => inc.length === 1 ? openCheck(inc[0]) : pickIncident(inc);
  }

  if (STATE.solo) renderSolo(now, worstId, lateAgo);
  else STATE.stations.forEach(st => {
    const mine  = STATE.occ.filter(o => o.station_id === st.id && o.checks.kind !== 'incident');
    const open  = mine.filter(o => o.status === 'pending');
    // signed, but with lines still to do: it stays up top until finished
    const part  = mine.filter(o => partDone(o));
    const shut  = mine.filter(o => o.status !== 'pending' && !partDone(o));
    const u     = o => urgency(o, now);
    const byTime = (a, b) => ((a.due_at || '9') < (b.due_at || '9') ? -1 : 1);

    const nowG   = open.filter(o => ['due','late'].includes(u(o)) || !o.due_at).sort(byTime);
    const nextG  = open.filter(o => u(o) === 'next').sort(byTime);
    const laterG = open.filter(o => u(o) === 'later' && o.due_at).sort(byTime);
    const pct = mine.length ? Math.round(shut.filter(o=>o.status==='done').length / mine.length * 100) : 0;
    const partRow = o => {
      const d = STATE.done[o.id];
      const b = document.createElement('button');
      b.className = 'row2 part';
      b.innerHTML = `<span class="t2">${o.due_at ? hhmm(o.due_at) : '—'}</span>
        <span class="n2">${esc(o.checks.name)}</span>
        <span class="prog2">${d.done} of ${d.total}</span>
        <span class="go2">Finish</span>`;
      b.onclick = () => openDone(o);
      return b;
    };

    const col = document.createElement('div');
    col.className = 'col';
    col.innerHTML = `<div class="chead2">
        <div class="ctop"><span class="cname2">${esc(st.name)}</span>
          <span class="ccount">${shut.filter(o=>o.status==='done').length} / ${mine.length}</span></div>
        <div class="ctrack"><i style="width:${pct}%"></i></div>
      </div>`;

    const sc = document.createElement('div');
    sc.className = 'scroll';

    const DR = drafts();
    const rowFor = (o, cls) => {
      const uu = u(o);
      const dr = DR[o.id];
      const got = dr ? Object.keys(dr.at || {}).length : 0;
      const b = document.createElement('button');
      b.className = 'row2 ' + (cls || '');
      if (uu === 'late' && o.id === worstId) b.className += ' worst';
      b.innerHTML = `<span class="t2">${o.due_at ? hhmm(o.due_at) : '—'}</span>
        <span class="n2">${esc(o.checks.name)}</span>
        ${got ? `<span class="prog2">${got} of ${dr.total}</span>` : ''}
        ${uu === 'late' ? `<span class="lateage">${lateAgo(o)}</span>` : ''}
        ${got ? `<span class="go2">Carry on</span>`
          : ['due','late'].includes(uu) || !o.due_at
          ? `<span class="go2">Start</span>`
          : notYet(o) ? `<span class="opens">${opensTag(o)}</span>` : ''}`;
      b.onclick = () => openCheck(o);
      return b;
    };
    // 11:15 and 11:45 look identical on a screen, and one of them is
    // "before a customer walks in". Draw the line the day actually turns on.
    //
    // The crossing almost always falls BETWEEN groups — prep is overdue or
    // due now, everything after opening is next up — so this state spans
    // the whole column, not one group. When the crossing lands on a group
    // boundary the line goes above the heading, where it reads properly.
    const opens = STATE.opensAt ? STATE.opensAt.slice(0, 5) : null;
    const beforeOpen = o => !!(opens && o.due_at && hhmm(o.due_at) < opens);
    const openLine = `<div class="openline"><span>Doors open ${opens}</span></div>`;
    let sawBefore = false, lineDrawn = false;

    const group = (label, cls, items, rowCls) => {
      if (!items.length) return;
      if (opens && sawBefore && !lineDrawn && !beforeOpen(items[0])) {
        sc.insertAdjacentHTML('beforeend', openLine);   // above the heading
        lineDrawn = true;
      }
      sc.insertAdjacentHTML('beforeend',
        `<div class="glab2 ${cls}">${label}<span class="ln"></span></div>`);
      items.forEach(o => {
        if (opens && sawBefore && !lineDrawn && !beforeOpen(o)) {
          sc.insertAdjacentHTML('beforeend', openLine);
          lineDrawn = true;
        }
        if (beforeOpen(o)) sawBefore = true;
        sc.appendChild(rowFor(o, rowCls ||
          (urgency(o, now) === 'late' ? 'late' : 'now')));
      });
    };

    group('Now', 'gnow', nowG);
    if (part.length) {
      if (!nowG.length) sc.insertAdjacentHTML('beforeend',
        `<div class="glab2 gnow">Now<span class="ln"></span></div>`);
      part.sort(byTime).forEach(o => sc.appendChild(partRow(o)));
    }
    group('Next up', 'gnext', nextG, '');
    group('Later today', 'glater', laterG, 'dim');

    if (shut.length) {
      sc.insertAdjacentHTML('beforeend', `<div class="glab2 glater">Done<span class="ln"></span></div>`);
      shut.sort(byTime).forEach(o => {
        const d = STATE.done[o.id];
        const b = document.createElement(o.status === 'done' ? 'button' : 'div');
        b.className = 'row2 done' + (o.status === 'done' ? ' open' : '');
        b.innerHTML = `<span class="t2">${o.due_at ? hhmm(o.due_at) : '—'}</span>
         ${o.status === 'done'
           ? '<span class="tick2"><svg viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg></span>'
           : '<span class="dot fail"></span>'}
         <span class="n2">${esc(o.checks.name)}</span>
         <span class="rm">${o.status === 'missed' ? 'missed' : o.status === 'expired' ? ''
           : d ? esc(d.signed_by) + ' · ' + hhmm(d.signed_at) : 'signed'}</span>`;
        // a signed task can always be looked at again
        if (o.status === 'done') b.onclick = () => openDone(o);
        sc.appendChild(b);
      });
    }
    if (!open.length && !part.length) {
      sc.insertAdjacentHTML('afterbegin',
        `<div class="glab2 gnext">All done<span class="ln"></span></div>
         <div class="row2 done"><span class="n2">Nothing outstanding on this side.</span></div>`);
    }
    col.appendChild(sc);
    cols.appendChild(col);
  });

  // The overdue banner is gone. It repeated what the board already shows —
  // every late mission sits at the top of its own column in red — and it
  // ate the vertical space the columns need when the day is at its fullest.
  const pending = STATE.occ.filter(o => o.status === 'pending' && o.checks.kind !== 'incident');
  cols.classList.toggle('hasLate', lates.length > 0);
  // when everything outstanding is late, dimming communicates nothing
  cols.classList.toggle('allLate', lates.length > 0 && lates.length === pending.length);
}

/* ONE station on the screen — the guides' iPad, the makers' iPad.
   One person works one task at a time, so the screen IS that task: it is
   open on the left, ready to tick, and the rest of the day sits on the
   right. Signing it brings the next one up on its own. Any task on the
   right can be tapped to bring it over instead — the kitchen can still
   work out of order. The left pane is only rebuilt when the task on it
   changes, so a refresh never disturbs someone mid-task. */
/* The front door: one tile per ROLE — nothing about floors or places, so it
   works the same at any site (e.g. the US, which has no upstairs/downstairs).
   Progress lives on the Team Lead overview, not here. */
function renderPicker(now) {
  const cols = $('cols');
  INLINE_EL = null;
  const order = st => { const i = ROLE_ORDER.indexOf(st.label); return i < 0 ? 99 : i; };
  const sts = [...(STATE.allStations || [])].sort((a, b) => order(a) - order(b) || a.areaSort - b.areaSort || a.sort - b.sort);
  const tile = st => {
    const live = st.live !== false;
    return `<button class="rtile ${live ? '' : 'soon'}" ${live ? `data-role="${st.id}"` : 'disabled'}>
      <span class="rname">${esc(st.label || st.name)}</span>
      ${!live ? '<span class="rstat">Coming soon</span>' : st.preview ? '<span class="rstat pv">Preview</span>' : ''}
    </button>`;
  };
  cols.innerHTML = `<div class="picker">
      <p class="pickq">Who's using the iPad?</p>
      <div class="rtiles">${sts.map(tile).join('')}</div>
      <button class="rtile lead" id="leadtile">
        <span class="rname">🔒 Team Lead</span>
        <span class="rplace">Oversee every role</span>
      </button>
    </div>`;
  cols.querySelectorAll('[data-role]').forEach(b => b.onclick = () => setRole(b.dataset.role));
  const lt = $('leadtile'); if (lt) lt.onclick = openLead;
}

/* ------------------------------------------------------------ team lead */

/* One screen over every live role: what's late, what's on now, what's
   next, what's done — and today's temperature fails, re-checks and
   problem reports along the top. Any task opens to show exactly what was
   done. */
function renderLead(now) {
  const cols = $('cols');
  INLINE_EL = null;
  const L = STATE.lead || { fails: [], problems: [] };
  const live = (STATE.allStations || []).filter(st => st.live !== false && !st.preview);
  const label = id => { const st = (STATE.allStations || []).find(x => x.id === id); return st ? (st.label || st.name) : ''; };
  const by = o => STATE.done[o.id];
  const row = (o, extra, cls = '') => `<button class="lrow ${cls}" data-lo="${o.id}">
      <span class="lrn">${esc(o.checks.name)}</span><span class="lrx">${extra}</span></button>`;
  const recheck = (STATE.rechecks || []);
  const box = (title, n, body, warn) => `<div class="lbox ${n && warn ? 'warn' : ''}">
      <div class="lbh"><span>${title}</span><b>${n}</b></div>${body || '<div class="lnone">None today</div>'}</div>`;
  const strip = `<div class="lstrip">
    ${box('Temperature fails', L.fails.length, L.fails.slice(0, 3).map(f => `<button class="lline" data-lo="${f.occurrence_id}">
      <b>${esc(f.unit || f.task)} ${f.value != null ? f.value + '°C' : ''}</b>
      <span>${esc(f.action || 'No action recorded')} · ${esc(f.who || '')} · ${hhmm(f.at)}${
        f.back_in_range ? ' · back in range' : f.still_out ? ' · STILL OUT' : ''}</span></button>`).join(''), true)}
    ${box('Re-checks open', recheck.length, recheck.slice(0, 3).map(r => `<div class="lline">
      <b>${esc(r.unit)} ${r.first_value}°C</b><span>${r.escalated ? 'Still out — manager decides' : 'Re-check due ' + hhmm(r.due)}</span></div>`).join(''), true)}
    ${box('Problems reported', L.problems.length, L.problems.slice(0, 3).map(pr => `<button class="lline" data-lo="${pr.occurrence_id}">
      <b>${esc(pr.what.length > 60 ? pr.what.slice(0, 60) + '…' : pr.what)}</b>
      <span>${esc(label(pr.station_id))} · ${esc(pr.who || '')} · ${hhmm(pr.at)}</span></button>`).join(''), true)}
  </div>`;
  const col = st => {
    const mine = (STATE.allOcc || []).filter(o => o.station_id === st.id && o.checks.kind !== 'incident' && o.status !== 'expired');
    const done = mine.filter(o => o.status === 'done').sort((a, b) => (by(b) ? by(b).signed_at : '') > (by(a) ? by(a).signed_at : '') ? 1 : -1);
    const late = mine.filter(o => urgency(o, now) === 'late');
    const onNow = mine.filter(o => urgency(o, now) === 'due');
    const next = mine.filter(o => o.status === 'pending' && !['late', 'due'].includes(urgency(o, now)) && o.due_at)
      .sort((a, b) => a.due_at < b.due_at ? -1 : 1).slice(0, 3);
    const lateAge = o => { const m = Math.round((now - new Date(o.due_at)) / 60000); return m >= 60 ? Math.floor(m / 60) + 'h ' + (m % 60) + 'm late' : m + ' min late'; };
    const sec = (t, list, fn, cls) => list.length ? `<div class="lsec ${cls || ''}">${t}</div>${list.map(fn).join('')}` : '';
    return `<div class="lcol">
      <div class="lch"><span>${esc(st.label || st.name)}</span><b>${done.length} / ${mine.length}</b></div>
      <div class="lbar"><i style="width:${mine.length ? Math.round(done.length / mine.length * 100) : 0}%"></i></div>
      <div class="lscroll">
      ${sec('Late', late, o => row(o, `<b>${lateAge(o)}</b>`, 'late'), 'late')}
      ${sec('On now', onNow, o => row(o, 'Done by ' + hhmm(o.due_at)))}
      ${sec('Coming up', next, o => row(o, 'Opens ' + hhmm(o.appears_at && new Date(o.appears_at) < new Date(o.due_at) ? o.appears_at : o.due_at), 'soon'))}
      ${sec('Done', done, o => row(o, by(o) ? esc(by(o).signed_by) + ' · ' + hhmm(by(o).signed_at) : 'signed', 'done'))}
      ${mine.length ? '' : '<div class="lnone">Nothing scheduled today</div>'}
      </div></div>`;
  };
  cols.innerHTML = `<div class="lead">
      <div class="lwho">Signed in as <b>${esc(LEAD.name)}</b> · locks after 5 minutes untouched
        <button class="lockbtn" id="lockbtn">Lock now</button></div>
      ${strip}
      <div class="lcols">${live.map(col).join('')}</div>
    </div>`;
  $('lockbtn').onclick = exitLead;
  cols.querySelectorAll('[data-lo]').forEach(b => b.onclick = () => {
    const o = (STATE.allOcc || []).find(x => x.id === b.dataset.lo);
    if (o) openLeadTask(o);
  });
}

// a task, as the Team Lead sees it: what was done, by whom, when
async function openLeadTask(o) {
  JOB = null;
  sheet().classList.add('open');
  const P = $('panel');
  P.innerHTML = `<div class="phead"><button class="pback">← Back</button><div class="ptitle">${esc(o.checks.name)}</div>
    <p class="pmeta">Loading…</p></div>`;
  P.querySelector('.pback').onclick = closeSheet;
  if (o.status !== 'done') {
    const due = o.due_at ? 'Due ' + hhmm(o.due_at) : 'Any time';
    P.innerHTML = `<div class="phead"><button class="pback">← Back</button><div class="ptitle">${esc(o.checks.name)}</div>
      <p class="pmeta">Not signed yet · ${due}</p></div>
      <div class="pbody"><p class="lnone">Nothing to check until it has been signed.</p></div>`;
    P.querySelector('.pback').onclick = closeSheet;
    return;
  }
  let d = null, photos = [];
  try { ({ data: d } = await db.rpc('record_detail', { p_occurrence: o.id })); } catch {}
  try { const { data: ph } = await db.rpc('lead_photos', { p_pin: LEAD ? LEAD.pin : '', p_occurrence: o.id }); photos = Array.isArray(ph) ? ph : []; } catch {}
  if (!d || !d.ok) {
    P.querySelector('.pmeta').textContent = 'Could not load this task';
    return;
  }
  const pic = sid => photos.filter(p => p.step_id === sid).map(p => `<a href="${esc(p.url)}" target="_blank"><img class="lpic" src="${esc(p.url)}" alt="Photo"></a>`).join('');
  const step = x => `<div class="lstep ${x.done ? 'ok' : 'no'}">
      <span class="lmark">${x.done ? '✓' : '✗'}</span>
      <div class="ltx"><div>${esc(x.text)}</div>
        <div class="lmeta">${x.done ? (x.done_by ? esc(x.done_by) + ' · ' : '') + (x.done_at ? hhmm(x.done_at) : '') + (x.reason ? ' · ' + esc(x.reason) : '')
          : x.later_at ? 'Finished later · ' + hhmm(x.later_at) + (x.later_by ? ' by ' + esc(x.later_by) : '') : 'Not done'}</div>
        ${pic(x.step_id) ? `<div class="lpics">${pic(x.step_id)}</div>` : ''}</div></div>`;
  const reading = r => `<div class="lstep ${r.skipped ? '' : r.passed ? 'ok' : 'no'}"><span class="lmark">${r.skipped ? '–' : r.passed ? '✓' : '✗'}</span>
      <div class="ltx"><div>${esc(r.name)}</div><div class="lmeta">${r.skipped ? esc(r.reason || 'Not taken') : r.value + '°C'}</div></div></div>`;
  const count = c => `<div class="lstep"><span class="lmark"></span><div class="ltx"><div>${esc(c.name)}</div>
      <div class="lmeta">${c.qty}${c.unit_label ? ' ' + esc(c.unit_label) : ''}</div></div></div>`;
  P.innerHTML = `<div class="phead"><button class="pback">← Back</button><div class="ptitle">${esc(o.checks.name)}</div>
      <p class="pmeta">Signed by ${esc(d.signed_by || '')} at ${hhmm(d.signed_at)}${d.was_late ? ' · ' + d.minutes_late + ' min late' : ''}</p></div>
    <div class="pbody">
      ${(d.steps || []).length ? `<div class="lsec">Lines</div>${d.steps.map(step).join('')}` : ''}
      ${(d.readings || []).length ? `<div class="lsec">Temperatures</div>${d.readings.map(reading).join('')}` : ''}
      ${(d.counts || []).length ? `<div class="lsec">Counts</div>${d.counts.map(count).join('')}` : ''}
      ${pic('incident') ? `<div class="lsec">Photo</div><div class="lpics">${pic('incident')}</div>` : ''}
    </div>`;
  P.querySelector('.pback').onclick = closeSheet;
}

function renderSolo(now, worstId, lateAgo) {
  const cols = $('cols');
  const st = STATE.stations[0];
  let col = cols.querySelector('.col.solo');
  if (!col || col.dataset.st !== st.id) {
    cols.innerHTML = `<div class="col solo" data-st="${st.id}">
        <div class="chead2" id="shead"></div>
        <div class="focus"><div class="panel" id="ipanel"></div></div>
        <div class="scroll daylist" id="daylist"></div>
      </div>`;
    INLINE_EL = $('ipanel');
  }

  // the whole day stays on the timeline. "expired" = not needed (e.g. due
  // before launch): shown greyed, can't be opened, not counted
  const all  = STATE.occ.filter(o => o.station_id === st.id && o.checks.kind !== 'incident');
  const mine = all.filter(o => o.status !== 'expired');
  cols.classList.add('issolo');   // portrait: no outer scroll (styles)
  const open = mine.filter(o => o.status === 'pending');
  const part = mine.filter(o => partDone(o));
  const shut = mine.filter(o => o.status !== 'pending' && !partDone(o));
  const u = o => urgency(o, now);
  const byTime = (a, b) => ((a.due_at || '9') < (b.due_at || '9') ? -1 : 1);
  const doneN = shut.filter(o => o.status === 'done').length;

  $('shead').innerHTML = st.preview
    ? `<div class="ctop"><span class="cname2">${esc(st.label || st.name)}</span>
        <span class="ccount">${mine.length} tasks</span></div>
       <div class="pvbar"><b>Preview</b> — how this role's day will look. Read only: nothing can be signed yet.</div>`
    : `<div class="ctop"><span class="cname2">${esc(st.name)}</span>
      <span class="ccount">${doneN} / ${mine.length}</span></div>
    <div class="ctrack"><i style="width:${mine.length ? Math.round(doneN / mine.length * 100) : 0}%"></i></div>
    ${recheckBar(st.id, now)}`;
  $('shead').querySelectorAll('[data-rc]').forEach(b => b.onclick = () => recheckPad(b.dataset.rc));

  // what belongs on the left: the one picked, else what is due, else part-done, else the next
  const live = o => o.status === 'pending' || partDone(o);
  let f = mine.find(o => o.id === STATE.focusId && live(o));
  if (!f) {
    const dueNow = open.filter(o => o.due_at && ['due', 'late'].includes(u(o))).sort(byTime);
    f = dueNow[0] || part.sort(byTime)[0] || open.filter(o => o.due_at).sort(byTime)[0] || null;
    STATE.focusId = f ? f.id : null;
  }

  // the day, on the right — drawn as a timeline: a rail of times, a NOW
  // line that moves down it, gaps that follow the clock, long tasks drawn
  // taller, and done tasks left where they happened
  const DR = drafts();
  const est = o => STATE.estByVer[o.check_version_id] || o.checks.est_minutes || null;
  const mins = iso => { const d = new Date(iso); return d.getTime() / 60000; };
  const nowM = now.getTime() / 60000;
  const dl = $('daylist');
  // a finger on the timeline: don't redraw under it (it would stop the
  // scroll dead) — try again once it has been let go
  if (!dl.dataset.touch) {
    dl.dataset.touch = '1';
    dl.addEventListener('touchstart', () => { STATE.tlTouching = true; STATE.tlTouched = Date.now(); }, { passive: true });
    dl.addEventListener('touchend', () => { STATE.tlTouching = false; STATE.tlTouchEnd = STATE.tlTouched = Date.now(); }, { passive: true });
  }
  if (STATE.tlTouching || Date.now() - (STATE.tlTouchEnd || 0) < 1500) {
    clearTimeout(STATE.tlRetry); STATE.tlRetry = setTimeout(render, 1700);
  } else {
  const keep = dl.scrollTop;
  dl.innerHTML = '';

  // Every task sits on the timeline at its START — when staff should begin
  // it — and its card says when it must be done by. Due times, lateness and
  // alerts are unchanged; this is only how it is drawn.
  const startOf = o => o.appears_at && o.due_at && new Date(o.appears_at) < new Date(o.due_at) ? o.appears_at : o.due_at;
  const card = o => {
    const d = STATE.done[o.id];
    const by = o.checks.done_by;   // lead_guide | guide — blue | green
    const isDone = o.status === 'done' && !partDone(o);
    const st2 = isDone ? 'done' : (o.status === 'missed' || o.status === 'expired') ? 'missed' : partDone(o) ? 'part'
      : locked(o) ? 'soon'
      : u(o) === 'late' ? 'late' : ['due'].includes(u(o)) ? 'now' : 'later';
    const e = est(o);
    const dr = DR[o.id], got = dr ? Object.keys(dr.at || {}).length : 0;
    const right = f && o.id === f.id ? `<span class="onscr">On screen</span>`
      : isDone ? `<span class="rm">${d ? esc(d.signed_by) + ' · ' + hhmm(d.signed_at) : 'signed'}</span>`
      : o.status === 'missed' ? `<span class="rm">missed</span>`
      : o.status === 'expired' ? `<span class="rm">not needed</span>`
      : partDone(o) ? `<span class="prog2">${d.done} of ${d.total}</span>`
      : got ? `<span class="prog2">${got} of ${dr.total}</span>`
      : st2 === 'late' ? `<span class="lateage">${lateAgo(o)}</span>`
      // the rail already shows when it opens, so the tag stays short
      : notYet(o) ? `<span class="opens">${locked(o) ? 'Not open yet' : 'Unlocked for testing'}</span>` : '';
    const b = document.createElement(o.status === 'missed' || o.status === 'expired' ? 'div' : 'button');
    b.className = `tlc ${st2}` + (by ? ' by-' + by : '') + (f && o.id === f.id ? ' sel' : '') + (o.id === worstId ? ' worst' : '');
    // a long task is a tall block — Opening reads as the morning, a temp log as a moment
    if (e) b.style.minHeight = Math.max(52, Math.min(170, e * 1.5)) + 'px';
    b.innerHTML = `<span class="tln">${isDone ? '<span class="tick2"><svg viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg></span>' : ''}${esc(o.checks.name)}${
        by ? `<span class="bytag by-${by}">${by === 'lead_guide' ? 'Lead guide' : 'Guide'}</span>` : ''}</span>
      ${right}
      <span class="tlm">${o.due_at ? `<b class="tlby">Done by ${hhmm(o.due_at)}</b>` : '<span></span>'}${
        // the deadline reads first; how long it takes sits quietly on the right
        e ? `<span class="tlmin">~${e} min</span>` : ''}</span>`;
    if (o.status === 'missed' || o.status === 'expired') return b;
    b.onclick = isDone ? () => openDone(o) : () => { STATE.focusId = o.id; render(); };
    return b;
  };

  // things with no set time — deliveries — sit in their own box at the top
  const anyT = mine.filter(o => !o.due_at);
  if (anyT.length) {
    const box = document.createElement('div');
    box.className = 'tlany';
    box.innerHTML = `<div class="tlanyh">Any time</div>`;
    anyT.forEach(o => box.appendChild(card(o)));
    dl.appendChild(box);
  }

  const timed = all.filter(o => o.due_at).map(o => ({ t: mins(startOf(o)), o }));
  const opens = STATE.opensAt ? STATE.opensAt.slice(0, 5) : null;
  if (opens) {
    const [h, m] = opens.split(':').map(Number);
    const lon = new Date(now.toLocaleString('en-US', { timeZone: TZ }));
    const t = nowM + ((h * 60 + m) - (lon.getHours() * 60 + lon.getMinutes()));
    timed.push({ t, mark: 'doors', label: 'Doors open ' + opens });
  }
  timed.push({ t: nowM, mark: 'now', label: 'Now ' + hhmm(now.toISOString()) });
  timed.sort((a, b) => a.t - b.t || (a.mark === 'now' ? 1 : b.mark === 'now' ? -1 : 0));

  const rail = document.createElement('div');
  rail.className = 'tl';
  let last = null, nowEl = null;
  timed.forEach(it => {
    // the gap follows the clock, squeezed so a quiet afternoon still fits
    if (last !== null) {
      const gap = Math.max(6, Math.min(64, (it.t - last) * 0.5));
      rail.insertAdjacentHTML('beforeend', `<div style="height:${gap}px"></div>`);
    }
    last = it.t;
    if (it.mark) {
      const m = document.createElement('div');
      m.className = 'tlmark ' + it.mark;
      m.innerHTML = `<span>${esc(it.label)}</span>`;
      rail.appendChild(m);
      if (it.mark === 'now') nowEl = m;
      return;
    }
    const row = document.createElement('div');
    row.className = 'tli' + (it.t < nowM ? ' past' : '');
    row.innerHTML = `<span class="tlt">${hhmm(startOf(it.o))}</span><span class="tldot${it.o.checks.done_by ? ' by-' + it.o.checks.done_by : ''}"></span>`;
    const cd = card(it.o);
    ['done', 'late', 'sel'].forEach(k => { if (cd.classList.contains(k)) row.classList.add('r-' + k); });
    row.appendChild(cd);
    rail.appendChild(row);
  });
  dl.appendChild(rail);
  if (!mine.length) dl.insertAdjacentHTML('beforeend', `<div class="row2 done"><span class="n2">Nothing scheduled today.</span></div>`);

  // keep NOW in view — unless someone has scrolled to look back at the
  // day; then stay where they left it for 3 minutes
  dl.onscroll = () => { if (STATE.tlAuto) STATE.tlAuto = false; else STATE.tlTouched = Date.now(); };
  if (nowEl && Date.now() - (STATE.tlTouched || 0) > 180000) {
    const to = Math.max(0, nowEl.offsetTop - dl.clientHeight * 0.35);
    if (Math.abs(dl.scrollTop - to) > 2) { STATE.tlAuto = true; dl.scrollTop = to; }
  } else dl.scrollTop = keep;
  }

  // the left pane — leave it alone if it already shows the right task,
  // or if a pop-up or a corrective action is in progress
  if (JOB && (!JOB.inline || JOB.hold)) return;
  if (!f) {
    if (INLINE_EL.dataset.occ !== 'idle') {
      INLINE_EL.dataset.occ = 'idle';
      INLINE_EL.innerHTML = `<div class="idle"><h2>All done for now</h2>
        <p>Nothing is due on ${esc(st.name)}. The next task appears here on its own.</p></div>`;
    }
    return;
  }
  const want = f.id + (partDone(f) ? ':review' : ':job');
  if (INLINE_EL.dataset.occ === want && JOB && JOB.inline && JOB.occ.id === f.id) return;
  INLINE_EL.dataset.occ = want;
  partDone(f) ? openDone(f, true) : openCheck(f, true);
}

/* ------------------------------------------------------------ re-checks */

/* A reading that was out of range is checked again 30 minutes later.
   It sits at the top of the board, in red, until it is back in range or a
   manager closes it — it can't scroll away like a timeline card. */
function recheckBar(stationId, now) {
  const list = (STATE.rechecks || []).filter(r => r.station_id === stationId);
  if (!list.length) return '';
  return `<div class="rcbar">${list.map(r => {
    const due = r.due ? new Date(r.due) : null;
    const late = due && now > due;
    const sub = r.escalated
      ? `Still ${r.recheck_value}°C at ${hhmm(r.recheck_at)} — managers told. Check again when it's fixed.`
      : `Was ${r.first_value}°C at ${hhmm(r.first_at)}${r.action ? ' · ' + esc(r.action) : ''}`;
    return `<button class="rcrow ${late || r.escalated ? 'late' : ''}" data-rc="${r.id}">
        <span class="rct"><b>Re-check: ${esc(r.unit)}</b><i>${sub}</i></span>
        <span class="rcwhen">${r.escalated ? 'Check again' : due ? (late ? 'Due ' + hhmm(r.due) : 'At ' + hhmm(r.due)) : 'Now'}</span>
      </button>`;
  }).join('')}</div>`;
}

function recheckPad(id) {
  const r = (STATE.rechecks || []).find(x => x.id === id);
  if (!r) return;
  const u = { limit_kind: r.limit_kind, limit_c: r.limit_c };
  let buf = '';
  const ov = document.createElement('div');
  ov.className = 'ov';
  const draw = () => {
    const v = parseFloat(buf), has = buf !== '' && !isNaN(v);
    const pass = has && (u.limit_kind === 'max' ? v <= u.limit_c : v >= u.limit_c);
    ov.innerHTML = `<div class="pad">
      <div class="padh">
        <div class="padlim">Re-check · was ${r.first_value}°C at ${hhmm(r.first_at)}</div>
        <div class="padname">${esc(r.unit)}</div>
        <div class="padnum">${buf === '' ? '—' : esc(buf)}<small>°C</small></div>
        ${has ? `<div class="verdict ${pass ? 'pass' : 'fail'}">${pass ? 'In range' : tooFar(u)}</div>` : ''}
      </div>
      <div class="keys">
        ${'123456789'.split('').map(n => `<button class="key" data-k="${n}">${n}</button>`).join('')}
        <button class="key" data-k="-">−</button>
        <button class="key" data-k="0">0</button>
        <button class="key" data-k=".">.</button>
        <button class="key wide" data-k="del">⌫</button>
        <button class="key save ${has ? '' : 'off'}" data-k="ok" ${has ? '' : 'disabled'}>Save</button>
      </div>
      <button class="padcancel">Cancel</button>
    </div>`;
    ov.querySelectorAll('[data-k]').forEach(b => b.onclick = () => {
      const k = b.dataset.k;
      if (k === 'del') buf = buf.slice(0, -1);
      else if (k === 'ok') { ov.remove(); return signRecheck(r, v); }
      else if (k === '-') buf = buf.startsWith('-') ? buf.slice(1) : '-' + buf;
      else if (k === '.' && buf.includes('.')) { /* one only */ }
      else buf += k;
      draw();
    });
    ov.querySelector('.padcancel').onclick = () => ov.remove();
  };
  draw();
  document.body.appendChild(ov);
}

function signRecheck(r, v) {
  askPin(async pin => {
    let data, error;
    try { ({ data, error } = await db.rpc('submit_recheck', { p_pin: pin, p_ca: r.id, p_value: v })); }
    catch (e) { error = e; }
    if (error) return { error: navigator.onLine ? 'Could not save — try again' : 'No connection — try again when the wifi is back' };
    if (!data.ok) return { error: data.error };
    const ov = document.createElement('div');
    ov.className = 'ov';
    ov.innerHTML = `<div class="donebox doneb">
      <div class="tickc ${data.passed ? '' : 'warn'}"><svg viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg></div>
      <h2 style="font-size:23px">${data.passed ? 'Back in range' : 'Still out of range'}</h2>
      <p>${data.passed
        ? `${esc(r.unit)} is ${v}°C. Closed — the managers have been told.`
        : `${esc(r.unit)} is ${v}°C. The managers have been alerted and will decide what happens next. `
          + `Until they do, don't use the food that was in it.`}</p>
      <button class="bigbtn" id="rcok">OK</button></div>`;
    document.body.appendChild(ov);
    ov.querySelector('#rcok').onclick = () => { ov.remove(); load(); };
  });
}

/* more than one incident form set up — ask which side it happened on */
function pickIncident(list) {
  sheet().classList.add('open');
  $('panel').innerHTML = `<div class="pickw">
      <h3>Report a problem</h3>
      <p>Which side did it happen on?</p>
      ${list.map(o => {
        const st = STATE.stations.find(x => x.id === o.station_id);
        return `<button class="row2 now" data-i="${o.id}">
          <span class="n2">${esc(st ? st.name : o.checks.name)}</span>
          <span class="go2">Report</span></button>`;
      }).join('')}
    </div>`;
  $('panel').querySelectorAll('[data-i]').forEach(b => b.onclick = () =>
    openCheck(list.find(o => o.id === b.dataset.i)));
}

/* ------------------------------------------------------------ open a job */

/* Ticks on a checklist are kept on the iPad as they happen. One person
   works through the opening for over an hour before signing — a reload,
   a dropped connection or closing the sheet must not wipe that. Each
   tick keeps its own time; the PIN only comes at the end. */
const DRAFT_KEY = 'missions-drafts';
function drafts() {
  try { return JSON.parse(localStorage.getItem(DRAFT_KEY) || '{}'); } catch { return {}; }
}
function saveDraft() {
  if (!JOB || JOB.kind !== 'checklist') return;
  const all = drafts();
  const hasRead = Object.keys(JOB.values).length || Object.keys(JOB.skips).length;
  if (JOB.ticked.size || hasRead || (JOB.helpers || []).length) all[JOB.occ.id] = { at: JOB.tickAt, alts: JOB.alts, total: JOB.items.length,
    vals: JOB.values, skips: JOB.skips, readAt: JOB.readAt,
    helpers: JOB.helpers, tickBy: JOB.tickBy, lineBy: JOB.lineBy,
    photos: Object.fromEntries(Object.entries(JOB.photos || {}).filter(([sid]) => (JOB.photoState || {})[sid] === 'ok')) };
  else delete all[JOB.occ.id];
  try { localStorage.setItem(DRAFT_KEY, JSON.stringify(all)); } catch {}
}
function dropDraft(id) {
  const all = drafts();
  if (!(id in all)) return;
  delete all[id];
  try { localStorage.setItem(DRAFT_KEY, JSON.stringify(all)); } catch {}
}
// anything signed, missed or gone no longer needs its ticks
function pruneDrafts() {
  const all = drafts(), open = new Set(STATE.occ.filter(o => o.status === 'pending').map(o => o.id));
  let changed = false;
  for (const id of Object.keys(all)) if (!open.has(id)) { delete all[id]; changed = true; }
  if (changed) try { localStorage.setItem(DRAFT_KEY, JSON.stringify(all)); } catch {}
}

async function openCheck(o, inline) {
  const job = JOB = { occ: o, kind: o.checks.kind, items: [], ticked: new Set(), photos: {}, values: {}, skips: {},
          tickAt: {}, alts: {}, readAt: {}, units: [], counts: [], helpers: [], tickBy: {}, lineBy: {}, openLines: new Set(), inline: !!inline };
  if (!inline) sheet().classList.add('open');
  panel().innerHTML = `<div class="phead"><div class="ptitle">${esc(o.checks.name)}</div>
    <p class="pmeta">Loading…</p></div>`;

  const k = JOB.kind;
  const q = k === 'temperature'
    ? db.from('units').select('id,sort,name,limit_kind,limit_c,basis,guidance,guidance_image')
        .eq('check_version_id', o.check_version_id).order('sort')
    : k === 'count'
    ? db.from('count_items').select('id,sort,name,reorder_level,unit_label,guidance,guidance_image')
        .eq('check_version_id', o.check_version_id).order('sort')
    : k === 'incident'
    ? Promise.resolve({ data: [], error: null })
    : db.from('steps').select('id,sort,text,photo_required,guidance,guidance_image,est_minutes,alt_label')
        .eq('check_version_id', o.check_version_id).order('sort');
  const { data, error } = await q;
  if (JOB !== job) return;   // something else was opened while this loaded
  if (!error && k === 'checklist') {
    const { data: un } = await db.from('units')
      .select('id,sort,name,limit_kind,limit_c,basis,guidance,guidance_image,step_id')
      .eq('check_version_id', o.check_version_id).order('sort');
    if (JOB !== job) return;
    JOB.units = (un || []).filter(x => x.step_id);
    // numbers on a line — the weight thrown away at closing
    const { data: cn } = await db.from('count_items')
      .select('id,sort,name,reorder_level,unit_label,guidance,guidance_image,step_id,group_name')
      .eq('check_version_id', o.check_version_id).order('sort');
    if (JOB !== job) return;
    JOB.counts = (cn || []).filter(x => x.step_id);
  }
  if (error) { panel().innerHTML = `<div class="phead"><div class="ptitle">Could not load</div>
    <p class="pmeta">${esc(error.message)}</p></div>`; return; }

  JOB.items = data || [];
  const d = drafts()[o.id];
  // photos taken on this task come back with it: still in memory (maybe
  // still uploading), or already uploaded (saved with the draft)
  JOB.photoState = {}; JOB.pendingPhotos = []; JOB.tg = {};
  for (const [sid, ph] of Object.entries(PHOTO_MEM[o.id] || {})) {
    JOB.photos[sid] = ph.path; JOB.pendingPhotos.push(ph); JOB.tg[sid] = ph.tg;
    JOB.photoState[sid] = ph.up ? 'ok' : (ph.failed ? 'wait' : 'up');
  }
  if (d && d.photos) for (const [sid, path] of Object.entries(d.photos))
    if (!JOB.photos[sid]) { JOB.photos[sid] = path; JOB.photoState[sid] = 'ok'; }
  if (d && k === 'checklist') {
    const ids = new Set(JOB.items.map(x => x.id));
    for (const [id, at] of Object.entries(d.at || {})) if (ids.has(id)) {
      // a photo line is only ticked if its photo is really here
      const it = JOB.items.find(x => x.id === id);
      if (it && it.photo_required && !JOB.photos[id]) continue;
      JOB.ticked.add(id); JOB.tickAt[id] = at;
      if (d.alts && d.alts[id]) JOB.alts[id] = d.alts[id];
    }
    const uids = new Set([...JOB.units, ...JOB.counts].map(x => x.id));
    for (const [id, v] of Object.entries(d.vals || {})) if (uids.has(id)) JOB.values[id] = v;
    for (const [id, r] of Object.entries(d.skips || {})) if (uids.has(id)) JOB.skips[id] = r;
    for (const [id, t] of Object.entries(d.readAt || {})) if (uids.has(id)) JOB.readAt[id] = t;
    JOB.helpers = d.helpers || []; JOB.tickBy = d.tickBy || {}; JOB.lineBy = d.lineBy || {};
  }
  if (k === 'checklist' && !o.preview) {
    try {
      const { data: hp } = await db.rpc('task_helpers', { p_occurrence: o.id });
      if (JOB !== job) return;
      // the server is the truth: someone who left, or a test join, disappears
      if (Array.isArray(hp)) {
        JOB.helpers = hp;
        const ok = new Set(hp.map(h => h.id));
        for (const m of [JOB.tickBy, JOB.lineBy]) for (const k2 of Object.keys(m)) if (!ok.has(m[k2])) delete m[k2];
      }
    } catch {}
  }
  drawJob();
}

/* ------------------------------------------------- a signed task, again */

/* Opening a task that has already been signed. The record itself never
   changes — anything left undone is finished as an ADDITION, with its own
   time and its own PIN, until the end of that day. */
async function openDone(o, inline) {
  const job = JOB = { occ: o, kind: 'review', rec: null, ticked: new Set(), tickAt: {}, inline: !!inline };
  if (!inline) sheet().classList.add('open');
  panel().innerHTML = `<div class="phead"><div class="ptitle">${esc(o.checks.name)}</div>
    <p class="pmeta">Loading…</p></div>`;
  let data, error;
  try { ({ data, error } = await db.rpc('record_detail', { p_occurrence: o.id })); }
  catch (e) { error = e; }
  if (JOB !== job) return;
  if (error || !data || !data.ok) {
    panel().innerHTML = `<div class="phead"><button class="pback">← Back</button>
      <div class="ptitle">Could not open it</div>
      <p class="pmeta">${esc(error ? 'No connection — try again when the wifi is back'
                                   : (data && data.error) || 'Unknown error')}</p></div>`;
    panel().querySelector('.pback').onclick = closeSheet;
    return;
  }
  JOB.rec = data;
  drawDone();
}

function drawDone() {
  const o = JOB.occ, R = JOB.rec;
  const steps = R.steps || [];
  const missing = steps.filter(x => !x.done && !x.later_at);
  const doneN = steps.length - missing.length;

  const stepRow = (x, i) => {
    const was = x.done || x.later_at;
    const now = JOB.ticked.has(x.step_id);
    const canTick = !was && R.can_finish && !x.photo_required && !x.has_temps;
    const note = x.done
      ? `${x.reason ? esc(x.reason) + ' · ' : ''}${hhmm(x.done_at)}${x.done_by ? ' · ' + esc(x.done_by) : ''}`
      : x.later_at ? `Finished later · ${hhmm(x.later_at)} by ${esc(x.later_by)}`
      : now ? `Done now · ${hhmm(JOB.tickAt[x.step_id])}`
      : x.has_temps ? 'Not done — readings can’t be added after sign-off'
      : x.photo_required && R.can_finish ? 'Not done — needs a photo, ask a manager'
      : 'Not done';
    const has = x.guidance || x.guidance_image;
    return `<div class="step2 ${was || now ? 'on' : 'miss'}">
        <span class="snum">${i + 1}</span>
        <button class="sbox ${was || now ? 'on' : ''}" ${canTick ? `data-tick="${x.step_id}"` : 'disabled'}>
          ${was || now ? '<svg viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg>' : ''}
        </button>
        <span class="stx2">${esc(x.text)}
          <span class="${was || now ? 'sat' : 'smiss'}">${note}</span></span>
        ${has ? `<button class="pqs" data-guide="${x.step_id}">?</button>` : ''}
      </div>
      ${has ? `<div class="guide" id="g${x.step_id}">
          ${x.guidance ? `<p>${esc(x.guidance)}</p>` : ''}
          ${x.guidance_image ? `<img src="${esc(x.guidance_image)}" alt="How to do this" loading="lazy">` : ''}
        </div>` : ''}`;
  };
  const readRow = r => `<div class="line2"><span class="dot ${r.skipped ? '' : r.passed ? 'pass' : 'fail'}"></span>
      <span>${esc(r.name)}</span>
      <b>${r.skipped ? esc(r.reason || 'n/a') : r.value + '°C'}</b></div>`;
  const countRow = c => `<div class="line2"><span class="dot ${c.low ? 'fail' : 'pass'}"></span>
      <span>${esc(c.name)}</span><b>${c.qty}${c.unit_label ? ' ' + esc(c.unit_label) : ''}</b></div>`;

  const n = JOB.ticked.size;
  // keep the scroll position: entering one count must not jump to the top
  const _pb = panel().querySelector('.pbody'), _keep = _pb ? _pb.scrollTop : 0, _for = JOB.occ.id;
  panel().innerHTML = `${lateBar(JOB.occ)}
    <div class="jprog">
      <button class="pback">← Back</button>
      <div class="jtop"><b>${esc(o.checks.name)}${o.checks.done_by ? ` <span class="bytag by-${o.checks.done_by}">${o.checks.done_by === 'lead_guide' ? 'Lead guide' : 'Guide'}</span>` : ''}</b>
        ${steps.length ? `<span>${doneN + n} / ${steps.length}</span>` : ''}</div>
      ${steps.length ? `<div class="ctrack"><i style="width:${Math.round((doneN + n) / steps.length * 100)}%"></i></div>` : ''}
    </div>
    <div class="pintro">Signed off by <b>${esc(R.signed_by)}</b> at ${hhmm(R.signed_at)}${
      R.was_late ? ` · ${R.minutes_late} min late` : ''}${
      missing.length && R.can_finish ? '. Anything not done can still be finished today — tick it, then sign with your PIN.'
      : missing.length ? '. This was a previous day, so it can no longer be finished.' : '.'}</div>
    <div class="pbody">
      ${steps.map(stepRow).join('')}
      ${(R.readings || []).map(readRow).join('')}
      ${(R.counts || []).map(countRow).join('')}
    </div>
    ${missing.length && R.can_finish ? `<div class="pfoot">
      <button class="signbtn ${n ? '' : 'off'}" ${n ? '' : 'disabled'}>
        ${n ? `Finish ${n} with your PIN` : `${missing.length} not done — tick what you've finished`}
      </button></div>` : ''}`;
  { const pb = panel().querySelector('.pbody');
    if (pb && panel().dataset.scrollFor === _for) pb.scrollTop = _keep;
    panel().dataset.scrollFor = _for; }

  panel().querySelector('.pback').onclick = closeSheet;
  panel().querySelectorAll('[data-tick]').forEach(b => b.onclick = () => {
    const id = b.dataset.tick;
    if (JOB.ticked.has(id)) { JOB.ticked.delete(id); delete JOB.tickAt[id]; }
    else { JOB.ticked.add(id); JOB.tickAt[id] = serverNow().toISOString(); }
    drawDone();
  });
  panel().querySelectorAll('[data-guide]').forEach(b => b.onclick = () =>
    $('g' + b.dataset.guide).classList.toggle('open'));
  const sb = panel().querySelector('.signbtn:not(.off)');
  if (sb) sb.onclick = () => askPin(finishLater);
}

async function finishLater(pin) {
  const args = { p_pin: pin, p_occurrence: JOB.occ.id,
    p_steps: [...JOB.ticked].map(step_id => ({ step_id, at: JOB.tickAt[step_id] })),
    p_recorded_at: serverNow().toISOString() };
  const n = JOB.ticked.size;
  const offlineDone = async () => {
    await queueSubmission(args, [], 'finish_steps');
    closeSheet();
    toast(`Saved on this iPad — ${n} will send when the wifi is back`);
    setTimeout(() => toast(''), 3500);
    return {};
  };
  if (!navigator.onLine) return offlineDone();

  let data, error;
  try { ({ data, error } = await db.rpc('finish_steps', args)); } catch (e) { error = e; }
  if (error && (!navigator.onLine || /fetch|network|failed/i.test(error.message || ''))) return offlineDone();
  if (error) return { error: error.message };
  if (!data.ok) return { error: data.error };

  closeSheet();
  toast(data.left ? `Finished by ${data.signed_by} — ${data.left} still not done`
                  : `All done — finished by ${data.signed_by}`);
  setTimeout(() => toast(''), 3500);
  await load();
  return {};
}

function drawJob() {
  const o = JOB.occ, k = JOB.kind;
  if (k === 'incident') return drawIncident();
  if (k === 'checklist') syncTempLines();
  const body = k === 'temperature' ? JOB.items.map(drawUnit).join('')
             : k === 'count'       ? JOB.items.map(drawCount).join('')
             :                       JOB.items.map((x,i) => drawStep(x,i)).join('');
  const total = JOB.items.length;
  const doneN = k === 'temperature'
    ? Object.keys(JOB.values).length + Object.keys(JOB.skips).length
    : k === 'count' ? Object.keys(JOB.values).length
    : JOB.ticked.size;
  const ready = doneN === total;
  const isTemp = k === 'temperature';

  // A checklist can ALWAYS be signed off. Refusing until every box is
  // ticked does not produce complete checks — it produces ticked boxes
  // for jobs nobody did. Anything missed has to carry a reason instead.
  const isList = k === 'checklist';
  const canSign = isList ? doneN > 0 || total === 0 : ready;
  const missing = total - doneN;

  // keep the scroll position: entering one count must not jump to the top
  const _pb = panel().querySelector('.pbody'), _keep = _pb ? _pb.scrollTop : 0, _for = JOB.occ.id;
  panel().innerHTML = `${lateBar(JOB.occ)}
    <div class="jprog">
      <button class="pback">← Back</button>
      <div class="jtop"><b>${esc(o.checks.name)}${o.checks.done_by ? ` <span class="bytag by-${o.checks.done_by}">${o.checks.done_by === 'lead_guide' ? 'Lead guide' : 'Guide'}</span>` : ''}</b>
        <span>${doneN} / ${total}</span></div>
      <div class="ctrack"><i style="width:${total ? Math.round(doneN/total*100) : 0}%"></i></div>
    </div>
    ${isList ? `<div class="crew"><span class="crewl">Working on this</span>${
        (JOB.helpers || []).map(h => `<span class="crewn">${esc(h.name)}</span>`).join('') ||
        '<span class="crewe">More than one person? Each joins with their PIN</span>'}
        <button class="crewj" data-join>+ Join</button></div>` : ''}
    ${o.checks.intro ? `<div class="pintro">${esc(o.checks.intro)}</div>` : ''}
    <div class="pbody">${body}</div>
    <div class="pfoot">
      <button class="signbtn ${canSign ? '' : 'off'}" ${canSign ? '' : 'disabled'}>
        ${!canSign ? `${missing} still to ${isTemp ? 'read' : k === 'count' ? 'count' : 'do'}`
          : missing > 0 ? `Complete — ${missing} not done`
          : isList ? `Complete ${esc(o.checks.name.toLowerCase())} with your PIN`
          : 'Sign off with your PIN'}
      </button>
    </div>`;
  { const pb = panel().querySelector('.pbody');
    if (pb && panel().dataset.scrollFor === _for) pb.scrollTop = _keep;
    panel().dataset.scrollFor = _for; }

  panel().querySelector('.pback').onclick = closeSheet;
  // on the board the intro is one line; tap to read it all
  const pin = panel().querySelector('.pintro');
  if (pin) pin.onclick = () => pin.classList.toggle('open');
  panel().querySelectorAll('[data-tick]').forEach(b => b.onclick = () => tick(b.dataset.tick));
  panel().querySelectorAll('[data-alt]').forEach(b => b.onclick = () => tickAlt(b.dataset.alt));
  panel().querySelectorAll('[data-unalt]').forEach(b => b.onclick = () => {
    const id = b.dataset.unalt;
    delete JOB.alts[id]; JOB.ticked.delete(id); delete JOB.tickAt[id]; saveDraft(); drawJob();
  });
  panel().querySelectorAll('[data-photo]').forEach(b => b.onclick = () => takePhoto(b.dataset.photo));
  panel().querySelectorAll('[data-fold]').forEach(b => b.onclick = () => {
    const id = b.dataset.fold;
    JOB.openLines.has(id) ? JOB.openLines.delete(id) : JOB.openLines.add(id);
    drawJob();
  });
  panel().querySelectorAll('[data-guide]').forEach(b => b.onclick = () =>
    $('g' + b.dataset.guide).classList.toggle('open'));
  const forLine = (id, open) => {
    const it = [...(JOB.units || []), ...(JOB.counts || [])].find(x => x.id === id);
    if (!it || !it.step_id || JOB.lineBy[it.step_id] || (JOB.helpers || []).length < 2) return open();
    whoDid(by => { if (by) JOB.lineBy[it.step_id] = by; saveDraft(); open(); });
  };
  panel().querySelectorAll('[data-unit]').forEach(b => b.onclick = () => forLine(b.dataset.unit, () => keypad(b.dataset.unit)));
  panel().querySelectorAll('[data-count]').forEach(b => b.onclick = () => forLine(b.dataset.count, () => countPad(b.dataset.count)));
  const jb = panel().querySelector('[data-join]');
  if (jb) jb.onclick = joinTask;
  const s = panel().querySelector('.signbtn:not(.off)');
  if (s) s.onclick = () => askPin();
  if (o.preview) return previewJob();
  if (locked(o)) lockJob(o, drawJob);
}

/* PREVIEW: the whole task can be read — every line, every "?" how-to —
   but nothing can be ticked, read, counted, photographed or signed. */
function previewJob() {
  panel().querySelectorAll('[data-tick],[data-alt],[data-unalt],[data-photo],[data-unit],[data-count],[data-join]').forEach(b => {
    b.disabled = true; b.onclick = null; b.classList.add('locked');
  });
  const crew = panel().querySelector('.crew');
  if (crew) crew.remove();
  const foot = panel().querySelector('.pfoot');
  if (foot) foot.innerHTML = `<button class="signbtn off" disabled>Preview — can't be signed yet</button>`;
}

/* A PREVIEW role's day, built from its tasks' timings exactly as the
   server would build it (spawn_occurrences): set times, a "done by" with
   its lead time, or "any time". Nothing is written anywhere. */
function londonAt(day, t) {
  const guess = new Date(day + 'T' + String(t).slice(0, 5) + ':00Z');
  const lon = new Date(guess.toLocaleString('en-US', { timeZone: TZ }));
  const utc = new Date(guess.toLocaleString('en-US', { timeZone: 'UTC' }));
  return new Date(guess.getTime() - (lon - utc)).toISOString();
}
async function previewOcc(stations) {
  const { data: cs, error } = await db.from('checks')
    .select('id,name,kind,intro,est_minutes,done_by,station_id,schedules(pattern,window_start,window_end,times,interval_hours,lead_minutes),check_versions(id,status,version_no)')
    .in('station_id', stations.map(s => s.id))
    .is('archived_at', null);
  if (error) throw error;
  const day = todayLondon(), out = [];
  const hm = t => String(t).slice(0, 5);
  for (const c of cs || []) {
    if (c.kind === 'reminder') continue;
    const v = (c.check_versions || []).filter(x => x.status === 'live').sort((a, b) => b.version_no - a.version_no)[0];
    const s = (c.schedules || [])[0];
    if (!v || !s) continue;
    const base = { status: 'pending', station_id: c.station_id, check_version_id: v.id, preview: true,
      checks: { id: c.id, name: c.name, kind: c.kind, intro: c.intro, est_minutes: c.est_minutes, done_by: c.done_by } };
    if (s.pattern === 'on_demand') { out.push({ ...base, id: 'pv-' + c.id, due_at: null, appears_at: londonAt(day, '00:00') }); continue; }
    let times = [];
    if (s.pattern === 'set_times') times = (s.times || []).map(hm);
    else if (s.pattern === 'every_n_hours' && s.window_start && s.window_end && s.interval_hours > 0) {
      const toM = t => { const [h, m] = hm(t).split(':').map(Number); return h * 60 + m; };
      for (let m = toM(s.window_start); m <= toM(s.window_end); m += Math.round(s.interval_hours * 60))
        times.push(String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'));
    } else times = [hm(s.window_end || s.window_start || '09:00')];
    const lead = s.lead_minutes == null ? 15 : s.lead_minutes;
    times.forEach(t => {
      const due = londonAt(day, t);
      out.push({ ...base, id: 'pv-' + c.id + '-' + t.replace(':', ''), due_at: due,
                 appears_at: new Date(new Date(due).getTime() - lead * 60000).toISOString() });
    });
  }
  return out;
}

/* Not open yet: everything stays readable — the lines, the "?" how-to —
   but nothing can be ticked, read or signed until the window opens. The
   screen unlocks itself at that moment. */
function lockJob(o, redraw) {
  panel().querySelectorAll('[data-tick],[data-alt],[data-photo],[data-unit],[data-count]').forEach(b => {
    b.disabled = true; b.onclick = null; b.classList.add('locked');
  });
  const foot = panel().querySelector('.pfoot');
  if (foot) foot.innerHTML = `<button class="signbtn off" disabled>Opens at ${hhmm(o.appears_at)}</button>`;
  const job = JOB;
  const wait = Math.min(2147483000, new Date(o.appears_at) - serverNow() + 1000);
  setTimeout(() => { if (JOB === job && !document.querySelector('.ov')) redraw(); }, wait);
}

/* A checklist line with temperatures on it (Opening's line 8) is not
   ticked by hand: it is done when every unit has a reading, and its time
   is the time of the last reading. Clearing a reading unticks it. */
function tempsOf(stepId) { return (JOB.units || []).filter(u => u.step_id === stepId); }
function numsOf(stepId)  { return (JOB.counts || []).filter(u => u.step_id === stepId); }
function syncTempLines() {
  let changed = false;
  JOB.items.forEach(x => {
    const us = [...tempsOf(x.id), ...numsOf(x.id)];
    if (!us.length) return;
    if (JOB.alts[x.id]) {
      if (!us.some(u => JOB.values[u.id] !== undefined || JOB.skips[u.id])) return;
      delete JOB.alts[x.id]; JOB.ticked.delete(x.id); changed = true;
    }
    const all = us.every(u => JOB.values[u.id] !== undefined || JOB.skips[u.id]);
    if (all && !JOB.ticked.has(x.id)) {
      JOB.ticked.add(x.id);
      const by = JOB.lineBy[x.id] || ((JOB.helpers || []).length === 1 ? JOB.helpers[0].id : null);
      if (by) JOB.tickBy[x.id] = by;
      JOB.tickAt[x.id] = us.map(u => JOB.readAt[u.id]).filter(Boolean).sort().pop() || serverNow().toISOString();
      changed = true;
    } else if (!all && JOB.ticked.has(x.id)) {
      JOB.ticked.delete(x.id); delete JOB.tickAt[x.id]; changed = true;
    }
  });
  if (changed) saveDraft();
}

/* A long count reads like the place it describes: "Door 3 · Shelf 2",
   then what is on that shelf — the same order as the stickers on the
   fridge doors. Only shown when a line has more than one place. */
function numsWithHeadings(nums) {
  const groups = new Set(nums.map(n => n.group_name || ''));
  if (groups.size < 2) return nums.map(drawCount).join('');
  let last = null, out = '';
  nums.forEach(n => {
    if ((n.group_name || '') !== last) {
      last = n.group_name || '';
      out += `<div class="numhead">${esc(last)}</div>`;
    }
    out += drawCount(n);
  });
  return out;
}

/* A line with a long list (Closing's "what's left": 25 items) stays folded
   to one row until someone opens it, so it doesn't push the rest of the
   task off the screen. Short lists (3 fridges, 4 wastage items) stay open. */
const FOLD_AT = 6;
function foldedRow(x, temps, nums) {
  const all = [...temps, ...nums];
  const got = all.filter(u => JOB.values[u.id] !== undefined || JOB.skips[u.id]).length;
  return `<div class="steptemps"><button class="foldrow ${got === all.length ? 'done' : ''}" data-fold="${x.id}">
      <span>${got === all.length ? `All ${all.length} entered` : got ? `${got} of ${all.length} entered` : `${all.length} to enter`}</span>
      <b>${got ? 'Show the list' : 'Open the list'} ▾</b></button></div>`;
}

function drawStep(x, i) {
  const on = JOB.ticked.has(x.id);
  const shot = JOB.photos[x.id];
  const needs = x.photo_required && !shot;
  const has = x.guidance || x.guidance_image;
  const alt = JOB.alts[x.id];
  const temps = tempsOf(x.id), nums = numsOf(x.id);
  const reads = temps.length + nums.length;
  return `<div class="step2 ${on ? 'on' : ''} ${reads ? 'hastemps' : ''}">
      <span class="snum">${i + 1}</span>
      <button class="sbox ${on ? 'on' : ''} ${needs ? 'cam' : ''}" ${needs || reads ? 'disabled' : `data-tick="${x.id}"`}>
        ${on ? '<svg viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg>' : ''}
      </button>
      <span class="stx2">${esc(x.text)}
        ${on && JOB.tickAt[x.id] ? `<span class="sat">${alt ? esc(alt) + ' · ' : ''}${hhmm(JOB.tickAt[x.id])}${
            JOB.tickBy[x.id] && (JOB.helpers || []).length > 1 ? ' · ' + esc(nameOf(JOB.tickBy[x.id])) : ''}</span>`
          : x.est_minutes ? `<span class="sest">${x.est_minutes} min</span>` : ''}</span>
      ${x.alt_label && !on ? `<button class="salt" data-alt="${x.id}">${esc(x.alt_label)}</button>` : ''}
      ${x.photo_required ? (shot
        ? ((JOB.photoState || {})[x.id] === 'up' ? `<span class="shot up">Uploading…</span>`
          : (JOB.photoState || {})[x.id] === 'wait' ? `<span class="shot wait">Photo saved · sends with the task</span>`
          : `<span class="shot">Photo ✓</span>`)
        : `<button class="scam" data-photo="${x.id}">Photo</button>`) : ''}
      ${has ? `<button class="pqs" data-guide="${x.id}">?</button>` : ''}
    </div>
    ${has ? `<div class="guide" id="g${x.id}">
        ${x.guidance ? `<p>${esc(x.guidance)}</p>` : ''}
        ${x.guidance_image ? `<img src="${esc(x.guidance_image)}" alt="How to do this" loading="lazy">` : ''}
      </div>` : ''}
    ${reads && alt ? `<div class="steptemps"><button class="salt" data-unalt="${x.id}">Change — record a reading instead</button></div>`
      : reads > FOLD_AT && !JOB.openLines.has(x.id) ? foldedRow(x, temps, nums)
      : reads ? `<div class="steptemps">${reads > FOLD_AT ? `<button class="foldbtn" data-fold="${x.id}">Hide the list ▴</button>` : ''}${
          temps.map(drawUnit).join('')}${numsWithHeadings(nums)}</div>` : ''}`;
}

/* One row builder for temperatures and counts. Same shape as a checklist
   step: the border is on the row, the "?" lives inside it. */
function itemRow(it, kind, state, right, sub) {
  const has = it.guidance || it.guidance_image;
  const guide = has ? `<div class="guide" id="gu${it.id}">
        ${it.guidance ? `<p>${esc(it.guidance)}</p>` : ''}
        ${it.guidance_image ? `<img src="${esc(it.guidance_image)}" alt="How this is done" loading="lazy">` : ''}
      </div>` : '';
  return `<div class="unitrow ${state}">
      <button class="unit" data-${kind}="${it.id}">
        <span class="uname">${esc(it.name)}</span>
        <span class="ulim">${sub}</span>
        <span class="uval">${right}</span>
      </button>
      ${has ? `<button class="pqs" data-guide="u${it.id}">?</button>` : ''}
    </div>${guide}`;
}

// the limit is the app's job, not something to read on every line —
// it only appears when a reading is out
const tooFar = u => u.limit_kind === 'min'
  ? `Too cold — must be ${u.limit_c}°C or above` : `Too warm — must be ${u.limit_c}°C or below`;

function drawUnit(u) {
  const sk = JOB.skips[u.id];
  if (sk) return itemRow(u, 'unit', 'skip', 'n/a', esc(sk));
  const v = JOB.values[u.id];
  const has = v !== undefined;
  const pass = has && (u.limit_kind === 'max' ? v <= u.limit_c : v >= u.limit_c);
  return itemRow(u, 'unit', has ? (pass ? 'pass' : 'fail') : '',
    has ? v + '°' : '—',
    !has ? 'Tap to enter' : pass ? 'In range' : tooFar(u));
}

/* WHO did each line. Everyone working the task joins once with their
   PIN; after that a tick is one tap on a name. With nobody or one person
   joined there is nothing to ask. */
const nameOf = id => ((JOB.helpers || []).find(h => h.id === id) || {}).name || '';
function whoDid(then) {
  const hs = JOB.helpers || [];
  if (hs.length === 0) return then(null);
  if (hs.length === 1) return then(hs[0].id);
  const ov = document.createElement('div');
  ov.className = 'ov';
  ov.innerHTML = `<div class="pad">
      <div class="padh"><div class="padname">Who did this?</div></div>
      <div class="reasons">${hs.map(h =>
        `<button class="opt big" data-who="${h.id}">${esc(h.name)}</button>`).join('')}</div>
      <button class="padcancel">Cancel</button></div>`;
  ov.querySelectorAll('[data-who]').forEach(b => b.onclick = () => { ov.remove(); then(b.dataset.who); });
  ov.querySelector('.padcancel').onclick = () => ov.remove();
  document.body.appendChild(ov);
}
function joinTask() {
  askPin(async pin => {
    if (!navigator.onLine) return { error: 'Joining needs a connection' };
    let data, error;
    try { ({ data, error } = await db.rpc('join_task', { p_pin: pin, p_occurrence: JOB.occ.id })); }
    catch (e) { error = e; }
    if (error) return { error: /fetch|network|failed/i.test(error.message || '') ? 'Joining needs a connection' : error.message };
    if (!data.ok) return { error: data.error };
    if (!JOB.helpers.some(h => h.id === data.staff_id)) JOB.helpers.push({ id: data.staff_id, name: data.name });
    saveDraft(); drawJob();
    return {};
  });
}

// the tick IS the timestamp — unticking clears it, re-ticking takes a new one
function tick(id) {
  if (JOB.ticked.has(id)) {
    JOB.ticked.delete(id); delete JOB.tickAt[id]; delete JOB.alts[id]; delete JOB.tickBy[id];
    saveDraft(); drawJob();
    return;
  }
  whoDid(by => {
    JOB.ticked.add(id); JOB.tickAt[id] = serverNow().toISOString();
    if (by) JOB.tickBy[id] = by;
    saveDraft(); drawJob();
  });
}

// "No delivery today" is a finished job, not a missed one
function tickAlt(id) {
  const x = JOB.items.find(s => s.id === id);
  if (!x) return;
  whoDid(by => {
    JOB.ticked.add(id); JOB.tickAt[id] = serverNow().toISOString(); JOB.alts[id] = x.alt_label;
    if (by) JOB.tickBy[id] = by;
    saveDraft(); drawJob();
  });
}

/* -------------------------------------------------------------- photos */

/* Photos stay with THEIR task (by its id) until it is signed — even if the
   task panel is redrawn or another task is opened meanwhile. */
const PHOTO_MEM = {};

function takePhoto(stepId) {
  const job = JOB;                       // the task this photo belongs to
  const occId = job.occ.id;
  const inp = document.createElement('input');
  inp.type = 'file'; inp.accept = 'image/*'; inp.capture = 'environment';
  inp.onchange = async () => {
    const f = inp.files[0]; if (!f) return;
    toast('Saving photo…');
    let blob, thumb;
    try { ({ blob, thumb } = await shrinkBoth(f)); }
    catch (e) { toast(''); alert('That photo could not be read. Please take it again.'); return; }
    const stamp = Date.now();
    const ph = { stepId, path: `${occId}/${stepId}-${stamp}.jpg`, blob,
                 thumbPath: `${occId}/${stepId}-${stamp}-t.jpg`, thumbBlob: thumb, up: false,
                 tg: { stepId, path: crypto.randomUUID() + '.jpg', blob, up: false } };
    (PHOTO_MEM[occId] = PHOTO_MEM[occId] || {})[stepId] = ph;    // a retake replaces the old one
    // put it on the task now — whichever task object is showing it
    const put = J => {
      if (!J || J.occ.id !== occId) return;
      J.photos[stepId] = ph.path;
      J.pendingPhotos = (J.pendingPhotos || []).filter(p => p.stepId !== stepId).concat(ph);
      (J.tg = J.tg || {})[stepId] = ph.tg;
      (J.photoState = J.photoState || {})[stepId] = 'up';
      if (stepId !== 'incident') { J.ticked.add(stepId); J.tickAt[stepId] = serverNow().toISOString(); }
    };
    put(job); if (JOB !== job) put(JOB);
    toast('');
    if (JOB && JOB.occ.id === occId) {
      saveDraft(); drawJob();
      if (stepId !== 'incident') whoDid(by => { if (by && JOB && JOB.occ.id === occId) { JOB.tickBy[stepId] = by; saveDraft(); drawJob(); } });
    }
    uploadPhoto(occId, ph);              // in the background — the tick doesn't wait
  };
  inp.click();
}

// upload one photo (full + small), retrying; never throws
async function uploadPhoto(occId, ph, tries = 3) {
  for (let i = 0; i < tries && !ph.up; i++) {
    if (!navigator.onLine) break;
    try {
      const a = await db.storage.from('evidence').upload(ph.path, ph.blob, { contentType: 'image/jpeg' });
      if (a.error && !/exist|duplicate/i.test(a.error.message)) throw a.error;
      const b = await db.storage.from('evidence').upload(ph.thumbPath, ph.thumbBlob, { contentType: 'image/jpeg' });
      if (b.error && !/exist|duplicate/i.test(b.error.message)) throw b.error;
      ph.up = true;
    } catch (e) { await new Promise(r => setTimeout(r, 1200 * (i + 1))); }
  }
  ph.failed = !ph.up;
  if (JOB && JOB.occ.id === occId) {
    (JOB.photoState = JOB.photoState || {})[ph.stepId] = ph.up ? 'ok' : 'wait';
    saveDraft(); drawJob();
  }
  return ph.up;
}

/* Two sizes of every evidence photo.
   The full one (1200px, ~200KB) is the real evidence and is culled at 90
   days. The small one (400px, ~30KB) outlives it, so a photo-required
   step never decays into a tick with nothing behind it. 400 rather than
   the 200 originally planned: at 200 you can see THAT there is a tray,
   not WHETHER it is clean, which is the only question worth asking. */
async function shrinkBoth(file) {
  const img = await new Promise((res, rej) => {
    const im = new Image(), url = URL.createObjectURL(file);
    im.onload = () => { URL.revokeObjectURL(url); res(im); };
    im.onerror = () => { URL.revokeObjectURL(url); rej(new Error('could not read the image')); };
    im.src = url;
  });
  const draw = (src, w0, h0, max) => {
    const sc = Math.min(1, max / Math.max(w0, h0));
    const c = document.createElement('canvas');
    c.width = Math.round(w0 * sc); c.height = Math.round(h0 * sc);
    c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
    return c;
  };
  const toBlob = (c, q) => new Promise((res, rej) =>
    c.toBlob(b => b ? res(b) : rej(new Error('could not compress')), 'image/jpeg', q));
  const big = draw(img, img.naturalWidth || img.width, img.naturalHeight || img.height, 1200);
  const blob = await toBlob(big, 0.7);
  const thumb = await toBlob(draw(big, big.width, big.height, 400), 0.62);
  big.width = big.height = 0;            // free the memory straight away
  return { blob, thumb };
}

function shrink(file, max = 1200, q = 0.7) {
  return new Promise((res, rej) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      const s = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      c.toBlob(b => b ? res(b) : rej(new Error('could not compress')), 'image/jpeg', q);
    };
    img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('could not read the image')); };
    img.src = url;
  });
}

/* ------------------------------------------------------ temperature pad */

function keypad(unitId) {
  const u = (JOB.units || []).find(x => x.id === unitId) || JOB.items.find(x => x.id === unitId);
  // a fridge has no "out of stock" — it is either reading, or switched off
  // (the salad fridge, emptied every Friday night for the weekend)
  const fridge = /chilled storage|frozen storage/i.test(u.basis || '');
  let buf = '';
  const ov = document.createElement('div');
  ov.className = 'ov';
  const draw = () => {
    const v = parseFloat(buf);
    const has = buf !== '' && !isNaN(v);
    const pass = has && (u.limit_kind === 'max' ? v <= u.limit_c : v >= u.limit_c);
    ov.innerHTML = `<div class="pad">
      <div class="padh">
        <div class="padname">${esc(u.name)}</div>
        <div class="padnum">${buf === '' ? '—' : esc(buf)}<small>°C</small></div>
        ${has ? `<div class="verdict ${pass ? 'pass' : 'fail'}">${pass ? 'In range' : tooFar(u)}</div>` : ''}
      </div>
      <div class="keys">
        ${'123456789'.split('').map(n => `<button class="key" data-k="${n}">${n}</button>`).join('')}
        <button class="key" data-k="-">−</button>
        <button class="key" data-k="0">0</button>
        <button class="key" data-k=".">.</button>
        <button class="key wide" data-k="del">⌫</button>
        <button class="key save ${has ? '' : 'off'}" data-k="ok" ${has ? '' : 'disabled'}>Save</button>
      </div>
      <button class="padna">${fridge ? 'Switched off' : 'Not out today'}</button>
      <button class="padcancel">Cancel</button>
    </div>`;
    ov.querySelectorAll('[data-k]').forEach(b => b.onclick = () => {
      const k = b.dataset.k;
      if (k === 'del') buf = buf.slice(0, -1);
      else if (k === 'ok') {
        JOB.values[unitId] = parseFloat(buf); delete JOB.skips[unitId];
        JOB.readAt[unitId] = serverNow().toISOString();   // the moment it was read
        saveDraft(); ov.remove(); drawJob(); return;
      }
      else if (k === '-') buf = buf.startsWith('-') ? buf.slice(1) : '-' + buf;
      else if (k === '.' && buf.includes('.')) { /* one only */ }
      else buf += k;
      draw();
    });
    ov.querySelector('.padcancel').onclick = () => ov.remove();
    ov.querySelector('.padna').onclick = () => {
      ov.innerHTML = `<div class="pad">
        <div class="padh">
          <div class="padname">${esc(u.name)}</div>
          <div class="padlim">${fridge ? 'Why is there no reading?' : 'Why is there nothing to measure?'}</div>
        </div>
        <div class="reasons">
          ${(fridge ? ['Switched off for the weekend'] : ['Out of stock','Not made yet'])
            .map(r => `<button class="opt big" data-r="${esc(r)}">${esc(r)}</button>`).join('')}
        </div>
        <button class="padcancel">Back</button></div>`;
      ov.querySelectorAll('[data-r]').forEach(b => b.onclick = () => {
        JOB.skips[unitId] = b.dataset.r;
        JOB.readAt[unitId] = serverNow().toISOString();
        delete JOB.values[unitId];
        ov.remove(); drawJob();
      });
      ov.querySelector('.padcancel').onclick = () => draw();
    };
  };
  draw();
  document.body.appendChild(ov);
}

/* ----------------------------------------------------------- PIN + send */

/* Four digits (the user's decision, 2026-11-30). Guessing is limited two
   ways: the server only checks PINs from a paired iPad (file 76), and this
   iPad locks the keypad for 10 minutes after 5 wrong PINs in a row. */
const PIN_LENGTH = 4;
const PIN_TRIES = 5, PIN_LOCK_MIN = 10, PIN_KEY = 'missions_pin_fails';
const pinState = () => { try { return JSON.parse(localStorage.getItem(PIN_KEY)) || { n: 0, until: 0 }; }
                         catch { return { n: 0, until: 0 }; } };
const pinSave = v => { try { localStorage.setItem(PIN_KEY, JSON.stringify(v)); } catch {} };

function askPin(onDone, who) {
  let buf = '', unlocking = false;   // unlocking = a manager / lead guide is clearing the lock
  const ov = document.createElement('div');
  ov.className = 'ov';
  const draw = (err) => {
    const lock = pinState();
    if (lock.until > Date.now() && !unlocking) {
      const tries = lock.ov || 0;    // override attempts used this lock — at most 3
      ov.innerHTML = `<div class="pad pin"><div class="padh">
          <div class="padname">Too many wrong PINs</div>
          <div class="verdict fail">The keypad is locked until ${hhmm(new Date(lock.until).toISOString())}.</div>
          ${err ? `<div class="verdict fail">${esc(err)}</div>` : ''}</div>
          ${tries < 3 ? `<button class="padunlock" data-k="unlock">Manager or lead guide — unlock now</button>` : ''}
          <button class="padna" data-k="cancel">Close</button></div>`;
      ov.querySelector('[data-k="cancel"]').onclick = () => ov.remove();
      const ub = ov.querySelector('[data-k="unlock"]');
      if (ub) ub.onclick = () => { unlocking = true; buf = ''; draw(); };
      return;
    }
    ov.innerHTML = `<div class="pad pin">
      <div class="padh">
        <div class="padlim">${unlocking ? 'Unlock the keypad' : who ? esc(who) : 'Who is signing this off?'}</div>
        <div class="padname">${unlocking ? 'Manager or lead guide PIN' : `Enter your ${PIN_LENGTH}-digit PIN`}</div>
        <div class="dots">${Array.from({length: PIN_LENGTH}, (_, i) => i).map(i =>
          `<span class="dot2 ${i < buf.length ? 'on' : ''}"></span>`).join('')}</div>
        ${err ? `<div class="verdict fail">${esc(err)}</div>` : ''}
      </div>
      <div class="keys">
        ${'123456789'.split('').map(n => `<button class="key" data-k="${n}">${n}</button>`).join('')}
        <button class="key ghost" data-k="cancel">Cancel</button>
        <button class="key" data-k="0">0</button>
        <button class="key" data-k="del">⌫</button>
      </div></div>`;
    ov.querySelectorAll('[data-k]').forEach(b => b.onclick = async () => {
      const k = b.dataset.k;
      if (k === 'cancel') { if (unlocking) { unlocking = false; buf = ''; return draw(); } return ov.remove(); }
      if (k === 'del') { buf = buf.slice(0, -1); return draw(); }
      if (buf.length >= PIN_LENGTH) return;
      buf += k; draw();
      if (buf.length !== PIN_LENGTH) return;
      ov.querySelector('.padh').innerHTML = '<div class="padname">Checking…</div>';

      if (unlocking) {
        let msg = null;
        try {
          const { data, error } = await db.rpc('unlock_keypad', { p_pin: buf });
          if (error) msg = error.message;
          else if (!data || !data.ok) msg = (data && data.error) || 'Could not unlock';
        } catch (e) { msg = 'No connection — try again in a moment'; }
        unlocking = false; buf = '';
        if (msg) {                       // wrong or not allowed: the lock stays, one try used
          const ps = pinState(); ps.ov = (ps.ov || 0) + 1; pinSave(ps);
          return draw(msg);
        }
        pinSave({ n: 0, until: 0 });     // unlocked — back to whoever was signing
        return draw();
      }

      const res = onDone ? await onDone(buf) : await submit(buf);
      const wrong = res && res.error && /PIN not recognised/i.test(res.error);
      const ps = pinState();
      if (wrong) {
        ps.n += 1;
        if (ps.n >= PIN_TRIES) { ps.n = 0; ps.ov = 0; ps.until = Date.now() + PIN_LOCK_MIN * 60000; }
        pinSave(ps);
      } else if (!(res && res.error) && ps.n) pinSave({ n: 0, until: 0 });
      if (res && res.error) { buf = ''; draw(res.error); }
      else ov.remove();
    });
  };
  draw();
  document.body.appendChild(ov);
}

async function submit(pin) {
  const k = JOB.kind;
  const args = { p_pin: pin, p_occurrence: JOB.occ.id };
  if (k === 'count') {
    args.p_counts = Object.entries(JOB.values).map(([item_id, qty]) => ({ item_id, qty }));
  } else if (k === 'incident') {
    args.p_what = JOB.what; args.p_severity = JOB.sev;
    if (JOB.photos.incident) args.p_photo = JOB.photos.incident;
  } else if (k === 'temperature') {
    args.p_readings = [
      ...Object.entries(JOB.values).map(([unit_id, value]) => ({ unit_id, value })),
      ...Object.entries(JOB.skips).map(([unit_id, reason]) => ({ unit_id, skipped: true, reason }))
    ];
  } else {
    args.p_steps = JOB.items.map(x => JOB.ticked.has(x.id)
      ? { step_id: x.id, done: true, photo: JOB.photos[x.id] || null,
          at: JOB.tickAt[x.id] || null, reason: JOB.alts[x.id] || null,
          by: JOB.tickBy[x.id] || JOB.lineBy[x.id] ||
              ((JOB.helpers || []).length === 1 ? JOB.helpers[0].id : null) }
      : { step_id: x.id, done: false });
    const isUnit = id => (JOB.units || []).some(u => u.id === id);
    const isNum  = id => (JOB.counts || []).some(u => u.id === id);
    if ((JOB.units || []).length) args.p_readings = [
      ...Object.entries(JOB.values).filter(([id]) => isUnit(id))
        .map(([unit_id, value]) => ({ unit_id, value, at: JOB.readAt[unit_id] || null })),
      ...Object.entries(JOB.skips).filter(([id]) => isUnit(id))
        .map(([unit_id, reason]) => ({ unit_id, skipped: true, reason, at: JOB.readAt[unit_id] || null }))
    ];
    if ((JOB.counts || []).length) args.p_counts = Object.entries(JOB.values)
      .filter(([id]) => isNum(id)).map(([item_id, qty]) => ({ item_id, qty }));
  }
  // when it ACTUALLY happened. Survives a late sync — the server keeps
  // both this and its own arrival time.
  args.p_recorded_at = serverNow().toISOString();

  // every photo must be uploaded before the record is signed — a record
  // must never point at a photo that isn't there
  const notUp = (JOB.pendingPhotos || []).filter(p => !p.up);
  if (notUp.length && navigator.onLine) {
    toast('Sending photos…');
    for (const p of notUp) await uploadPhoto(JOB.occ.id, p, 2);
    toast('');
  }
  if (!navigator.onLine || (JOB.pendingPhotos || []).some(p => !p.up)) {
    await queueSubmission(args, (JOB.pendingPhotos || []).filter(p => !p.up), null, Object.values(JOB.tg || {}));
    delete PHOTO_MEM[JOB.occ.id];
    markDoneLocally();
    closeSheet();
    celebrate({ signed_by: 'Saved on this iPad', was_late: false }, false, true);
    return {};
  }

  let data, error;
  try {
    ({ data, error } = await db.rpc('submit_check', args));
  } catch (e) { error = e; }

  // a network failure is not a refusal — hold it rather than lose it
  if (error && (!navigator.onLine || /fetch|network|failed/i.test(error.message || ''))) {
    await queueSubmission(args, (JOB.pendingPhotos || []).filter(p => !p.up), null, Object.values(JOB.tg || {}));
    delete PHOTO_MEM[JOB.occ.id];
    markDoneLocally();
    closeSheet();
    celebrate({ signed_by: 'Saved on this iPad', was_late: false }, false, true);
    return {};
  }
  if (error) return { error: error.message };
  if (!data.ok) {
    if (/already/i.test(data.error)) {
      await load();
      closeSheet();
      toast('Someone else already signed that one off');
      setTimeout(() => toast(''), 3500);
      return {};
    }
    return { error: data.error };
  }

  const o = STATE.occ.find(x => x.id === JOB.occ.id);
  if (o) o.status = 'done';
  dropDraft(JOB.occ.id);
  if (!JOB.inline) render();

  delete PHOTO_MEM[JOB.occ.id];
  postTg(JOB.occ.id, Object.values(JOB.tg || {}));     // photos to Telegram, in the background
  if (data.failures && data.failures.length) { JOB.hold = true; corrective(data.failures, 0, data); return; }
  closeSheet(); celebrate(data);
}

// red strip across the top of an open task once its "done by" has passed
function lateBar(o) {
  if (!o || o.preview || o.status !== 'pending' || !o.due_at) return '';
  const m = Math.floor((Date.now() - new Date(o.due_at)) / 60000);
  if (m < 0) return '';
  const age = m >= 60 ? Math.floor(m / 60) + 'h ' + (m % 60) + 'm late' : m < 1 ? 'Late' : m + ' min late';
  return `<div class="latebar">${age} — was due ${hhmm(o.due_at)}</div>`;
}

/* --------------------------------------------------- corrective action */

/* What is kept in each place — offered when food has to be binned. */
const CONTENTS = [
  [/salad/i,      ['Baby spinach', 'Supergreens', 'Iceberg lettuce']],
  [/bain marie/i, ['Greek yoghurt 4', 'Zaha 4', 'Mango 6', 'Chilli 5', 'Herb 9', 'Hummus', 'Guac',
                   'Red cabbage slaw', 'Cucumber + tomato', 'Grated cheese', 'Broccoli', 'Chickpea chaat',
                   'Beets', 'Spicy corn', 'Pickled red onions', 'Kalamata olives']],
  // bottled and canned drinks are fine warm and can be re-cooled — only these two are binned
  [/drink/i,      ['Mango lassi', 'Lychee green tea'], 'Bottled and canned drinks are fine — they can be cooled again. Only the lassi and the lychee green tea get binned.']
];

function corrective(fails, i, sub) {
  const f = fails[i];
  const unit    = (JOB ? [...(JOB.items || []), ...(JOB.units || [])] : []).find(x => x.name === f.unit) || {};
  const store   = /storage|chiller|freez|fridge|ambient|cold holding|bain marie/i.test((unit.basis || '') + ' ' + (f.unit || ''));
  const cooking = /cooking|calibrat|probe|core/i.test(unit.basis || f.unit || '');
  const cooling = /cooling/i.test(unit.basis || '');
  const fz      = /freez/i.test((unit.basis || '') + ' ' + (f.unit || ''));
  const cold    = f.limit_kind === 'min';
  const place   = (f.unit || '').toLowerCase();
  const kept    = store ? (CONTENTS.find(([re]) => re.test(f.unit || '')) || []) : [];
  const items   = kept[1] || [];
  const onlyNote = kept[2] || '';   // set = only the listed items can be binned, never "all of it"
  const BIN     = 'bin';

  // tap-only answers; binning always needs a manager or lead guide
  const ACTS = cooling ? []
    : store ? [/chiller/i.test(f.unit || '') ? `Moved the food to another ${fz ? 'freezer' : 'fridge'}`
                                             : fz ? 'Moved the food to another freezer'
                                                  : 'Moved the food to the chiller downstairs',
               'Door was left open — I closed it', 'Called the engineer']
    : ['Reheated it', 'Moved it to another unit', 'Called the engineer'];

  let step = cooking ? 'food' : 'act';
  let food = cooking ? '' : (store ? `Everything in the ${place}` : f.unit);
  let act = '', other = false, binAll = false, binned = [];

  const head = () => `
    <div class="alert">
      <div class="alertt">${esc(f.unit)} is too ${cold ? 'cold' : 'warm'} — ${f.value}°C</div>
      <div class="alerts">It must be ${f.limit}°C or ${cold ? 'above' : 'below'}.${
        fails.length > 1 ? ` · ${i + 1} of ${fails.length}` : ''}</div>
    </div>`;

  const draw = () => {
    let body = '', foot = '';

    if (step === 'food') {
      body = `<p class="cq">Which food was it?</p>
        <input class="inp big" id="foodtx" placeholder="e.g. lamb kofte" value="${esc(food)}">`;
      foot = `<button class="signbtn ${food.trim() ? '' : 'off'}" id="next">Next</button>`;
    }

    if (step === 'act') {
      body = `<p class="cq">What did you do?</p>
        <div class="bigopts">
          ${ACTS.map(x => `<button class="bigopt ${act === x ? 'on' : ''}" data-a="${esc(x)}">${esc(x)}</button>`).join('')}
          <button class="bigopt bin" data-a="${BIN}">It needs binning
            <small>A manager or lead guide must do this</small></button>
          <button class="bigopt quiet ${other ? 'on' : ''}" data-other="1">Something else</button>
        </div>
        ${other ? `<input class="inp big" id="acttx" placeholder="What did you do?" value="${esc(act)}">` : ''}`;
      foot = other ? `<button class="signbtn ${act.trim() ? '' : 'off'}" id="next">Next</button>` : '';
    }

    if (step === 'bin') {
      body = `<p class="cq">What's being binned?</p>
        ${onlyNote ? `<p class="cnote">${esc(onlyNote)}</p>` : `<div class="bigopts">
          <button class="bigopt ${binAll ? 'on' : ''}" data-all="1">${binAll ? '✓ ' : ''}All of it</button>
        </div>`}
        ${items.length ? `<p class="cnote">${onlyNote ? 'Tap each one being binned' : 'Or tap each one being binned'}</p>
          <div class="tiles">${items.map(x =>
            `<button class="tile ${binned.includes(x) ? 'on' : ''}" data-it="${esc(x)}">${
              binned.includes(x) ? '✓ ' : ''}${esc(x)}</button>`).join('')}</div>` : ''}`;
      foot = `<button class="signbtn ${binAll || binned.length ? '' : 'off'}" id="next">${
        binAll || binned.length ? 'Next' : 'Tap what is being binned'}</button>`;
    }

    if (step === 'check') {
      const isBin = act === BIN;
      const what = isBin
        ? (binned.length ? 'Binned: ' + binned.join(', ') : store ? 'Binned everything in it' : 'Binned it')
        : act;
      const recheck = store || !isBin;
      body = `<p class="cq">Check and save</p>
        <div class="sumcard">
          ${cooking || (!store && food !== f.unit) ? `<div><span>Food</span><b>${esc(food)}</b></div>` : ''}
          <div><span>What happened</span><b>${esc(what)}</b></div>
          <div><span>Next</span><b>${recheck
            ? 'Re-check in 30 minutes — it will show at the top of the board'
            : 'Nothing more to do'}</b></div>
        </div>
        <button class="backbtn" id="back">← Change my answer</button>`;
      foot = `<button class="signbtn ${isBin ? 'mgr' : ''}" id="save">${isBin
        ? 'Manager or lead guide — sign with your PIN' : 'Save with your PIN'}</button>`;
    }

    panel().innerHTML = head() + `<div class="pbody">${body}</div>` + (foot ? `<div class="pfoot">${foot}</div>` : '');

    const q = s => panel().querySelector(s);
    panel().querySelectorAll('[data-a]').forEach(b => b.onclick = () => {
      act = b.dataset.a; other = false; binAll = false; binned = [];
      step = act === BIN ? (store ? 'bin' : 'check') : 'check'; draw(); });
    const ob = q('[data-other]');
    if (ob) ob.onclick = () => { other = true; act = ''; draw(); q('#acttx').focus(); };
    const all = q('[data-all]');
    if (all) all.onclick = () => { binAll = true; binned = []; draw(); };
    panel().querySelectorAll('[data-it]').forEach(b => b.onclick = () => {
      const x = b.dataset.it;
      binAll = false;
      binned = binned.includes(x) ? binned.filter(y => y !== x) : [...binned, x];
      if (!onlyNote && binned.length === items.length) { binAll = true; binned = []; }   // every one = all of it
      draw(); });

    // typing must not redraw — that would steal the keyboard on every key
    const nx = q('#next');
    const live = (id, set, ok) => { const el = q(id); if (el) el.oninput = e => {
      set(e.target.value); nx.classList.toggle('off', !ok()); }; };
    live('#foodtx', v => food = v, () => food.trim());
    live('#acttx',  v => act = v,  () => act.trim());
    if (nx) nx.onclick = () => {
      if (step === 'food') { if (food.trim()) { step = 'act'; draw(); } return; }
      if (step === 'act')  { if (act.trim()) { step = 'check'; draw(); } return; }
      if (step === 'bin')  { if (binAll || binned.length) { step = 'check'; draw(); } }
    };
    const bk = q('#back');
    if (bk) bk.onclick = () => { step = 'act'; draw(); };
    const sv = q('#save');
    if (sv) sv.onclick = save;
  };

  const save = () => {
    const isBin = act === BIN;
    const action = isBin ? (store ? 'Binned the food' : 'Binned it') : act.trim();
    const qty = isBin ? (binned.length ? binned.join(', ') : 'All of it')
              : store ? 'Everything in it' : 'not stated';
    askPin(async pin => {
      const { data, error } = await db.rpc('submit_corrective', {
        p_pin: pin, p_reading: f.reading_id, p_food: food.trim(),
        p_quantity: qty, p_action: action, p_started_at: null
      });
      if (error) return { error: error.message };
      if (!data.ok) return { error: data.error };
      if (i + 1 < fails.length) { corrective(fails, i + 1, sub); return; }
      closeSheet(); celebrate(sub, true);
    }, isBin ? 'Manager or lead guide only' : null);
  };

  draw();
}

/* ------------------------------------------------------------ finishing */

function celebrate(sub, hadFailure, offline) {
  // every caller has just closed the task, so LAST_JOB is the one signed.
  // (JOB may already be the NEXT task, opened on the left by the redraw.)
  const J = LAST_JOB || JOB;
  const st = STATE.stations.find(x => x.id === (J ? J.occ.station_id : null))
          || STATE.stations[0];
  const name = J ? J.occ.checks.name : '';
  const now = serverNow();
  const mine = STATE.occ.filter(o => st && o.station_id === st.id);
  const doneN = mine.filter(o => o.status === 'done').length;
  const next = mine.filter(o => o.status === 'pending')
    .sort((a, b) => ((a.due_at || '9') < (b.due_at || '9') ? -1 : 1))[0];

  const ov = document.createElement('div');
  ov.className = 'ov';
  ov.innerHTML = `<div class="donebox doneb">
    <div class="tickc ${offline ? 'offl' : hadFailure ? 'warn' : ''}">
      <svg viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg></div>
    <h2 style="font-size:23px">${offline ? 'Saved on this iPad' : esc(name)}</h2>
    <p>${offline
        ? 'No connection. It will send itself when the wifi is back, and the record will show '
          + hhmm(now.toISOString()) + ' — the time you did it.'
        : 'Signed by ' + esc(sub.signed_by) + ' at ' + hhmm(now.toISOString())
          + (sub.was_late ? ' · ' + sub.minutes_late + ' min late' : '')}</p>
    ${sub.steps_missed ? `<p class="warnline">${sub.steps_done} of ${sub.steps_total} done —
        the rest recorded as not done. A manager has been told.</p>` : ''}
    ${hadFailure ? '<p class="warnline">Recorded as a failure. A manager has been alerted.</p>' : ''}
    ${st ? `<p style="font-size:13px;font-weight:500;color:var(--pass);margin-top:6px">
        ${doneN} of ${mine.length} done on ${esc(st.name)}</p>` : ''}
    ${next ? `<div class="donen">
        <div class="donelab">Due next</div>
        <button class="row2 now" id="gonext" style="margin:0">
          <span class="t2">${next.due_at ? hhmm(next.due_at) : '—'}</span>
          <span class="n2">${esc(next.checks.name)}</span>
          <span class="go2">Start</span></button>
        <div class="doneor">or go back to the board</div>
      </div>` : `<div class="donen"><div class="donelab">Nothing left on this side</div></div>`}
  </div>`;
  document.body.appendChild(ov);
  const go = ov.querySelector('#gonext');
  if (go) go.onclick = () => {
    ov.remove();
    if (STATE.solo) { STATE.focusId = next.id; render(); } else openCheck(next);
  };
  ov.onclick = e => { if (e.target === ov) ov.remove(); };
  setTimeout(() => { if (document.body.contains(ov)) ov.remove(); }, 9000);
}

function markDoneLocally() {
  const o = STATE.occ.find(x => x.id === JOB.occ.id);
  if (o) o.status = 'done';
  dropDraft(JOB.occ.id);
  if (!JOB.inline) render();
}

function closeSheet() {
  LAST_JOB = JOB; sheet().classList.remove('open'); JOB = null;
  if (STATE.solo) render();
}
function toast(t) {
  let el = $('toast');
  if (!t) { el && el.remove(); return; }
  if (!el) { el = document.createElement('div'); el.id = 'toast'; el.className = 'toast'; document.body.appendChild(el); }
  el.textContent = t;
}

const swb = $('switchbtn');
if (swb) swb.onclick = () => { if (ROLE === LEAD_ROLE) exitLead(); else setRole(null); };

sheet().onclick = e => { if (e.target.id === 'sheet') closeSheet(); };

/* The iPad stays on all day, so the board has to refresh itself.
   Three ways, because a wall-mounted screen nobody touches must not
   quietly show yesterday:
     - the clock reruns every 30s
     - the data reloads every 2 min, and immediately if the date changed
     - a live subscription reacts to anything signed off elsewhere     */
/* The clock ticks on its own. render() is skipped while a check is open,
   and a frozen clock on a wall screen is worse than none. */
function drawClock() {
  const c = $('bigclock');
  if (c) c.textContent = hhmm(serverNow().toISOString());
}
setInterval(drawClock, 5000);

let SEEN_DAY = todayLondon();

setInterval(() => {
  if (VIEWING && Date.now() > REVERT_AT && !busy()) return backHome();
  if (VIEWING && !busy()) render();   // keep the countdown honest
  if (busy()) return;                 // never yank the screen out from under someone
  if (todayLondon() !== SEEN_DAY) { SEEN_DAY = todayLondon(); load(); return; }
  render();
}, 30000);

setInterval(() => { if (!busy()) load(); }, 120000);

db.channel('board')
  .on('postgres_changes', { event: '*', schema: 'public', table: 'occurrences' },
      () => { if (!busy()) load(); })
  .subscribe();

load();


/* ---- testing only ---- */
/* Testing only: put any task on today's board now — the Monday safety
   check on a Tuesday, Closing at 3pm. Gone once the site has a go-live date. */
const testBtn = $('testbtn');
if (testBtn) testBtn.onclick = async () => {
  const { data: list } = await db.from('checks').select('id,name,kind,station_id')
    .in('station_id', STATE.stations.map(s => s.id)).is('archived_at', null)
    .not('kind', 'in', '(reminder,incident)').order('name');
  const ov = document.createElement('div');
  ov.className = 'ov';
  ov.innerHTML = `<div class="pad">
      <div class="padh"><div class="padname">Test a task</div>
        <div class="padlim">It goes on today's board now, open and due in an hour.</div></div>
      <div class="reasons" style="max-height:52vh;overflow-y:auto">${(list || []).map(c =>
        `<button class="opt big" data-tc="${c.id}">${esc(c.name)}</button>`).join('') || '<p>No tasks found.</p>'}</div>
      <button class="padcancel">Cancel</button></div>`;
  ov.querySelectorAll('[data-tc]').forEach(b => b.onclick = async () => {
    ov.remove();
    toast('Adding…');
    const { data, error } = await db.rpc('test_add_task', { p_check: b.dataset.tc });
    toast('');
    if (error) return alert(error.message);
    if (!data.ok) return alert(data.error);
    await load();
    toast(data.name + ' is on the board');
    setTimeout(() => toast(''), 2500);
  });
  ov.querySelector('.padcancel').onclick = () => ov.remove();
  document.body.appendChild(ov);
};

const resetBtn = $('resetbtn');
if (resetBtn) resetBtn.onclick = async () => {
  if (!confirm('Put today\'s missions back to the start and delete today\'s test records?')) return;
  toast('Resetting…');
  const { data, error } = await db.rpc('reset_today');
  toast('');
  if (error) return alert(error.message);
  if (!data.ok) return alert(data.error);
  await load();
  toast(`Reset — ${data.missions_reopened} missions reopened`);
  setTimeout(() => toast(''), 2500);
};


/* ------------------------------------------------------------- counts */

function drawCount(it) {
  const q = JOB.values[it.id];
  const has = q !== undefined;
  const low = has && it.reorder_level != null && q < it.reorder_level;
  const judged = it.reorder_level != null;
  return itemRow(it, 'count', has ? (!judged ? 'given' : low ? 'fail' : 'pass') : '',
    has ? halves(q) + (it.unit_label === 'g' ? ' g' : '') : 'tap',
    it.reorder_level != null
      ? 'order below ' + it.reorder_level + (it.unit_label ? ' ' + esc(it.unit_label) : '')
      : (it.unit_label && it.unit_label !== 'g' ? esc(it.unit_label) : ''));
}

/* 1½ rather than 1.5 — it is how a half-full box is said out loud */
function halves(q) {
  if (q == null || isNaN(q)) return '';
  const w = Math.floor(q);
  return q - w === 0.5 ? (w ? w : '') + '½' : String(q);
}

function countPad(itemId) {
  const it = (JOB.counts || []).find(x => x.id === itemId) || JOB.items.find(x => x.id === itemId);
  const grams = it.unit_label === 'g';
  // a container count can be half — a half-full box matters to the makers
  // wastage is whole pieces (kofte, falafel) or grams — never halves
  const waste = it.group_name === 'Wastage';
  const canHalf = !grams && !waste && it.reorder_level == null;
  let buf = '', half = false;
  const ov = document.createElement('div');
  ov.className = 'ov';
  const draw = () => {
    const q = (buf === '' ? 0 : parseInt(buf, 10)) + (half ? 0.5 : 0);
    const has = buf !== '' || half;
    const low = has && it.reorder_level != null && q < it.reorder_level;
    ov.innerHTML = `<div class="pad">
      <div class="padh">
        <div class="padname">${esc(it.name)}</div>
        <div class="padlim">${it.reorder_level != null
          ? 'Re-order below ' + it.reorder_level + (it.unit_label ? ' ' + esc(it.unit_label) : '')
          : grams ? 'Weight thrown away — nothing? Enter 0'
          : waste ? 'How many thrown away — nothing? Enter 0'
          : canHalf ? 'How many ' + esc(it.unit_label || '') + ' left? Halves are fine'
          : 'How many on the shelf?'}</div>
        <div class="padnum">${has ? esc(halves(q)) : '—'}${grams ? '<small>g</small>' : ''}</div>
        ${has && it.reorder_level != null ? `<div class="verdict ${low ? 'fail' : 'pass'}">${low ? 'Running low — add to the order' : 'Enough in stock'}</div>` : ''}
      </div>
      <div class="keys">
        ${'123456789'.split('').map(n => `<button class="key" data-k="${n}">${n}</button>`).join('')}
        ${canHalf ? `<button class="key ${half ? 'on' : ''}" data-k="half">½</button>` : `<button class="key" data-k="del">⌫</button>`}
        <button class="key" data-k="0">0</button>
        <button class="key save ${has ? '' : 'off'}" data-k="ok" ${has ? '' : 'disabled'}>Save</button>
      </div>
      ${canHalf ? `<button class="padcancel" data-k="del">⌫ Clear</button>` : ''}
      <button class="padcancel">Cancel</button></div>`;
    ov.querySelectorAll('[data-k]').forEach(b => b.onclick = () => {
      const kk = b.dataset.k;
      if (kk === 'del') { if (canHalf) { buf = ''; half = false; } else buf = buf.slice(0, -1); }
      else if (kk === 'half') half = !half;
      else if (kk === 'ok') {
        JOB.values[itemId] = q;
        JOB.readAt[itemId] = serverNow().toISOString();
        saveDraft(); ov.remove(); drawJob(); return;
      }
      else buf += kk;
      draw();
    });
    ov.querySelectorAll('.padcancel:not([data-k])').forEach(b => b.onclick = () => ov.remove());
  };
  draw();
  document.body.appendChild(ov);
}

/* ---------------------------------------------------------- incidents */

function drawIncident() {
  const o = JOB.occ;
  JOB.sev = JOB.sev || 'low';
  JOB.what = JOB.what || '';
  const ready = JOB.what.trim().length > 3;
  panel().innerHTML = `
    <div class="phead">
      <button class="pback">← Back</button>
      <div class="ptitle">${esc(o.checks.name)}</div>
      <p class="pmeta">Reported whenever it happens · never overdue</p>
    </div>
    ${o.checks.intro ? `<div class="pintro">${esc(o.checks.intro)}</div>` : ''}
    <div class="pbody">
      <div class="ask"><span class="asklab">How serious is it?</span>
        <div class="opts">
          ${[['low','Minor'],['medium','Needs attention'],['high','Urgent']].map(([v, l]) =>
            `<button class="opt ${JOB.sev === v ? 'on' : ''}" data-sev="${v}">${l}</button>`).join('')}
        </div>
      </div>
      <div class="ask"><span class="asklab">What happened?</span>
        <textarea class="inp ta" id="what" placeholder="Say it plainly — what, where, and anything you did about it">${esc(JOB.what)}</textarea>
      </div>
      <div class="ask"><span class="asklab">Photo</span>
        ${JOB.photos.incident
          ? `<div class="shotrow">Photo attached ✓</div>`
          : `<button class="needphoto" data-photo="incident">Take photo</button>`}
      </div>
    </div>
    <div class="pfoot">
      <button class="signbtn ${ready ? '' : 'off'}" ${ready ? '' : 'disabled'}>
        ${ready ? 'Report it with your PIN' : 'Describe what happened'}
      </button>
    </div>`;
  panel().querySelector('.pback').onclick = closeSheet;
  panel().querySelectorAll('[data-sev]').forEach(b => b.onclick = () => { JOB.sev = b.dataset.sev; drawIncident(); });
  panel().querySelector('#what').oninput = e => {
    JOB.what = e.target.value;
    const btn = panel().querySelector('.signbtn');
    const ok = JOB.what.trim().length > 3;
    btn.classList.toggle('off', !ok); btn.disabled = !ok;
    btn.textContent = ok ? 'Report it with your PIN' : 'Describe what happened';
    if (ok) btn.onclick = () => askPin();
  };
  panel().querySelectorAll('[data-photo]').forEach(b => b.onclick = () => takePhoto('incident'));
  const sgn = panel().querySelector('.signbtn:not(.off)');
  if (sgn) sgn.onclick = () => askPin();
}

/* ================================================================
   OFFLINE
   The wall iPad must keep working with no signal. Three parts:
     - a service worker so the app opens at all
     - a queue in IndexedDB so a signed record is never lost
     - a stamped time, so a record that syncs late still says when it
       actually happened
   ================================================================ */

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

const IDB = (() => {
  let dbp;
  const open = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open('missions', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('queue')) d.createObjectStore('queue', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('board')) d.createObjectStore('board', { keyPath: 'k' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
  const tx = async (store, mode, fn) => {
    const d = await open();
    return new Promise((res, rej) => {
      const t = d.transaction(store, mode);
      const s = t.objectStore(store);
      const out = fn(s);
      t.oncomplete = () => res(out.result !== undefined ? out.result : out);
      t.onerror = () => rej(t.error);
    });
  };
  return {
    put:  (store, v) => tx(store, 'readwrite', s => s.put(v)),
    all:  (store)    => tx(store, 'readonly',  s => s.getAll()),
    del:  (store, k) => tx(store, 'readwrite', s => s.delete(k)),
    get:  (store, k) => tx(store, 'readonly',  s => s.get(k))
  };
})();

let ONLINE = navigator.onLine;
let QUEUED = 0;

async function refreshQueueBadge() {
  try {
    const q = await IDB.all('queue');
    QUEUED = q.length;
  } catch { QUEUED = 0; }
  const el = $('netstate');
  if (!el) return;
  if (!ONLINE) {
    el.hidden = false;
    el.className = 'netstate off';
    el.textContent = QUEUED
      ? `No connection — ${QUEUED} saved on this iPad, will send when back online`
      : 'No connection — checks will be saved here and sent when back online';
  } else if (QUEUED) {
    el.hidden = false;
    el.className = 'netstate sync';
    el.textContent = `Sending ${QUEUED} saved ${QUEUED === 1 ? 'check' : 'checks'}…`;
  } else {
    el.hidden = true;
  }
}

window.addEventListener('online',  () => { ONLINE = true;  refreshQueueBadge(); flushQueue(); load(); });
window.addEventListener('offline', () => { ONLINE = false; refreshQueueBadge(); });

/* a submission that could not reach the server, kept until it can */
/* Photos to Telegram. The managers' chat gets each photo from a signed
   task — uploaded to a public bucket under a random name, then posted by
   the server (which holds the bot token). Never blocks the iPad: if it
   fails, the record is still saved and the photo is still in evidence. */
async function postTg(occ, list) {
  if (!occ || !list || !list.length) return;
  try {
    for (const x of list) {
      if (x.up) continue;
      const { error } = await db.storage.from('tg-photos').upload(x.path, x.blob, { contentType: 'image/jpeg' });
      if (error && !/exists/i.test(error.message)) return;
      x.up = true;
    }
    await db.rpc('post_photos', { p_occurrence: occ,
      p_photos: list.map(x => ({ step_id: x.stepId, path: x.path })) });
  } catch (e) { console.warn('photo to Telegram failed', e); }
}

/* Once a day: delete Telegram copies over 30 days old (they're in the
   Telegram chat by then). The server only allows deleting old ones. */
async function cleanTg() {
  const today = todayLondon();
  try { if (localStorage.getItem('missions_tg_clean') === today) return; } catch {}
  if (!navigator.onLine) return;
  try {
    const { data: due, error } = await db.rpc('tg_photos_due');
    if (error || !Array.isArray(due)) return;
    if (due.length) {
      const { error: e2 } = await db.storage.from('tg-photos').remove(due);
      if (e2) return;
      await db.rpc('tg_photos_cleared', { p_paths: due });
    }
    try { localStorage.setItem('missions_tg_clean', today); } catch {}
  } catch {}
}
setTimeout(cleanTg, 60000);
setInterval(cleanTg, 3 * 3600000);

async function queueSubmission(args, photoBlobs, rpc, tg) {
  const id = 'q' + Date.now() + Math.random().toString(16).slice(2);
  await IDB.put('queue', { id, args, photoBlobs: photoBlobs || [], at: Date.now(),
                           rpc: rpc || 'submit_check', tg: tg || [] });
  await refreshQueueBadge();
  return id;
}

async function flushQueue() {
  if (!navigator.onLine) return;
  let items = [];
  try { items = await IDB.all('queue'); } catch { return; }
  for (const it of items) {
    try {
      const args = { ...it.args };
      // photos were held as blobs; upload them now and swap in the paths
      for (const ph of it.photoBlobs || []) {
        const { error } = await db.storage.from('evidence')
          .upload(ph.path, ph.blob, { contentType: 'image/jpeg' });
        if (error && !/exists/i.test(error.message)) throw error;
        if (ph.thumbBlob) {
          const t = await db.storage.from('evidence')
            .upload(ph.thumbPath, ph.thumbBlob, { contentType: 'image/jpeg' });
          if (t.error && !/exists/i.test(t.error.message)) throw t.error;
        }
        if (ph.stepId === 'incident') args.p_photo = ph.path;
        else if (args.p_steps) {
          const st = args.p_steps.find(s => s.step_id === ph.stepId);
          if (st) st.photo = ph.path;
        }
      }
      const { data, error } = await db.rpc(it.rpc || 'submit_check', args);
      if (error) throw error;
      // a rejection from the server is final — keeping it would retry forever
      await IDB.del('queue', it.id);
      if (data && data.ok === false) console.warn('queued item refused:', data.error);
      else if ((it.tg || []).length) postTg(args.p_occurrence, it.tg);
    } catch (e) {
      break;   // still unreachable; leave the rest for next time
    }
  }
  await refreshQueueBadge();
  if (navigator.onLine) load();
}

setInterval(flushQueue, 30000);
setInterval(pingDevice, 180000);     // every 3 min: last seen, clock, revocation
pingDevice();
refreshQueueBadge();
flushQueue();
