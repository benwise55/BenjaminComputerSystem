// The Playoff tab: the season's playoff bracket played out many times over, one coin per game.
//
// Every game is priced by compositePrediction in app.js, the same composite the Predictions page's
// To win column shows, so a first-round fixture reads the same here as it does there. A first-round
// game is the schedule's own fixture, with its own conditions (the host at home, the visitor's
// trip). A later game is at a known bowl site between teams that are not known yet, so it is played
// on a neutral field with each side's hours to that site, which build_dashboard_data.build_bracket
// works out from game_script's trip model. Once a bracket game is on the schedule its conditions are
// used, and once it is played its result is.
//
// Each possible pairing is priced once - 66 or so for a 12-team bracket, most of them simulator runs
// of about 50ms - and then the bracket itself is drawn BRACKET_SIMS times from those chances, which
// is nearly free. The draws are independent across games: a team's strength is not re-drawn per
// bracket, so a team that is better than its rating is not more likely to win all of its games
// together. How much that correlation would move the title odds has not been measured.

const BRACKET_SIMS = 100000;
const BRACKET_WEEK = 16;          // build_dashboard_data.POSTSEASON_WEEK: the postseason blend and margin gain
const BRACKET_ROUNDS = { 1: 'First round', 2: 'Quarterfinals', 3: 'Semifinals', 4: 'National championship' };
let bracketToken = 0;             // a newer render (season change) abandons an older one mid-way

// A small seeded generator, so the same inputs give the same numbers on every load
function bracketRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// American odds for a chance, the price at which a bet on it breaks even
function fairOdds(p) {
  if (!(p > 0)) return '–';
  if (p >= 1) return '—';
  return p >= 0.5 ? `${Math.round(-100 * p / (1 - p))}` : `+${Math.round(100 * (1 - p) / p)}`;
}

// The schedule's game for a bracket slot: the recorded fixture for a first-round game, otherwise
// a postseason game between the two teams once it has been scheduled
function bracketFixture(game, x, y) {
  if (game.schedule_id) return state.schedule.find((g) => g.game_id === game.schedule_id) || null;
  return state.schedule.find((g) => g.week === BRACKET_WEEK
    && ((g.home === x && g.away === y) || (g.home === y && g.away === x))) || null;
}

// The chance that x beats y in this bracket game, as { p, margin } oriented to x, plus
// `final` with the score once the game has been played
function bracketPrice(game, x, y, byName) {
  const fx = bracketFixture(game, x, y);
  if (fx) {
    if (fx.completed && fx.home_points != null && fx.away_points != null) {
      const xHome = fx.home === x;
      const xPts = xHome ? fx.home_points : fx.away_points, yPts = xHome ? fx.away_points : fx.home_points;
      return { p: xPts > yPts ? 1 : 0, margin: xPts - yPts, final: `${xPts}–${yPts}` };
    }
    const script = scriptRun(fx.home, fx.away, fx.neutral, fx.week, scriptConditions(fx));
    const c = compositePrediction(byName[fx.home], byName[fx.away], fx.neutral ? 0 : 1, fx.week ?? BRACKET_WEEK, script);
    return fx.home === x ? { p: c.p, margin: c.margin } : { p: 1 - c.p, margin: -c.margin };
  }
  const trips = state.bracket.travel || {};
  const hours = [trips[x]?.[game.id], trips[y]?.[game.id]];
  const conditions = hours.every((h) => typeof h === 'number') ? { travel: hours } : undefined;
  const script = scriptRun(x, y, true, BRACKET_WEEK, conditions);
  const c = compositePrediction(byName[x], byName[y], 0, BRACKET_WEEK, script);
  return { p: c.p, margin: c.margin };
}

