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

// THE PLAYER ENGINE IN THE MIX. ncaa_sim/player/bracket.py simulates every pairing the bracket can produce with the
// player-by-player engine (player_bracket.json), and each game's chance is
//   p = sigmoid(composite * logit(composite chance) + player * logit(player-engine chance))
// with no intercept, so an even pair stays at 50% whichever way round it is entered. The two coefficients were fitted
// by logistic regression on the 2025 and 2026 games that have both (each season's pregame composite rebuilt from
// review/games_<season>.csv, the player engine re-simulated from the same pregame snapshots the props backtest uses).
// Without player_bracket.json the page prices on the composite alone. The chances are clipped where the fit clipped
// them, at BLEND_CLIP.
//
// Held out one season at a time (Brier, composite alone -> with the player engine):
//   fit 2025, score 2026 (1,421 games): 0.1765 -> 0.1729, -0.0037 (se 0.0012); log loss 0.5217 -> 0.5137
//   fit 2026, score 2025 (1,382 games): 0.1613 -> 0.1597, -0.0016 (se 0.0017); weeks 5+ only +0.0012 (se 0.0023)
// so the gain is solid in 2026 and not shown in 2025. The two seasons' fits differ (composite 0.80 / player 0.49
// against 0.56 / 0.64); these are both seasons pooled, se 0.061 and 0.084. Weeks 10+ alone give 0.70 / 0.43
// (se 0.10 / 0.14), not different enough to spend a second pair on. The composite here is not fully held out -
// BLEND_CURVE and WIN_STRETCH were fitted on 2014-26, these seasons included - which flatters it, not the engine.
const PLAYER_BLEND = { composite: 0.673, player: 0.566 };
const BLEND_CLIP = 0.01;
const blendLogit = (p) => {
  const q = Math.min(Math.max(p, BLEND_CLIP), 1 - BLEND_CLIP);
  return Math.log(q / (1 - q));
};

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
  const c = bracketComposite(game, x, y, byName);
  const pe = state.playerBracket?.pairs?.[`${x}|${y}`];
  if (c.final || !pe || typeof pe.p !== 'number') return c;
  // the player engine blended in, on the fit in PLAYER_BLEND; the margin stays the composite's
  const p = 1 / (1 + Math.exp(-(PLAYER_BLEND.composite * blendLogit(c.p) + PLAYER_BLEND.player * blendLogit(pe.p))));
  return { ...c, p, pComposite: c.p, pPlayer: pe.p };
}

// The composite's chance for x, as the Predictions page would price the game
function bracketComposite(game, x, y, byName) {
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
let bracketPreview = null;        // the game id whose preview is open, or null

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
      const parts = pr.pPlayer !== undefined
        ? `<br>${x}: composite ${fmt.pct(pr.pComposite)} · player engine ${fmt.pct(pr.pPlayer)}` : '';
      const open = bracketPreview === g.id;
      const foot = pr.final ? `Final ${pr.final}`
        : `Composite margin: ${pr.margin >= 0 ? x : y} by ${Math.abs(pr.margin).toFixed(1)}${parts}`
          + `<br><button type="button" class="pick-preview${open ? ' open' : ''}" data-preview="${g.id}">`
          + `${open ? 'Hide preview' : 'Preview'}</button>`;
      return `<div class="bracket-game${g.id === next ? ' next' : ''}">${head}${btn(x, pr.p)}${btn(y, 1 - pr.p)}`
        + `<div class="sub bracket-line">${foot}</div></div>`;
    }).join('');
    return `<div class="bracket-col"><h4>${BRACKET_ROUNDS[r] || `Round ${r}`}</h4>${cards}</div>`;
  });
  $('playoff-picks').innerHTML = cols.join('');
  bracketRenderPreview();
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

// ---------------------------------------------------------------- game preview

const PREVIEW_MODELS = { script: 'Game script simulator', success: 'Success Elo', elo: 'Score Elo' };
const PREVIEW_STATS = {
  pass_yds: ['passing yards', 0], rush_yds: ['rushing yards', 0], rec_tds: ['receiving TDs', 2],
  rush_tds: ['rushing TDs', 2], sacks: ['sacks', 2], ints: ['interceptions thrown', 2],
};

