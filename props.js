// The Props tab: the player engine's simulated box scores for one upcoming game (ncaa_sim.player.predict
// writes data/<season>/props/<espn id>.json), as per-player distributions and a same-game combination
// checker. Every array in a game file holds one value per simulation, all aligned by simulation, so any
// set of legs can be counted jointly: the joint rate against the product of the single-leg rates is the
// covariance the simulator builds in (a quarterback's yards with his receivers', a running back's
// carries with his team's lead, and so on).
//
// The numbers are the simulator's alone. It is not in any blend, it trails the other models on held-out
// games, and in 2026 its team tendency inputs are stale (see the note on the tab). Use it for the shape
// of the joint distribution rather than for prices.

const PROP_STATS = {
  pass_att: 'Pass attempts', comp: 'Completions', pass_yds: 'Passing yards', pass_tds: 'Passing TDs',
  ints: 'Interceptions', sacked: 'Times sacked', rush_att: 'Carries', rush_yds: 'Rushing yards',
  rush_tds: 'Rushing TDs', targets: 'Targets', rec: 'Receptions', rec_yds: 'Receiving yards',
  rec_tds: 'Receiving TDs', sacks: 'Sacks', fg_made: 'Field goals made', fg_att: 'Field goal attempts',
  xp_made: 'Extra points made',
};
// the columns of the player tables, per position group
const PROP_COLS = {
  QB: ['pass_yds', 'pass_tds', 'ints', 'comp', 'rush_yds'],
  RB: ['rush_yds', 'rush_att', 'rush_tds', 'rec', 'rec_yds'],
  WR: ['rec_yds', 'rec', 'targets', 'rec_tds'],
  TE: ['rec_yds', 'rec', 'targets', 'rec_tds'],
  DL: ['sacks'], LB: ['sacks'], DB: ['sacks'],
  K: ['fg_made', 'fg_att', 'xp_made'],
};
const PROP_OPS = { over: ['Over', (v, x) => v > x], under: ['Under', (v, x) => v < x],
  atleast: ['At least', (v, x) => v >= x], atmost: ['At most', (v, x) => v <= x] };

const propState = { gid: null, game: null, cache: new Map(), legs: [], open: null, loading: null };

function propDecode(e) {
  const bin = atob(e.b);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return e.t === 'u8' ? bytes : new Int16Array(bytes.buffer);
}

// one game file -> {n, home, away, scores, players: [{side, team, ...row, arr: {stat: typed array}}]}
function propPrepare(raw) {
  const home = propDecode(raw.scores.home), away = propDecode(raw.scores.away);
  const n = raw.n_sims;
  const margin = new Int16Array(n), total = new Int16Array(n);
  for (let i = 0; i < n; i++) { margin[i] = home[i] - away[i]; total[i] = home[i] + away[i]; }
  const players = [];
  for (const side of ['away', 'home']) {
    for (const p of raw.players[side] || []) {
      const arr = {};
      for (const [k, e] of Object.entries(p.stats)) arr[k] = propDecode(e);
      players.push({ ...p, side, team: raw[side], arr });
    }
  }
  return { ...raw, n, pts: { home, away }, margin, total, players };
}

function propQuantile(a, q) {
  const s = Array.from(a).sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}

function propMean(a) {
  let t = 0;
  for (let i = 0; i < a.length; i++) t += a[i];
  return t / a.length;
}

function americanOdds(p) {
  if (!(p > 0) || p >= 1) return p >= 1 ? '—' : 'n/a';
  return p >= 0.5 ? `${Math.round(-100 * p / (1 - p))}` : `+${Math.round(100 * (1 - p) / p)}`;
}

// ---------------------------------------------------------------- legs