// One pass of the Monte Carlo. `picks` maps a game id to the team the reader has sent through; a
// picked game is decided by the pick, the rest by the priced chances. The generator is reseeded on
// every call, so the model's view and the picked view are drawn from the same stream.
function bracketSimulate(b, price, picks) {
  const rand = bracketRandom(20261206 + state.season);
  const appear = {}, wins = {}, finals = {};
  for (const g of b.games) { appear[g.id] = {}; wins[g.id] = {}; }
  const winner = {};
  const side = (s) => (s.seed ? b.seeds[s.seed - 1] : winner[s.winner]);
  const last = b.games[b.games.length - 1];
  for (let i = 0; i < BRACKET_SIMS; i++) {
    for (const g of b.games) {
      const x = side(g.a), y = side(g.b);
      const u = rand();                  // drawn for every game, picked or not, to keep the streams aligned
      const forced = picks[g.id];
      const w = forced === x || forced === y ? forced : (u < price[g.id][`${x}|${y}`].p ? x : y);
      winner[g.id] = w;
      appear[g.id][x] = (appear[g.id][x] || 0) + 1;
      appear[g.id][y] = (appear[g.id][y] || 0) + 1;
      wins[g.id][w] = (wins[g.id][w] || 0) + 1;
      if (g === last) {
        const key = `${x}|${y}`;
        finals[key] = finals[key] || { x, y, n: 0, xw: 0 };
        finals[key].n++;
        if (w === x) finals[key].xw++;
      }
    }
  }
  return { appear, wins, finals };
}

// ---------------------------------------------------------------- pick your bracket

let bracketCtx = null;            // the priced bracket of the season on screen
let bracketPicks = {};            // game id -> the team the reader sent through

const bracketPickKey = () => `cfb-bracket-picks-${bracketCtx.season}`;

// The two teams of a game as the picks (and the results) have it so far, null where not yet known
function bracketSides(g, picks) {
  const { b } = bracketCtx;
  const side = (s) => (s.seed ? b.seeds[s.seed - 1] : bracketWinner(bracketCtx.b.games.find((x) => x.id === s.winner), picks));
  return [side(g.a), side(g.b)];
}

// A game's winner: the real one once it is played, otherwise the reader's pick
function bracketWinner(g, picks) {
  const [x, y] = bracketSides(g, picks);
  if (!x || !y) return null;
  const pr = bracketCtx.price[g.id][`${x}|${y}`];
  if (pr.final) return pr.p === 1 ? x : y;
  return picks[g.id] === x || picks[g.id] === y ? picks[g.id] : null;
}

// Drop any pick that no longer has its team in the game (an earlier pick changed under it), and any
// pick on a game that has since been played
function bracketCleanPicks(picks) {
  const out = {};
  for (const g of bracketCtx.b.games) {
    const t = picks[g.id];
    if (!t) continue;
    const [x, y] = bracketSides(g, out);
    if ((t === x || t === y) && !bracketCtx.price[g.id][`${x}|${y}`].final) out[g.id] = t;
  }
  return out;
}

function bracketLoadPicks() {
  try { return bracketCleanPicks(JSON.parse(localStorage.getItem(bracketPickKey()) || '{}')); } catch (_) { return {}; }
}

function bracketSetPicks(picks) {
  bracketPicks = bracketCleanPicks(picks);
  try { localStorage.setItem(bracketPickKey(), JSON.stringify(bracketPicks)); } catch (_) { /* storage unavailable */ }
  bracketRenderPicks();
}