// Every model's view of one bracket game, oriented to x: each part of the composite, the composite, the player
// engine and the blend this page uses. Priced exactly as bracketComposite prices it; the simulator run is cached.
// The rating models carry a margin but no total, so their scores split the score model's total by their own margin,
// as the matchup page's projected score does; the two simulators bring their own scores.
function bracketDetail(game, x, y, byName) {
  const fx = bracketFixture(game, x, y);
  let home = x, away = y, neutral = true, week = BRACKET_WEEK, conditions;
  if (fx) {
    ({ home, away } = fx);
    neutral = !!fx.neutral;
    week = fx.week ?? BRACKET_WEEK;
    conditions = scriptConditions(fx);
  } else {
    const trips = state.bracket.travel || {};
    const hours = [trips[x]?.[game.id], trips[y]?.[game.id]];
    if (hours.every((h) => typeof h === 'number')) conditions = { travel: hours };
  }
  const side = neutral ? 0 : 1;
  const script = scriptRun(home, away, neutral, week, conditions);
  const c = compositePrediction(byName[home], byName[away], side, week, script);
  const flip = home !== x;
  const p = (q) => (flip ? 1 - q : q);
  const pts = (h, a) => (flip ? [a, h] : [h, a]);
  const split = (margin) => {
    const pr = state.score ? projectScore(state.score, home, away, side, margin) : null;
    return pr ? pts(pr.home, pr.away) : null;
  };
  const rows = Object.entries(c.wts).sort((u, v) => v[1] - u[1]).map(([k, w]) => ({
    label: PREVIEW_MODELS[k] || k, weight: w, p: p(c.parts[k].p),
    score: k === 'script' && script ? pts(script.a, script.b) : split(c.parts[k].margin),
    scoreNote: k === 'script' ? 'its own simulated score' : 'score model total, split by this margin',
  }));
  rows.push({ label: 'Composite (Predictions page)', p: p(c.p), score: split(c.margin), strong: true,
              scoreNote: 'score model total, split by the composite margin' });
  const pe = state.playerBracket?.pairs?.[`${x}|${y}`];
  if (pe) {
    rows.push({ label: 'Player-by-player engine', p: pe.p, score: pe.pts || null,
                scoreNote: `its own simulated score, ${pe.sims?.toLocaleString?.() ?? ''} simulations` });
  }
  const pr = bracketCtx.price[game.id][`${x}|${y}`];
  if (pr.pPlayer !== undefined) {
    rows.push({ label: 'This page (composite + player engine)', p: pr.p, score: null, strong: true,
                scoreNote: 'a win chance only: the blend has no score of its own' });
  }
  return { rows, pe, home, neutral, venue: fx ? null : game.venue };
}

function bracketLeaderList(team, list) {
  if (!list?.length) return '<p class="sub">No player lines for this pairing yet.</p>';
  return `<ul class="preview-leaders">${list.map((l) => {
    const [label, digits] = PREVIEW_STATS[l.stat] || [l.stat, 2];
    const v = (q) => q.toFixed(digits);
    return `<li><b>${l.name}</b> <span class="sub">${l.pos}</span><br>${v(l.win)} ${label}`
      + ` <span class="sub">· ${v(l.loss)} when ${team} loses</span></li>`;
  }).join('')}</ul>`;
}

