const el = (id) => document.getElementById(id);

const ui = {
  recipes: el('recipes'),
  nowTitle: el('nowTitle'),
  nowMeta: el('nowMeta'),
  phasePill: el('phasePill'),
  ringFg: el('ringFg'),
  timeText: el('timeText'),
  timeSub: el('timeSub'),

  btnStart: el('btnStart'),
  btnPause: el('btnPause'),
  btnSkip: el('btnSkip'),
  btnStop: el('btnStop'),

  tglWake: el('tglWake'),
  tglSound: el('tglSound'),
  tglChime: el('tglChime'),
  tglVibe: el('tglVibe'),

  beans: el('beans'),
  streak: el('streak'),
  today: el('today'),
  badges: el('badges'),

  btnShare: el('btnShare'),
  btnExport: el('btnExport'),
  btnImport: el('btnImport'),
  btnReset: el('btnReset'),

  dlgShare: el('dlgShare'),
  shareUrl: el('shareUrl'),
  btnCopyShare: el('btnCopyShare'),

  dlgExport: el('dlgExport'),
  exportJson: el('exportJson'),
  btnCopyExport: el('btnCopyExport'),
  btnDownloadExport: el('btnDownloadExport'),

  dlgImport: el('dlgImport'),
  importJson: el('importJson'),
  btnDoImport: el('btnDoImport'),

  toast: el('toast'),
};

const STORAGE_KEY = 'focus_cafe_v2';

const RECIPES = [
  { id:'espresso', name:'Espresso Shot', focusMin: 15, breakMin: 3, beans: 2 },
  { id:'latte', name:'Latte', focusMin: 25, breakMin: 5, beans: 4 },
  { id:'cappuccino', name:'Cappuccino', focusMin: 45, breakMin: 10, beans: 7 },
  { id:'coldbrew', name:'Cold Brew', focusMin: 60, breakMin: 12, beans: 9 },
];

const BADGES = [
  { id:'first_sip', label:'First Sip', rule: (s)=> s.totalFocusCompleted >= 1 },
  { id:'triple_shot', label:'Triple Shot', rule: (s)=> s.totalFocusCompleted >= 3 },
  { id:'beans_25', label:'Bean Collector', rule: (s)=> s.beans >= 25 },
  { id:'streak_3', label:'Streak x3', rule: (s)=> s.streak >= 3 },
  { id:'streak_7', label:'Streak x7', rule: (s)=> s.streak >= 7 },
];

let wakeLock = null;
let audio = null;

/**
 * State model (kept local-first)
 * - timer: current phase, remaining ms, running flag, lastTick
 * - progress: beans, streak, totals, today counts
 * - prefs: wake lock, sound, chime, vibe
 */
let state = {
  v: 2,
  recipeId: 'latte',

  // timer
  phase: 'idle', // idle | focus | break
  running: false,
  remainingMs: 0,
  lastTick: 0,
  focusTargetMs: 0,
  breakTargetMs: 0,

  // progress
  beans: 0,
  streak: 0,
  lastDayKey: null, // YYYY-MM-DD
  todayFocusCompleted: 0,
  totalFocusCompleted: 0,

  // prefs
  prefWake: false,
  prefSound: false,
  prefChime: true,
  prefVibe: true,
};

function dayKey(d = new Date()){
  const y = d.getFullYear();
  const m = String(d.getMonth()+1).padStart(2,'0');
  const dd = String(d.getDate()).padStart(2,'0');
  return `${y}-${m}-${dd}`;
}

function toast(msg){
  ui.toast.textContent = msg;
  ui.toast.classList.add('on');
  clearTimeout(toast._t);
  toast._t = setTimeout(()=>ui.toast.classList.remove('on'), 2200);
}

function clamp(n, a, b){ return Math.min(b, Math.max(a, n)); }

function fmtTime(ms){
  ms = Math.max(0, ms|0);
  const s = Math.ceil(ms/1000);
  const mm = Math.floor(s/60);
  const ss = s%60;
  return `${String(mm).padStart(2,'0')}:${String(ss).padStart(2,'0')}`;
}

function base64UrlEncode(str){
  const b64 = btoa(unescape(encodeURIComponent(str)));
  return b64.replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
}
function base64UrlDecode(b64url){
  let b64 = b64url.replace(/-/g,'+').replace(/_/g,'/');
  while (b64.length % 4) b64 += '=';
  return decodeURIComponent(escape(atob(b64)));
}

function saveLocal(){
  try{ localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); }catch{}
}

function loadLocal(){
  try{
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return false;
    const s = JSON.parse(raw);
    if (!s || typeof s !== 'object') return false;
    state = { ...state, ...s, v: 2 };
    return true;
  }catch{ return false; }
}