// The championship table (title odds given the picks, beside the model's own) and the pick sheet
function bracketRenderPicks() {
  const { b, price, byName, base } = bracketCtx;
  const picks = bracketPicks;
  const nPicked = Object.keys(picks).length;
  const sim = nPicked ? bracketSimulate(b, price, picks) : base;
  const last = b.games[b.games.length - 1];
  const rows = b.seeds.map((team, i) => ({
    seed: i + 1, team, title: (sim.wins[last.id][team] || 0) / BRACKET_SIMS,
    model: (base.wins[last.id][team] || 0) / BRACKET_SIMS,
  }));
  rows.forEach((r) => { r.change = r.title - r.model; });
  const columns = [
    { key: 'seed', label: 'Seed' },
    { key: 'team', label: 'Team', text: true, cls: 'team',
      render: (r) => `${miniLogo(byName[r.team])}${r.team}<span class="sub">${byName[r.team].conference ?? ''}</span>` },
    { key: 'title', label: nPicked ? 'Title, your picks' : 'Win title', pct: true, defaultSort: true },
    { key: 'odds', label: 'Fair odds', render: (r) => fairOdds(r.title),
      title: 'American odds at which a bet on the title breaks even. No margin added.' },
    ...(nPicked ? [
      { key: 'model', label: 'Before picks', pct: true },
      { key: 'change', label: 'Change', render: (r) => (Math.abs(r.change) < 0.0005 ? '0.0'
        : `<span class="${tone(r.change)}">${(r.change > 0 ? '+' : '') + (100 * r.change).toFixed(1)}</span>`) },
    ] : []),
  ];
  state.sort['playoff-champ'] = { key: 'title', dir: -1 };
  renderTable($('playoff-champ'), rows, columns, 'playoff-champ');
  $('playoff-champ-note').textContent = nPicked
    ? `The title chance of every team with your ${nPicked} pick${nPicked === 1 ? '' : 's'} below taken as results, against the model's own.`
    : 'The title chance of every team. Pick winners below and this table plays the rest of the bracket out from your picks.';

  // the pick sheet: every game in bracket order, by round
  const rounds = [...new Set(b.games.map((g) => g.round))].sort((p, q) => p - q);
  const label = Object.fromEntries(b.games.map((g) => [g.id, g.round === 1 ? `${b.seeds[g.a.seed - 1]}–${b.seeds[g.b.seed - 1]}` : g.bowl]));
  let next = null;
  for (const g of b.games) {
    const [x, y] = bracketSides(g, picks);
    if (x && y && !bracketWinner(g, picks)) { next = g.id; break; }
  }
  const cols = rounds.map((r) => {
    const cards = b.games.filter((g) => g.round === r).map((g) => {
      const [x, y] = bracketSides(g, picks);
      const when = g.date ? new Date(`${g.date}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '';
      const head = `<div class="bracket-head"><b>${g.bowl}</b><span class="sub">${when}</span></div>`;
      if (!x || !y) {
        const slot = (t, s) => (t
          ? `<div class="pick-team"><span>${miniLogo(byName[t])}<span class="sub">${b.seeds.indexOf(t) + 1}</span> ${t}</span></div>`
          : `<div class="pick-team pick-empty">Winner of ${label[s.winner]}</div>`);
        return `<div class="bracket-game">${head}${slot(x, g.a)}${slot(y, g.b)}</div>`;
      }
      const pr = price[g.id][`${x}|${y}`];
      const w = bracketWinner(g, picks);
      const btn = (t, p) => `<button class="pick-team${w === t ? ' picked' : ''}${w && w !== t ? ' out' : ''}" data-game="${g.id}" data-team="${t}"${pr.final ? ' disabled' : ''}>`
        + `<span>${miniLogo(byName[t])}<span class="sub">${b.seeds.indexOf(t) + 1}</span> ${t}</span>`
        + `<span>${pr.final ? (p === 1 ? 'W' : 'L') : fmt.pct(p)}</span></button>`;
      const foot = pr.final ? `Final ${pr.final}` : `Composite margin: ${pr.margin >= 0 ? x : y} by ${Math.abs(pr.margin).toFixed(1)}`;
      return `<div class="bracket-game${g.id === next ? ' next' : ''}">${head}${btn(x, pr.p)}${btn(y, 1 - pr.p)}`
        + `<div class="sub bracket-line">${foot}</div></div>`;
    }).join('');
    return `<div class="bracket-col"><h4>${BRACKET_ROUNDS[r] || `Round ${r}`}</h4>${cards}</div>`;
  });
  $('playoff-picks').innerHTML = cols.join('');
  const champ = bracketWinner(last, picks);
  $('playoff-pick-status').innerHTML = champ
    ? `Your champion: ${miniLogo(byName[champ])}<b>${champ}</b>. The model gave that ${fmt.pct((base.wins[last.id][champ] || 0) / BRACKET_SIMS)} before any picks.`
    : next ? (() => {
      const g = b.games.find((x) => x.id === next);
      const [x, y] = bracketSides(g, picks);
      return `Next up: <b>${g.bowl}</b>, ${x} vs ${y} - click the team you have winning.`;
    })() : '';
}

function bracketPickFavourites() {
  const picks = { ...bracketPicks };
  for (const g of bracketCtx.b.games) {
    if (bracketWinner(g, picks)) continue;
    const [x, y] = bracketSides(g, picks);
    if (!x || !y) continue;
    picks[g.id] = bracketCtx.price[g.id][`${x}|${y}`].p >= 0.5 ? x : y;
  }
  bracketSetPicks(picks);
}

document.addEventListener('click', (e) => {
  const btn = e.target.closest('#playoff-picks button[data-game]');
  if (btn && bracketCtx) {
    const picks = { ...bracketPicks };
    // clicking the team already picked takes the pick back
    if (picks[btn.dataset.game] === btn.dataset.team) delete picks[btn.dataset.game];
    else picks[btn.dataset.game] = btn.dataset.team;
    bracketSetPicks(picks);
    return;
  }
  if (e.target.closest('#playoff-favs') && bracketCtx) bracketPickFavourites();
  if (e.target.closest('#playoff-clear') && bracketCtx) bracketSetPicks({});
});

// The teams that could fill each side of each game, in bracket order
function bracketCandidates(b) {
  const seedOf = Object.fromEntries(b.seeds.map((t, i) => [t, i + 1]));
  const byId = {};
  const side = (s) => (s.seed ? [b.seeds[s.seed - 1]] : [...byId[s.winner].a, ...byId[s.winner].b]);
  for (const g of b.games) byId[g.id] = { a: side(g.a), b: side(g.b) };
  for (const v of Object.values(byId)) {
    v.a.sort((p, q) => seedOf[p] - seedOf[q]);
    v.b.sort((p, q) => seedOf[p] - seedOf[q]);
  }
  return byId;
}

async function bracketShow() {
  const sec = $('playoff');
  if (!sec) return;
  const token = ++bracketToken;
  const b = state.bracket;
  const empty = (msg) => {
    $('playoff-title').textContent = '';
    $('playoff-note').textContent = msg;
    ['playoff-table', 'playoff-finals', 'playoff-champ', 'playoff-bracket', 'playoff-picks', 'playoff-champ-note',
     'playoff-pick-status'].forEach((id) => { $(id).innerHTML = ''; });
    bracketCtx = null;
  };
  if (!b || !b.games?.length) return empty('No playoff bracket for this season. One is written by build_dashboard_data.py from data/cfp_bracket_<season>.json once the field is set.');
  if (!state.teams.length || !state.model) return empty('No ratings loaded for this season.');
  const byName = Object.fromEntries(state.teams.map((t) => [t.team, t]));
  const missing = b.seeds.filter((t) => !byName[t]);
  if (missing.length) return empty(`The bracket names teams the ratings do not have: ${missing.join(', ')}.`);
  $('playoff-title').textContent = b.name || `${state.season} playoff`;

  // price every pairing that can happen, in slices so the page stays responsive
  const cand = bracketCandidates(b);
  const jobs = [];
  for (const g of b.games) for (const x of cand[g.id].a) for (const y of cand[g.id].b) jobs.push([g, x, y]);
  const price = {};
  let done = 0;
  while (done < jobs.length) {
    const stop = performance.now() + 120;
    while (done < jobs.length && performance.now() < stop) {
      const [g, x, y] = jobs[done++];
      (price[g.id] ||= {})[`${x}|${y}`] = bracketPrice(g, x, y, byName);
    }
    $('playoff-note').textContent = `Pricing the possible games: ${done} of ${jobs.length}…`;
    await new Promise((r) => setTimeout(r, 0));
    if (token !== bracketToken) return;
  }

  // play the bracket out, once as the model sees it
  const sim = bracketSimulate(b, price, {});
  const { appear, wins, finals } = sim;
  bracketCtx = { season: state.season, b, cand, price, byName, base: sim };
  bracketPicks = bracketLoadPicks();
  bracketRenderPicks();

  // per team: the chance of winning a game in each round (a bye counts as through)
  const rounds = [...new Set(b.games.map((g) => g.round))].sort((p, q) => p - q);
  const rows = b.seeds.map((team, i) => {
    const row = { seed: i + 1, team };
    for (const r of rounds) {
      const gs = b.games.filter((g) => g.round === r);
      const played = gs.some((g) => cand[g.id].a.includes(team) || cand[g.id].b.includes(team));
      const n = gs.reduce((s, g) => s + (wins[g.id][team] || 0), 0);
      row[`r${r}`] = played ? n / BRACKET_SIMS : null;
      row[`bye${r}`] = !played;
    }
    row.title = row[`r${rounds[rounds.length - 1]}`] || 0;
    return row;
  });
  const roundLabel = { 1: 'Win 1st rd', 2: 'Win QF', 3: 'Win SF', 4: 'Win title' };
  const columns = [
    { key: 'seed', label: 'Seed' },
    { key: 'team', label: 'Team', text: true, cls: 'team',
      render: (r) => `${miniLogo(byName[r.team])}${r.team}<span class="sub">${byName[r.team].conference ?? ''}</span>` },
    ...rounds.map((r) => ({ key: `r${r}`, label: roundLabel[r] || `Round ${r}`,
      render: (row) => (row[`bye${r}`] ? '<span class="sub">bye</span>' : fmt.pct(row[`r${r}`])) })),
    { key: 'title', label: 'Fair odds', render: (r) => fairOdds(r.title),
      title: 'American odds at which a bet on the title breaks even, from the Win title column. No margin added.' },
  ];
  state.sort.playoff = state.sort.playoff || { key: 'title', dir: -1 };
  renderTable($('playoff-table'), rows, columns, 'playoff');

  // the bracket, one column per round
  const pct = (n) => fmt.pct(n / BRACKET_SIMS);
  const cols = rounds.map((r) => {
    const cards = b.games.filter((g) => g.round === r).map((g) => {
      const teams = Object.keys(appear[g.id]).sort((p, q) => (appear[g.id][q] - appear[g.id][p]) || p.localeCompare(q));
      const fixed = cand[g.id].a.length === 1 && cand[g.id].b.length === 1;
      let body;
      if (fixed) {
        const x = cand[g.id].a[0], y = cand[g.id].b[0];
        const pr = price[g.id][`${x}|${y}`];
        const line = (t, p, m) => `<div class="bracket-team"><span>${miniLogo(byName[t])}<span class="sub">${b.seeds.indexOf(t) + 1}</span> ${t}</span>`
          + `<span>${pr.final ? (p === 1 ? '<span class="pos">W</span>' : '<span class="sub">L</span>') : fmt.pct(p)}</span></div>`;
        body = line(x, pr.p) + line(y, 1 - pr.p)
          + `<div class="sub bracket-line">${pr.final ? `Final ${pr.final}` : `Composite margin: ${pr.margin >= 0 ? x : y} by ${Math.abs(pr.margin).toFixed(1)}`}</div>`;
      } else {
        body = '<div class="bracket-team sub"><span>In the game</span><span>Plays · wins</span></div>' + teams
          .filter((t) => appear[g.id][t] / BRACKET_SIMS >= 0.005)
          .map((t) => `<div class="bracket-team"><span>${miniLogo(byName[t])}<span class="sub">${b.seeds.indexOf(t) + 1}</span> ${t}</span>`
            + `<span>${pct(appear[g.id][t])} · <b>${pct(wins[g.id][t] || 0)}</b></span></div>`).join('');
      }
      const when = g.date ? new Date(`${g.date}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '';
      return `<div class="bracket-game"><div class="bracket-head"><b>${g.bowl}</b><span class="sub">${when}</span></div>`
        + `<div class="sub bracket-venue">${g.venue || ''}</div>${body}</div>`;
    }).join('');
    return `<div class="bracket-col"><h4>${BRACKET_ROUNDS[r] || `Round ${r}`}</h4>${cards}</div>`;
  });
  $('playoff-bracket').innerHTML = cols.join('');

  // the likeliest title games
  const fin = Object.values(finals).sort((p, q) => q.n - p.n).slice(0, 10).map((f) => ({
    pair: f, share: f.n / BRACKET_SIMS, xw: f.xw / f.n,
  }));
  renderTable($('playoff-finals'), fin, [
    { key: 'pair', label: 'Title game', text: true, cls: 'team',
      render: (r) => `${miniLogo(byName[r.pair.x])}${r.pair.x} <span class="sub">vs</span> ${miniLogo(byName[r.pair.y])}${r.pair.y}` },
    { key: 'share', label: 'Chance it happens', pct: true, defaultSort: true },
    { key: 'xw', label: 'Winner', render: (r) => (r.xw >= 0.5 ? `${r.pair.x} ${fmt.pct(r.xw)}` : `${r.pair.y} ${fmt.pct(1 - r.xw)}`) },
  ], 'playoff-finals');

  const played = b.games.filter((g) => cand[g.id].a.length === 1 && cand[g.id].b.length === 1
    && price[g.id][`${cand[g.id].a[0]}|${cand[g.id].b[0]}`].final).length;
  $('playoff-note').textContent = `The bracket played out ${BRACKET_SIMS.toLocaleString()} times on the Predictions page's composite `
    + `(simulator, success Elo and score Elo, postseason weights). ${jobs.length} possible games priced; first-round games are the `
    + `scheduled campus fixtures, later rounds neutral-site at their bowl with each team's travel to it. `
    + (played ? `${played} game${played === 1 ? '' : 's'} already played and fixed at the result. ` : '')
    + `Each game is drawn independently, so a team that is better than its rating in one game is not assumed to be better in `
    + `the next. ${b.source ? `Bracket: ${b.source}.` : ''}`;
}