// A leg is {kind, side?, player?, stat?, op?, line?}; legHits returns a Uint8Array of 0/1 per simulation.
function legHits(g, leg) {
  const out = new Uint8Array(g.n);
  const sign = leg.side === 'home' ? 1 : -1;
  if (leg.kind === 'win') {
    for (let i = 0; i < g.n; i++) out[i] = sign * g.margin[i] > 0 ? 1 : 0;
  } else if (leg.kind === 'spread') {           // the side covers its line: own margin + line > 0
    for (let i = 0; i < g.n; i++) out[i] = sign * g.margin[i] + leg.line > 0 ? 1 : 0;
  } else {
    const a = leg.kind === 'total' ? g.total : leg.kind === 'team_total' ? g.pts[leg.side]
      : g.players[leg.player].arr[leg.stat];
    const f = PROP_OPS[leg.op][1];
    for (let i = 0; i < g.n; i++) out[i] = f(a[i], leg.line) ? 1 : 0;
  }
  return out;
}

function legLabel(g, leg) {
  const team = leg.side ? g[leg.side] : '';
  const op = leg.op ? PROP_OPS[leg.op][0] : '';
  if (leg.kind === 'win') return `${team} to win`;
  if (leg.kind === 'spread') return `${team} ${leg.line > 0 ? '+' : ''}${leg.line}`;
  if (leg.kind === 'total') return `Game total ${op} ${leg.line}`;
  if (leg.kind === 'team_total') return `${team} points ${op} ${leg.line}`;
  const p = g.players[leg.player];
  return `${p.name} (${p.team}) ${PROP_STATS[leg.stat]} ${op} ${leg.line}`;
}

function propAddLeg(leg) {
  propState.legs.push(leg);
  propRenderLegs();
}

// ---------------------------------------------------------------- rendering

function propsShow() {
  const sec = $('props');
  if (!sec) return;
  const sim = state.playerSim;
  const games = sim && sim.games ? Object.entries(sim.games) : [];
  const files = new Set((sim && sim.props) || games.map(([gid]) => gid));
  const avail = games.filter(([gid]) => files.has(gid));
  if (!avail.length) {
    $('props-game').innerHTML = '';
    $('props-note').textContent = 'No player-engine simulations for this season. They are written for upcoming games only, by ncaa_sim.player.predict.';
    $('props-out').innerHTML = '';
    return;
  }
  avail.sort((a, b) => String(a[1].start).localeCompare(String(b[1].start)) || a[1].home.localeCompare(b[1].home));
  const cur = $('props-game').value;
  $('props-game').innerHTML = avail.map(([gid, s]) =>
    `<option value="${gid}">Wk ${s.week} · ${s.away} ${s.neutral ? 'vs' : 'at'} ${s.home}</option>`).join('');
  if (cur && avail.some(([gid]) => gid === cur)) $('props-game').value = cur;
  const meta = sim.meta || {};
  $('props-note').textContent = `${meta.note || ''} Updated ${meta.updated || '?'}. ` +
    'Each game is played 10,000 times; every number on this tab is counted from those simulations. ' +
    'Over and Under are strict (a push is not a hit). Fair odds carry no vig.';
  propLoad($('props-game').value);
}

async function propLoad(gid) {
  if (!gid) return;
  if (propState.gid !== gid) { propState.legs = []; propState.open = null; }
  propState.gid = gid;
  let g = propState.cache.get(`${state.season}/${gid}`);
  if (!g) {
    $('props-out').innerHTML = '<p class="note">Loading simulations…</p>';
    propState.loading = gid;
    try {
      g = propPrepare(await getJSON(`data/${state.season}/props/${gid}.json`));
    } catch (e) {
      $('props-out').innerHTML = `<p class="note">Couldn't load this game's simulations (${e.message}).</p>`;
      return;
    }
    propState.cache.set(`${state.season}/${gid}`, g);
    if (propState.loading !== gid) return;           // the reader picked another game meanwhile
  }
  propState.game = g;
  propRender();
}