function bracketRenderPreview() {
  const el = $('playoff-preview');
  if (!el) return;
  const g = bracketPreview && bracketCtx?.b.games.find((q) => q.id === bracketPreview);
  const [x, y] = g ? bracketSides(g, bracketPicks) : [];
  if (!g || !x || !y || bracketCtx.price[g.id][`${x}|${y}`].final) {
    bracketPreview = null;
    el.innerHTML = '';
    el.hidden = true;
    return;
  }
  const { byName } = bracketCtx;
  const d = bracketDetail(g, x, y, byName);
  const when = g.date ? new Date(`${g.date}T12:00:00`).toLocaleDateString(undefined, { month: 'long', day: 'numeric' }) : '';
  const where = d.neutral ? (g.venue || 'neutral site') : `at ${d.home}`;
  const pct = (q) => (typeof q === 'number' ? fmt.pct(q) : '–');
  const body = d.rows.map((r) => `<tr${r.strong ? ' class="preview-strong"' : ''}>`
    + `<td class="team">${r.label}${r.weight !== undefined ? `<span class="sub">${(100 * r.weight).toFixed(0)}% of the composite</span>` : ''}</td>`
    + `<td title="${r.scoreNote}">${r.score ? `${r.score[0].toFixed(0)}–${r.score[1].toFixed(0)}` : '–'}</td>`
    + `<td>${pct(r.p)}</td><td>${pct(typeof r.p === 'number' ? 1 - r.p : null)}</td></tr>`).join('');
  const pe = d.pe;
  const leaders = pe?.leaders
    ? `<div class="preview-cols">
        <div><h5>${miniLogo(byName[x])}If ${x} wins <span class="sub">${fmt.pct(pe.p)} in the engine</span></h5>${bracketLeaderList(x, pe.leaders.x)}</div>
        <div><h5>${miniLogo(byName[y])}If ${y} wins <span class="sub">${fmt.pct(1 - pe.p)} in the engine</span></h5>${bracketLeaderList(y, pe.leaders.y)}</div>
      </div>
      <p class="note">From the player-by-player engine's ${pe.sims?.toLocaleString?.() ?? ''} simulations of this game: for each team,
        the three player lines that differ most between the simulations it wins and the ones it loses, at most one per
        player and one per stat (passing yards, rushing yards, rushing TDs, receiving TDs, sacks, interceptions
        thrown). Each is the player's average over those simulations, so 0.6 rushing TDs is a touchdown in about half
        of them. Interceptions are the quarterback's: the engine does not credit a defender with the pick. Running
        yards lead most lists because a team that is ahead runs the ball.</p>`
    : '<p class="note">No player-engine simulations for this pairing yet.</p>';
  el.hidden = false;
  el.innerHTML = `<div class="preview-head"><b>${g.bowl}: ${miniLogo(byName[x])}${x} vs ${miniLogo(byName[y])}${y}</b>`
    + `<span class="sub">${when}${when ? ', ' : ''}${where}</span>`
    + `<button type="button" class="pick-preview" data-preview="${g.id}">Close</button></div>`
    + `<div class="table-wrap"><table class="preview-models"><thead><tr><th>Model</th><th>Score (${x}–${y})</th>`
    + `<th>${x} win</th><th>${y} win</th></tr></thead><tbody>${body}</tbody></table></div>`
    + '<p class="note">The simulators bring their own score; Success Elo, Score Elo and the composite split the '
    + 'score model\'s total by their own margin (hover a score). The Pick your bracket chances are the last row.</p>'
    + `<h4 class="section-sub">Player engine: who it hinges on</h4>${leaders}`;
}

document.addEventListener('click', (e) => {
  const pv = e.target.closest('#playoff button[data-preview]');
  if (pv && bracketCtx) {
    const id = pv.dataset.preview;
    bracketPreview = bracketPreview === id ? null : id;
    bracketRenderPicks();
    if (bracketPreview) $('playoff-preview').scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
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
    ['playoff-finals', 'playoff-champ', 'playoff-picks', 'playoff-champ-note',
     'playoff-pick-status', 'playoff-preview'].forEach((id) => { $(id).innerHTML = ''; });
    bracketPreview = null;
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
  const { finals } = sim;
  bracketCtx = { season: state.season, b, cand, price, byName, base: sim };
  bracketPicks = bracketLoadPicks();
  bracketRenderPicks();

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
  const pm = state.playerBracket?.meta;
  const engine = pm && PLAYER_BLEND.player
    ? ` blended with the player-by-player engine (${pm.sims?.toLocaleString?.() ?? ''} simulations a pairing, PFF week ${pm.pff_week}, updated ${pm.updated})`
    : '';
  $('playoff-note').textContent = `The bracket played out ${BRACKET_SIMS.toLocaleString()} times on the Predictions page's composite `
    + `(simulator, success Elo and score Elo, postseason weights)${engine}. ${jobs.length} possible games priced; first-round games are the `
    + `scheduled campus fixtures, later rounds neutral-site at their bowl with each team's travel to it. `
    + (played ? `${played} game${played === 1 ? '' : 's'} already played and fixed at the result. ` : '')
    + `Each game is drawn independently, so a team that is better than its rating in one game is not assumed to be better in `
    + `the next. ${b.source ? `Bracket: ${b.source}.` : ''}`;
}