function encodeShareState(){
  // Minimal: recipe + progress + prefs. Timer state is intentionally excluded.
  const minimal = {
    v: 2,
    recipeId: state.recipeId,
    beans: state.beans,
    streak: state.streak,
    todayFocusCompleted: state.todayFocusCompleted,
    totalFocusCompleted: state.totalFocusCompleted,
    lastDayKey: state.lastDayKey,
    prefWake: state.prefWake,
    prefSound: state.prefSound,
    prefChime: state.prefChime,
    prefVibe: state.prefVibe,
  };
  return '#c=' + base64UrlEncode(JSON.stringify(minimal));
}

function tryLoadFromHash(){
  const h = location.hash || '';
  const m = h.match(/#c=([A-Za-z0-9_-]+)/);
  if (!m) return false;
  try{
    const decoded = base64UrlDecode(m[1]);
    const parsed = JSON.parse(decoded);
    if (!parsed || typeof parsed !== 'object') return false;
    // merge only known fields
    const allowed = ['recipeId','beans','streak','todayFocusCompleted','totalFocusCompleted','lastDayKey','prefWake','prefSound','prefChime','prefVibe'];
    for (const k of allowed){
      if (k in parsed) state[k] = parsed[k];
    }
    state.phase = 'idle';
    state.running = false;
    state.remainingMs = 0;
    saveLocal();
    toast('Loaded from share link');
    return true;
  }catch{ return false; }
}

function ensureToday(){
  const dk = dayKey();
  if (!state.lastDayKey){
    state.lastDayKey = dk;
    state.todayFocusCompleted = 0;
    return;
  }
  if (state.lastDayKey === dk) return;

  // New day. Update streak if yesterday had at least 1 focus.
  const prev = state.lastDayKey;
  const prevHadFocus = (state.todayFocusCompleted || 0) > 0;

  const prevDate = new Date(prev + 'T00:00:00');
  const next = new Date(prevDate.getTime() + 86400000);
  const expected = dayKey(next);

  if (dk === expected){
    // consecutive day
    state.streak = prevHadFocus ? (state.streak + 1) : 0;
  } else {
    // gap
    state.streak = prevHadFocus ? 1 : 0;
  }

  state.lastDayKey = dk;
  state.todayFocusCompleted = 0;
}

function currentRecipe(){
  return RECIPES.find(r => r.id === state.recipeId) || RECIPES[1];
}

function renderRecipes(){
  ui.recipes.innerHTML = '';
  for (const r of RECIPES){
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'recipe';
    b.setAttribute('aria-pressed', String(r.id === state.recipeId));
    b.innerHTML = `
      <div class="name">${escapeHtml(r.name)}</div>
      <div class="chips">
        <span class="chip">focus ${r.focusMin}m</span>
        <span class="chip">break ${r.breakMin}m</span>
        <span class="chip">+${r.beans} beans</span>
      </div>
    `;
    b.addEventListener('click', () => {
      state.recipeId = r.id;
      if (state.phase === 'idle') syncRecipeTargets();
      renderAll();
      saveLocal();
    });
    ui.recipes.appendChild(b);
  }
}

function renderStats(){
  ui.beans.textContent = String(state.beans|0);
  ui.streak.textContent = String(state.streak|0);
  ui.today.textContent = String(state.todayFocusCompleted|0);

  ui.badges.innerHTML = '';
  for (const b of BADGES){
    const on = !!b.rule(state);
    const elb = document.createElement('div');
    elb.className = 'badge' + (on ? ' on' : '');
    elb.textContent = b.label;
    ui.badges.appendChild(elb);
  }
}

function syncRecipeTargets(){
  const r = currentRecipe();
  state.focusTargetMs = r.focusMin * 60 * 1000;
  state.breakTargetMs = r.breakMin * 60 * 1000;
  if (state.phase === 'idle') state.remainingMs = state.focusTargetMs;
}

function renderTimer(){
  const r = currentRecipe();
  ui.nowTitle.textContent = r.name;
  ui.nowMeta.textContent = `Focus ${r.focusMin}m · Break ${r.breakMin}m · +${r.beans} beans per focus`;

  ui.phasePill.textContent = state.phase;

  ui.tglWake.checked = !!state.prefWake;
  ui.tglSound.checked = !!state.prefSound;
  ui.tglChime.checked = !!state.prefChime;
  ui.tglVibe.checked = !!state.prefVibe;

  const ms = state.remainingMs || 0;
  ui.timeText.textContent = fmtTime(ms);
  ui.timeSub.textContent = state.phase === 'focus' ? 'focus' : (state.phase === 'break' ? 'break' : 'ready');

  // ring
  const C = 2 * Math.PI * 44;
  let denom = state.phase === 'break' ? state.breakTargetMs : state.focusTargetMs;
  denom = Math.max(1000, denom|0);
  const frac = 1 - clamp(ms / denom, 0, 1);
  const off = C * (1 - frac);
  ui.ringFg.style.strokeDasharray = String(C);
  ui.ringFg.style.strokeDashoffset = String(off);

  // buttons
  ui.btnStart.disabled = state.running;
  ui.btnPause.disabled = !state.running;
  ui.btnSkip.disabled = !state.running;
  ui.btnStop.disabled = !state.running && state.phase === 'idle';
}

function escapeHtml(s){
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

// --- Timer engine ---
let rafId = null;

function startPhase(phase){
  ensureToday();
  state.phase = phase;
  state.running = true;
  state.lastTick = performance.now();
  state.remainingMs = phase === 'break' ? state.breakTargetMs : state.focusTargetMs;
  saveLocal();
  tickLoop();
  renderAll();
}

function stopTimer(toIdle=true){
  state.running = false;
  if (toIdle){
    state.phase = 'idle';
    syncRecipeTargets();
  }
  saveLocal();
  renderAll();
}

function pauseTimer(){
  state.running = false;
  saveLocal();
  renderAll();
}

function resumeTimer(){
  state.running = true;
  state.lastTick = performance.now();
  saveLocal();
  tickLoop();
  renderAll();
}

function skipPhase(){
  if (state.phase === 'focus'){
    finishFocusPhase();
  } else if (state.phase === 'break'){
    finishBreakPhase();
  }
}

function finishFocusPhase(){
  // Award beans and progress.
  const r = currentRecipe();
  state.beans += r.beans;
  state.todayFocusCompleted += 1;
  state.totalFocusCompleted += 1;

  // Update streak base: streak counts consecutive days; ensureToday() handles day transitions.
  if (state.streak === 0) state.streak = 1;

  if (state.prefChime) playChime('up');
  if (state.prefVibe) tryVibrate([30,40,30]);

  // Immediately go to break.
  startPhase('break');
}

function finishBreakPhase(){
  if (state.prefChime) playChime('down');
  if (state.prefVibe) tryVibrate(20);

  // Back to idle.
  state.running = false;
  state.phase = 'idle';
  syncRecipeTargets();
  saveLocal();
  renderAll();
}

function tickLoop(){
  cancelAnimationFrame(rafId);
  if (!state.running) return;

  const now = performance.now();
  const dt = now - (state.lastTick || now);
  state.lastTick = now;
  state.remainingMs = Math.max(0, (state.remainingMs || 0) - dt);

  // render at most 30fps-ish
  renderTimer();

  if (state.remainingMs <= 0){
    if (state.phase === 'focus') finishFocusPhase();
    else if (state.phase === 'break') finishBreakPhase();
    return;
  }

  rafId = requestAnimationFrame(tickLoop);
}

// --- Wake lock ---
async function setWakeLock(enabled){
  state.prefWake = !!enabled;
  saveLocal();
  if (!('wakeLock' in navigator)){
    toast('Wake Lock not supported');
    return;
  }

  try{
    if (enabled){
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => {
        wakeLock = null;
      });
      toast('Wake Lock enabled');
    } else {
      if (wakeLock){
        await wakeLock.release();
        wakeLock = null;
      }
      toast('Wake Lock disabled');
    }
  } catch {
    toast('Wake Lock blocked (needs user gesture)');
  }
}

document.addEventListener('visibilitychange', async () => {
  // Reacquire lock when returning.
  if (document.visibilityState === 'visible' && state.prefWake){
    try{
      if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen');
    } catch {}
  }
});

// --- Audio ---
function ensureAudio(){
  if (audio) return audio;
  const ctx = new (window.AudioContext || window.webkitAudioContext)();

  // Pink-ish noise (simple filter)
  const bufferSize = 2 * ctx.sampleRate;
  const noiseBuffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
  const output = noiseBuffer.getChannelData(0);
  for (let i=0;i<bufferSize;i++) output[i] = Math.random()*2-1;
  const src = ctx.createBufferSource();
  src.buffer = noiseBuffer;
  src.loop = true;

  const filter = ctx.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.value = 750;

  const gain = ctx.createGain();
  gain.gain.value = 0.0;

  src.connect(filter);
  filter.connect(gain);
  gain.connect(ctx.destination);
  src.start();

  audio = { ctx, src, filter, gain };
  return audio;
}

async function setAmbient(on){
  state.prefSound = !!on;
  saveLocal();

  try{
    const a = ensureAudio();
    await a.ctx.resume();
    a.gain.gain.setTargetAtTime(on ? 0.08 : 0.0, a.ctx.currentTime, 0.05);
    toast(on ? 'Ambient on' : 'Ambient off');
  } catch {
    toast('Audio blocked until user interaction');
  }
}

function playChime(direction){
  try{
    const a = ensureAudio();
    const ctx = a.ctx;
    const o = ctx.createOscillator();
    const g = ctx.createGain();

    const base = direction === 'up' ? 660 : 520;
    o.type = 'sine';
    o.frequency.setValueAtTime(base, ctx.currentTime);
    o.frequency.exponentialRampToValueAtTime(base*1.25, ctx.currentTime + 0.12);

    g.gain.setValueAtTime(0.0001, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.12, ctx.currentTime + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.22);

    o.connect(g);
    g.connect(ctx.destination);
    o.start();
    o.stop(ctx.currentTime + 0.24);
  } catch {}
}

function tryVibrate(pattern){
  try{ if ('vibrate' in navigator) navigator.vibrate(pattern); }catch{}
}

// --- Share/export/import ---
function openDialog(dlg){
  try{ dlg.showModal(); }catch{ dlg.setAttribute('open',''); }
}

async function copyToClipboard(text){
  try{
    await navigator.clipboard.writeText(text);
    toast('Copied');
  } catch {
    toast('Copy blocked');
  }
}

function exportStateJson(){
  return JSON.stringify({ ...state, exportedAt: new Date().toISOString() }, null, 2);
}

function downloadText(filename, text){
  const blob = new Blob([text], { type:'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(a.href);
}

function doReset(){
  if (!confirm('Reset Focus Café on this device?')) return;
  localStorage.removeItem(STORAGE_KEY);
  location.hash = '';
  audio?.ctx?.close?.();
  audio = null;
  wakeLock?.release?.();
  wakeLock = null;
  state = {
    ...state,
    recipeId: 'latte',
    phase: 'idle',
    running:false,
    remainingMs:0,
    beans:0,
    streak:0,
    lastDayKey: null,
    todayFocusCompleted:0,
    totalFocusCompleted:0,
    prefWake:false,
    prefSound:false,
    prefChime:true,
    prefVibe:true,
  };
  ensureToday();
  syncRecipeTargets();
  renderAll();
  toast('Reset');
}

// --- events ---
ui.btnStart.addEventListener('click', async () => {
  // Ensure audio can start from user gesture if enabled.
  if (ui.tglSound.checked) await setAmbient(true);

  if (state.phase === 'idle') startPhase('focus');
  else if (!state.running) resumeTimer();
});

ui.btnPause.addEventListener('click', () => pauseTimer());
ui.btnSkip.addEventListener('click', () => skipPhase());
ui.btnStop.addEventListener('click', () => stopTimer(true));

ui.tglWake.addEventListener('change', (e) => setWakeLock(e.target.checked));
ui.tglSound.addEventListener('change', (e) => setAmbient(e.target.checked));
ui.tglChime.addEventListener('change', (e) => { state.prefChime = e.target.checked; saveLocal(); });
ui.tglVibe.addEventListener('change', (e) => { state.prefVibe = e.target.checked; saveLocal(); });

ui.btnShare.addEventListener('click', async () => {
  const url = location.origin + location.pathname + encodeShareState();
  ui.shareUrl.value = url;
  openDialog(ui.dlgShare);
  try{
    if (navigator.share) await navigator.share({ title:'Focus Café', text:'My Focus Café setup', url });
  } catch {}
});
ui.btnCopyShare.addEventListener('click', () => copyToClipboard(ui.shareUrl.value));

ui.btnExport.addEventListener('click', () => {
  ui.exportJson.value = exportStateJson();
  openDialog(ui.dlgExport);
});
ui.btnCopyExport.addEventListener('click', () => copyToClipboard(ui.exportJson.value));
ui.btnDownloadExport.addEventListener('click', () => downloadText('focus-cafe-export.json', ui.exportJson.value));

ui.btnImport.addEventListener('click', () => { ui.importJson.value = ''; openDialog(ui.dlgImport); });
ui.btnDoImport.addEventListener('click', () => {
  try{
    const parsed = JSON.parse(ui.importJson.value);
    if (!parsed || typeof parsed !== 'object') throw new Error('bad');

    // Replace only known keys.
    const keys = Object.keys(state);
    for (const k of keys){
      if (k in parsed) state[k] = parsed[k];
    }
    state.phase = 'idle';
    state.running = false;
    state.remainingMs = 0;

    ensureToday();
    syncRecipeTargets();
    saveLocal();
    renderAll();
    ui.dlgImport.close();
    toast('Imported');
  } catch {
    toast('Invalid JSON');
  }
});

ui.btnReset.addEventListener('click', doReset);

window.addEventListener('hashchange', () => {
  if (tryLoadFromHash()) renderAll();
});

// --- init ---
(function init(){
  tryLoadFromHash();
  loadLocal();
  ensureToday();
  syncRecipeTargets();
  renderAll();
})();

function renderAll(){
  renderRecipes();
  renderTimer();
  renderStats();
}