function propRender() {
  const g = propState.game;
  const s = state.playerSim.games[propState.gid] || {};
  const sched = (state.schedule || []).find((x) => String(x.game_id) === propState.gid);
  const q = (a) => [0.1, 0.25, 0.5, 0.75, 0.9].map((x) => propQuantile(a, x));
  const pHome = s.win_home;
  const fav = s.margin_mean >= 0 ? g.home : g.away;
  const line = sched && sched.spread !== null && sched.spread !== undefined
    ? ` · Line: ${formatSpread(sched.home, sched.away, sched.spread)}${sched.over_under ? `, total ${sched.over_under}` : ''}` : '';
  const mq = q(g.margin), tq = q(g.total);
  let html = `<div id="props-head" class="price">
    <p class="headline">${g.away} ${g.neutral ? 'vs' : 'at'} ${g.home}</p>
    <p class="subline">Player engine, ${g.n.toLocaleString()} simulations: ${fav} by ${Math.abs(s.margin_mean).toFixed(1)},
      ${g.home} wins ${(100 * pHome).toFixed(1)}%, total ${s.total_mean.toFixed(1)}${line}</p>
    <table class="price-grid"><thead><tr><th></th><th>10%</th><th>25%</th><th>50%</th><th>75%</th><th>90%</th></tr></thead><tbody>
      <tr><td class="text">${g.home} margin</td>${mq.map((v) => `<td>${v > 0 ? '+' : ''}${v}</td>`).join('')}</tr>
      <tr><td class="text">Total points</td>${tq.map((v) => `<td>${v}</td>`).join('')}</tr>
      <tr><td class="text">${g.home} points</td>${q(g.pts.home).map((v) => `<td>${v}</td>`).join('')}</tr>
      <tr><td class="text">${g.away} points</td>${q(g.pts.away).map((v) => `<td>${v}</td>`).join('')}</tr>
    </tbody></table></div>`;
  html += `<div class="price"><h4>Same-game combination</h4>
    <div class="controls" id="props-builder">
      <select id="pl-kind" aria-label="Leg type">
        <option value="player">Player stat</option><option value="win">Team to win</option>
        <option value="spread">Team spread</option><option value="total">Game total</option>
        <option value="team_total">Team points</option>
      </select>
      <select id="pl-who" aria-label="Player or team"></select>
      <select id="pl-stat" aria-label="Stat"></select>
      <select id="pl-op" aria-label="Over or under">${Object.entries(PROP_OPS).map(([k, v]) => `<option value="${k}">${v[0]}</option>`).join('')}</select>
      <input id="pl-line" type="number" step="0.5" aria-label="Line" style="width:90px">
      <button id="pl-add" class="primary">Add leg</button>
      <button id="pl-clear" class="quiet">Clear</button>
    </div>
    <div id="props-legs"></div></div>`;
  for (const side of ['away', 'home']) {
    html += `<h4>${g[side]}</h4><div class="table-wrap"><table class="props-players"><thead><tr>
      <th class="text">Player</th><th class="text">Pos</th><th class="text">Simulated mean per game</th></tr></thead><tbody>`;
    g.players.forEach((p, i) => {
      if (p.side !== side) return;
      const cols = (PROP_COLS[p.group] || []).filter((k) => k in p.arr);
      const means = cols.map((k) => `${PROP_STATS[k]} <strong>${fmt.num(p.mean[k], k.endsWith('yds') ? 1 : 2)}</strong>`).join(' · ');
      html += `<tr class="props-row" data-i="${i}" style="cursor:pointer"><td class="text team">${p.name}</td>
        <td class="text">${p.slot}</td><td class="text">${means}</td></tr>`;
      if (propState.open === i) html += `<tr><td colspan="3" class="text">${propDeciles(p, i)}</td></tr>`;
    });
    html += '</tbody></table></div>';
  }
  $('props-out').innerHTML = html;
  $('pl-kind').addEventListener('change', propBuilderFill);
  $('pl-who').addEventListener('change', propBuilderFill);
  $('pl-stat').addEventListener('change', propDefaultLine);
  $('pl-add').addEventListener('click', propBuilderAdd);
  $('pl-clear').addEventListener('click', () => { propState.legs = []; propRenderLegs(); });
  $('props-out').querySelectorAll('.props-row').forEach((r) => r.addEventListener('click', () => {
    const i = Number(r.dataset.i);
    propState.open = propState.open === i ? null : i;
    propRender();
  }));
  $('props-out').querySelectorAll('[data-add]').forEach((b) => b.addEventListener('click', (e) => {
    e.stopPropagation();
    const [i, stat, op, line] = b.dataset.add.split('|');
    propAddLeg({ kind: 'player', player: Number(i), stat, op, line: Number(line) });
  }));
  propBuilderFill();
  propRenderLegs();
}

// a player's deciles for every stat he carries; the median's half-point line can be added as a leg
function propDeciles(p, i) {
  const qs = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];
  let h = `<table class="price-grid"><thead><tr><th></th><th>Mean</th>${qs.map((x) => `<th>${Math.round(100 * x)}%</th>`).join('')}<th></th></tr></thead><tbody>`;
  for (const [k, a] of Object.entries(p.arr)) {
    const med = propQuantile(a, 0.5);
    h += `<tr><td class="text">${PROP_STATS[k]}</td><td>${fmt.num(propMean(a), 2)}</td>` +
      qs.map((x) => `<td>${propQuantile(a, x)}</td>`).join('') +
      `<td><button class="quiet" data-add="${i}|${k}|over|${med + 0.5}" title="Add ${PROP_STATS[k]} over ${med + 0.5} as a leg">Over ${med + 0.5}</button>
        <button class="quiet" data-add="${i}|${k}|under|${med + 0.5}" title="Add ${PROP_STATS[k]} under ${med + 0.5} as a leg">Under ${med + 0.5}</button></td></tr>`;
  }
  return h + '</tbody></table>';
}

function propBuilderFill(ev) {
  const g = propState.game;
  const kind = $('pl-kind').value;
  const who = $('pl-who'), stat = $('pl-stat'), op = $('pl-op');
  if (!ev || ev.target.id === 'pl-kind') {
    if (kind === 'player') {
      who.innerHTML = g.players.map((p, i) => `<option value="${i}">${p.name} (${p.team}, ${p.slot})</option>`).join('');
    } else if (kind === 'total') {
      who.innerHTML = '<option value="">Both teams</option>';
    } else {
      who.innerHTML = ['away', 'home'].map((s) => `<option value="${s}">${g[s]}</option>`).join('');
    }
  }
  if (kind === 'player') {
    const p = g.players[Number(who.value)];
    const cur = stat.value;
    stat.innerHTML = Object.keys(p.arr).map((k) => `<option value="${k}">${PROP_STATS[k]}</option>`).join('');
    if (cur in p.arr) stat.value = cur;
  } else {
    stat.innerHTML = '';
  }
  stat.hidden = kind !== 'player';
  op.hidden = kind === 'win' || kind === 'spread';
  $('pl-line').hidden = kind === 'win';
  propDefaultLine();
}

// the default line: a half point off the simulated median (for a spread, the side's own median margin)
function propDefaultLine() {
  const g = propState.game;
  const kind = $('pl-kind').value;
  let a = null, sgn = 1;
  if (kind === 'player') a = g.players[Number($('pl-who').value)].arr[$('pl-stat').value];
  else if (kind === 'total') a = g.total;
  else if (kind === 'team_total') a = g.pts[$('pl-who').value];
  else if (kind === 'spread') { a = g.margin; sgn = $('pl-who').value === 'home' ? -1 : 1; }
  if (a) $('pl-line').value = kind === 'spread' ? sgn * propQuantile(a, 0.5) + 0.5 * Math.sign(sgn * propQuantile(a, 0.5) || 1) : propQuantile(a, 0.5) + 0.5;
}

function propBuilderAdd() {
  const kind = $('pl-kind').value;
  const line = Number($('pl-line').value);
  if (kind !== 'win' && !Number.isFinite(line)) return;
  const leg = { kind };
  if (kind === 'player') Object.assign(leg, { player: Number($('pl-who').value), stat: $('pl-stat').value, op: $('pl-op').value, line });
  else if (kind === 'win') leg.side = $('pl-who').value;
  else if (kind === 'spread') Object.assign(leg, { side: $('pl-who').value, line });
  else if (kind === 'total') Object.assign(leg, { op: $('pl-op').value, line });
  else Object.assign(leg, { side: $('pl-who').value, op: $('pl-op').value, line });
  propAddLeg(leg);
}

function propRenderLegs() {
  const g = propState.game;
  const box = $('props-legs');
  if (!box) return;
  if (!propState.legs.length) {
    box.innerHTML = '<p class="note">Add two or more legs to see how they move together. Click a player to see his deciles and add his lines from there.</p>';
    return;
  }
  const hits = propState.legs.map((l) => legHits(g, l));
  const rate = hits.map((h) => propMean(h));
  const all = new Uint8Array(g.n).fill(1);
  hits.forEach((h) => { for (let i = 0; i < g.n; i++) all[i] &= h[i]; });
  let joint = 0;
  for (let i = 0; i < g.n; i++) joint += all[i];
  const pj = joint / g.n;
  const pi = rate.reduce((a, b) => a * b, 1);
  let h = `<table class="price-grid"><thead><tr><th></th><th>Leg</th><th>Hit rate</th><th>Fair odds</th><th></th></tr></thead><tbody>`;
  propState.legs.forEach((l, k) => {
    h += `<tr><td>${k + 1}</td><td class="text">${legLabel(g, l)}</td><td>${(100 * rate[k]).toFixed(1)}%</td>
      <td>${americanOdds(rate[k])}</td><td><button class="quiet" data-drop="${k}" title="Remove this leg">✕</button></td></tr>`;
  });
  h += '</tbody></table>';
  if (propState.legs.length > 1) {
    const mult = pi > 0 ? pj / pi : NaN;
    h += `<p class="headline" style="margin-top:12px">All legs: ${(100 * pj).toFixed(2)}% · fair ${americanOdds(pj)}</p>
      <p class="subline">${joint.toLocaleString()} of ${g.n.toLocaleString()} simulations hit every leg. Priced as if independent:
      ${(100 * pi).toFixed(2)}% (${americanOdds(pi)}). Correlation multiplier <strong class="${mult > 1.02 ? 'pos' : mult < 0.98 ? 'neg' : ''}">${fmt.num(mult, 2)}×</strong>
      — above 1 the legs tend to hit together, below 1 they pull against each other.
      ${joint < 100 ? ' Fewer than 100 simulations hit every leg, so the joint rate is rough.' : ''}</p>`;
    if (propState.legs.length > 2) {
      // pairwise lifts: P(a and b) / (P(a) P(b))
      h += `<table class="price-grid"><thead><tr><th></th>${propState.legs.map((_, k) => `<th>${k + 1}</th>`).join('')}</tr></thead><tbody>`;
      for (let a = 0; a < hits.length; a++) {
        h += `<tr><td class="text">${a + 1}</td>`;
        for (let b = 0; b < hits.length; b++) {
          if (a === b) { h += '<td>—</td>'; continue; }
          let both = 0;
          for (let i = 0; i < g.n; i++) both += hits[a][i] & hits[b][i];
          const lift = rate[a] * rate[b] > 0 ? both / g.n / (rate[a] * rate[b]) : NaN;
          h += `<td class="${lift > 1.02 ? 'pos' : lift < 0.98 ? 'neg' : ''}">${fmt.num(lift, 2)}</td>`;
        }
        h += '</tr>';
      }
      h += '</tbody></table><p class="note">Pairwise multipliers: each pair\'s joint rate over the product of its two rates.</p>';
    }
  }
  box.innerHTML = h;
  box.querySelectorAll('[data-drop]').forEach((b) => b.addEventListener('click', () => {
    propState.legs.splice(Number(b.dataset.drop), 1);
    propRenderLegs();
  }));
}

document.addEventListener('DOMContentLoaded', () => {
  $('props-game')?.addEventListener('change', (e) => propLoad(e.target.value));
});
