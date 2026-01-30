/* Focus Café
   Single-file stateful app with:
   - Focus/break timer
   - Wake Lock toggle
   - Ambient sound via Web Audio
   - LocalStorage persistence
   - Permalink share via URL hash (base64url JSON)
   - Export/Import JSON
*/

const DRINKS = [
  { id: 'espresso', emoji: '☕', name: 'Espresso', focusMin: 25, breakMin: 5, beansPerFocus: 3, note: 'Classic pomodoro. Quick and punchy.' },
  { id: 'tea', emoji: '🍵', name: 'Green Tea', focusMin: 15, breakMin: 3, beansPerFocus: 2, note: 'Short sprints for small chores.' },
  { id: 'smoothie', emoji: '🥤', name: 'Smoothie', focusMin: 45, breakMin: 10, beansPerFocus: 6, note: 'Deep work (or deep cleaning).'},
  { id: 'coldbrew', emoji: '🧊', name: 'Cold Brew', focusMin: 60, breakMin: 12, beansPerFocus: 8, note: 'Long read / study block.' }
];

const BADGES = [
  { id: 'firstSip', name: 'First Sip', costBeans: 0, rule: s => s.stats.totalFocusCompleted >= 1 },
  { id: 'barista', name: 'Barista', costBeans: 0, rule: s => s.stats.totalFocusCompleted >= 5 },
  { id: 'regular', name: 'Regular', costBeans: 0, rule: s => s.stats.streakDays >= 3 },
  { id: 'nightOwl', name: 'Night Owl', costBeans: 0, rule: s => (s.stats.lastBrewAt ? (new Date(s.stats.lastBrewAt)).getHours() >= 21 : false) },
  { id: 'earlyBird', name: 'Early Bird', costBeans: 0, rule: s => (s.stats.lastBrewAt ? (new Date(s.stats.lastBrewAt)).getHours() <= 8 : false) },
  { id: 'beanHoarder', name: 'Bean Hoarder', costBeans: 0, rule: s => s.beans >= 30 }
];

const STORAGE_KEY = 'focusCafe:v1';

/** @type {ReturnType<typeof defaultState>} */
let state = null;

let intervalId = null;
let wakeLockSentinel = null;

// Ambient sound
let audioCtx = null;
let noiseNode = null;
let noiseGain = null;

function defaultState(){
  return {
    v: 1,
    selectedDrinkId: 'espresso',
    phase: 'idle', // idle | focus | break
    timer: {
      running: false,
      startedAt: null,
      durationMs: 0,
      remainingMs: 0
    },
    beans: 0,
    badges: {},
    stats: {
      streakDays: 0,
      lastStreakDate: null, // YYYY-MM-DD
      todayDate: todayKey(),
      todayFocusCount: 0,
      todayFocusedMinutes: 0,
      lastBrewAt: null,
      totalFocusCompleted: 0
    },
    prefs: {
      wakeLockWanted: false,
      ambientWanted: false
    }
  };
}

function todayKey(d=new Date()){
  // Local calendar day key
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth()+1).padStart(2,'0');
  const dd = String(d.getDate()).padStart(2,'0');
  return `${yyyy}-${mm}-${dd}`;
}

function clamp(n, a, b){ return Math.max(a, Math.min(b, n)); }

function msToClock(ms){
  ms = Math.max(0, ms);
  const total = Math.ceil(ms/1000);
  const m = Math.floor(total/60);
  const s = total % 60;
  return `${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`;
}

function base64urlEncode(str){
  const b64 = btoa(unescape(encodeURIComponent(str)));
  return b64.replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
}

function base64urlDecode(b64url){
  let b64 = b64url.replaceAll('-','+').replaceAll('_','/');
  while (b64.length % 4) b64 += '=';
  const str = decodeURIComponent(escape(atob(b64)));
  return str;
}

function saveLocal(){
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

function loadLocal(){
  const raw = localStorage.getItem(STORAGE_KEY);
  if(!raw) return null;
  try{
    const parsed = JSON.parse(raw);
    return migrateState(parsed);
  }catch{ return null; }
}

function migrateState(s){
  // Basic guardrails; merge with defaults
  const d = defaultState();
  if(!s || typeof s !== 'object') return d;
  const merged = structuredClone(d);
  // Shallow-ish merge for known fields
  for(const k of ['v','selectedDrinkId','phase','beans']) if(k in s) merged[k]=s[k];
  if(s.timer) merged.timer = { ...merged.timer, ...s.timer };
  if(s.stats) merged.stats = { ...merged.stats, ...s.stats };
  if(s.prefs) merged.prefs = { ...merged.prefs, ...s.prefs };
  if(s.badges && typeof s.badges==='object') merged.badges = { ...s.badges };
  // Normalize
  if(!DRINKS.some(dk => dk.id === merged.selectedDrinkId)) merged.selectedDrinkId = d.selectedDrinkId;
  if(!['idle','focus','break'].includes(merged.phase)) merged.phase = 'idle';
  merged.beans = Number.isFinite(merged.beans) ? merged.beans : 0;
  merged.timer.remainingMs = Number.isFinite(merged.timer.remainingMs) ? merged.timer.remainingMs : 0;
  merged.timer.durationMs = Number.isFinite(merged.timer.durationMs) ? merged.timer.durationMs : 0;
  merged.timer.running = !!merged.timer.running;
  // Day rollover
  rollTodayIfNeeded(merged);
  return merged;
}

function rollTodayIfNeeded(s){
  const t = todayKey();
  if(s.stats.todayDate !== t){
    s.stats.todayDate = t;
    s.stats.todayFocusCount = 0;
    s.stats.todayFocusedMinutes = 0;
  }
}

function encodePermalinkState(s){
  const minimal = {
    v: s.v,
    selectedDrinkId: s.selectedDrinkId,
    beans: s.beans,
    badges: s.badges,
    stats: {
      streakDays: s.stats.streakDays,
      lastStreakDate: s.stats.lastStreakDate,
      totalFocusCompleted: s.stats.totalFocusCompleted,
      lastBrewAt: s.stats.lastBrewAt
    },
    prefs: s.prefs
  };
  return base64urlEncode(JSON.stringify(minimal));
}

function tryLoadFromHash(){
  const h = location.hash?.slice(1);
  if(!h) return null;
  try{
    const raw = base64urlDecode(h);
    const parsed = JSON.parse(raw);
    const merged = migrateState({ ...defaultState(), ...parsed, timer: defaultState().timer, phase: 'idle' });
    // hash-import never auto-starts timers
    merged.timer.running = false;
    merged.timer.startedAt = null;
    merged.timer.durationMs = 0;
    merged.timer.remainingMs = 0;
    merged.phase = 'idle';
    return merged;
  }catch{
    return null;
  }
}

function $(id){ return document.getElementById(id); }

function selectedDrink(){
  return DRINKS.find(d => d.id === state.selectedDrinkId) ?? DRINKS[0];
}

function setSelectedDrink(id){
  if(!DRINKS.some(d => d.id === id)) return;
  state.selectedDrinkId = id;
  saveLocal();
  render();
}

function setPhase(p){
  state.phase = p;
  saveLocal();
  render();
}

function startPhase(p){
  const drink = selectedDrink();
  const minutes = p === 'focus' ? drink.focusMin : drink.breakMin;
  const durationMs = minutes * 60 * 1000;

  state.phase = p;
  state.timer.running = true;
  state.timer.startedAt = Date.now();
  state.timer.durationMs = durationMs;
  state.timer.remainingMs = durationMs;
  saveLocal();

  tick(true);
  startInterval();
  maybeRequestWakeLock();
  render();
}

function pauseTimer(){
  if(!state.timer.running) return;
  // freeze remainingMs
  state.timer.remainingMs = computeRemainingMs();
  state.timer.running = false;
  state.timer.startedAt = null;
  saveLocal();
  stopInterval();
  render();
}

function resumeTimer(){
  if(state.timer.running) return;
  if(state.phase === 'idle') return;
  state.timer.running = true;
  state.timer.startedAt = Date.now();
  saveLocal();
  startInterval();
  maybeRequestWakeLock();
  render();
}

function stopTimer(){
  state.phase = 'idle';
  state.timer.running = false;
  state.timer.startedAt = null;
  state.timer.durationMs = 0;
  state.timer.remainingMs = 0;
  saveLocal();
  stopInterval();
  render();
}

function skipPhase(){
  if(state.phase === 'focus'){
    completeFocus();
  }else if(state.phase === 'break'){
    // end break without reward
    startPhase('focus');
  }
}

function startInterval(){
  stopInterval();
  intervalId = setInterval(() => tick(false), 250);
}

function stopInterval(){
  if(intervalId){
    clearInterval(intervalId);
    intervalId = null;
  }
}

function computeRemainingMs(){
  if(!state.timer.running || !state.timer.startedAt) return state.timer.remainingMs;
  const elapsed = Date.now() - state.timer.startedAt;
  return clamp(state.timer.remainingMs - elapsed, 0, state.timer.remainingMs);
}

function tick(forceRender){
  if(state.timer.running){
    const remaining = computeRemainingMs();
    // When running, we keep remainingMs as the *original* remaining at resume.
    // So update only UI; on pause/finish we rewrite remainingMs.
    updateTimerUI(remaining);
    if(remaining <= 0){
      onTimerFinished();
      return;
    }
  }else{
    updateTimerUI(state.timer.remainingMs);
  }
  if(forceRender) render();
}

function onTimerFinished(){
  // snap
  state.timer.running = false;
  state.timer.startedAt = null;
  state.timer.remainingMs = 0;
  saveLocal();
  stopInterval();

  if(state.phase === 'focus'){
    completeFocus();
  } else if(state.phase === 'break'){
    startPhase('focus');
  }
}

function completeFocus(){
  const drink = selectedDrink();
  const focusedMinutes = drink.focusMin;

  // day roll
  rollTodayIfNeeded(state);
  state.stats.todayFocusCount += 1;
  state.stats.todayFocusedMinutes += focusedMinutes;

  state.stats.totalFocusCompleted += 1;
  state.beans += drink.beansPerFocus;
  state.stats.lastBrewAt = new Date().toISOString();

  // streak
  const today = todayKey();
  if(state.stats.lastStreakDate === null){
    state.stats.streakDays = 1;
    state.stats.lastStreakDate = today;
  }else if(state.stats.lastStreakDate === today){
    // already counted today
  }else{
    const last = new Date(state.stats.lastStreakDate + 'T00:00:00');
    const now = new Date(today + 'T00:00:00');
    const days = Math.round((now - last) / (24*60*60*1000));
    if(days === 1) state.stats.streakDays += 1;
    else state.stats.streakDays = 1;
    state.stats.lastStreakDate = today;
  }

  unlockBadges();
  saveLocal();

  // Small haptic feedback if available
  if('vibrate' in navigator){
    try{ navigator.vibrate([80, 40, 80]); }catch{}
  }

  // Simple auditory cue
  if(state.prefs.ambientWanted) {
    // quick chime on top of noise
    chime();
  }

  startPhase('break');
}

function unlockBadges(){
  for(const b of BADGES){
    if(b.rule(state)) state.badges[b.id] = true;
  }
}

function updateTimerUI(remainingMs){
  $('timeLeft').textContent = msToClock(remainingMs);
  const duration = state.timer.durationMs || 1;
  const elapsed = clamp(duration - remainingMs, 0, duration);
  const pct = (elapsed / duration) * 100;
  $('progressBar').style.width = `${pct}%`;
}

function render(){
  rollTodayIfNeeded(state);
  renderDrinkGrid();

  $('beans').textContent = String(state.beans);
  $('streak').textContent = String(state.stats.streakDays);
  $('todayFocus').textContent = String(state.stats.todayFocusCount);
  $('todayMinutes').textContent = String(state.stats.todayFocusedMinutes);
  $('lastBrew').textContent = state.stats.lastBrewAt ? new Date(state.stats.lastBrewAt).toLocaleString() : '—';

  renderBadges();

  $('toggleWake').checked = !!state.prefs.wakeLockWanted;
  $('toggleSound').checked = !!state.prefs.ambientWanted;

  const drink = selectedDrink();
  $('drinkLabel').textContent = `${drink.emoji} ${drink.name} • ${drink.focusMin}/${drink.breakMin}`;

  if(state.phase === 'idle'){
    $('phaseLabel').textContent = 'Ready';
    $('microcopy').textContent = 'Pick a drink, then press Start.';
  } else if(state.phase === 'focus'){
    $('phaseLabel').textContent = 'Focus';
    $('microcopy').textContent = 'Stay with one task. When the timer ends, you earn beans.';
  } else {
    $('phaseLabel').textContent = 'Break';
    $('microcopy').textContent = 'Hydrate. Stand up. Let your brain cool down.';
  }

  // Buttons
  $('btnStart').disabled = state.timer.running || state.phase !== 'idle';
  $('btnPause').disabled = state.phase === 'idle';
  $('btnPause').textContent = state.timer.running ? 'Pause' : 'Resume';
  $('btnSkip').disabled = state.phase === 'idle';
  $('btnStop').disabled = state.phase === 'idle';

  // Update timer display on render
  tick(false);
}

function renderDrinkGrid(){
  const grid = $('drinkGrid');
  grid.innerHTML = '';

  for(const d of DRINKS){
    const selected = d.id === state.selectedDrinkId;
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'drink' + (selected ? ' selected' : '');
    el.setAttribute('role','listitem');
    el.setAttribute('aria-pressed', selected ? 'true' : 'false');
    el.innerHTML = `
      <div class="drinkMain">
        <div class="name">${d.name}</div>
        <div class="meta">${d.note}</div>
        <div class="chips" aria-label="Drink recipe">
          <span class="chip">${d.focusMin} min focus</span>
          <span class="chip">${d.breakMin} min break</span>
          <span class="chip good">+${d.beansPerFocus} beans</span>
        </div>
      </div>
      <div class="emoji" aria-hidden="true">${d.emoji}</div>
    `;
    el.addEventListener('click', () => setSelectedDrink(d.id));
    grid.appendChild(el);
  }
}

function renderBadges(){
  const wrap = $('badges');
  wrap.innerHTML = '';
  for(const b of BADGES){
    const el = document.createElement('div');
    const unlocked = !!state.badges[b.id];
    el.className = 'badge' + (unlocked ? ' unlocked' : '');
    el.textContent = unlocked ? `✓ ${b.name}` : b.name;
    wrap.appendChild(el);
  }
}

async function maybeRequestWakeLock(){
  if(!state.prefs.wakeLockWanted) return;
  if(!('wakeLock' in navigator)) return;
  if(document.visibilityState !== 'visible') return;

  try{
    if(wakeLockSentinel) return; // already locked
    wakeLockSentinel = await navigator.wakeLock.request('screen');
    wakeLockSentinel.addEventListener('release', () => {
      wakeLockSentinel = null;
    });
  }catch{
    wakeLockSentinel = null;
  }
}

async function releaseWakeLock(){
  if(wakeLockSentinel){
    try{ await wakeLockSentinel.release(); }catch{}
    wakeLockSentinel = null;
  }
}

function ensureAudio(){
  if(audioCtx) return;
  audioCtx = new (window.AudioContext || window.webkitAudioContext)();

  // Pink-ish noise via filtered white noise
  const bufferSize = 2 * audioCtx.sampleRate;
  const noiseBuffer = audioCtx.createBuffer(1, bufferSize, audioCtx.sampleRate);
  const output = noiseBuffer.getChannelData(0);
  for(let i=0;i<bufferSize;i++) output[i] = Math.random()*2-1;

  const src = audioCtx.createBufferSource();
  src.buffer = noiseBuffer;
  src.loop = true;

  const filter = audioCtx.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.value = 650;
  filter.Q.value = 0.6;

  noiseGain = audioCtx.createGain();
  noiseGain.gain.value = 0.0;

  src.connect(filter);
  filter.connect(noiseGain);
  noiseGain.connect(audioCtx.destination);
  src.start();

  noiseNode = { src, filter };
}

function setAmbient(on){
  state.prefs.ambientWanted = !!on;
  saveLocal();

  if(on){
    ensureAudio();
    audioCtx.resume?.();
    // Fade in
    noiseGain.gain.cancelScheduledValues(audioCtx.currentTime);
    noiseGain.gain.setValueAtTime(noiseGain.gain.value, audioCtx.currentTime);
    noiseGain.gain.linearRampToValueAtTime(0.06, audioCtx.currentTime + 0.35);
  } else {
    if(noiseGain && audioCtx){
      noiseGain.gain.cancelScheduledValues(audioCtx.currentTime);
      noiseGain.gain.setValueAtTime(noiseGain.gain.value, audioCtx.currentTime);
      noiseGain.gain.linearRampToValueAtTime(0.0, audioCtx.currentTime + 0.25);
    }
  }
}

function chime(){
  if(!audioCtx) return;
  const o = audioCtx.createOscillator();
  const g = audioCtx.createGain();
  o.type = 'sine';
  o.frequency.value = 880;
  g.gain.value = 0.0001;
  o.connect(g); g.connect(audioCtx.destination);
  const t = audioCtx.currentTime;
  g.gain.exponentialRampToValueAtTime(0.08, t + 0.02);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.25);
  o.start(t); o.stop(t + 0.27);
}

function openExportDialog(){
  const txt = JSON.stringify(state, null, 2);
  $('exportText').value = txt;
  $('exportDialog').showModal();
}

function openImportDialog(){
  $('importText').value = '';
  $('importDialog').showModal();
}

async function copyText(text){
  try{
    await navigator.clipboard.writeText(text);
    return true;
  }catch{
    // fallback
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try{ document.execCommand('copy'); }catch{}
    ta.remove();
    return true;
  }
}

async function sharePermalink(){
  const payload = encodePermalinkState(state);
  const url = `${location.origin}${location.pathname}#${payload}`;

  // Prefer Web Share when available
  if(navigator.share){
    try{
      await navigator.share({ title: 'Focus Café', text: 'My Focus Café state', url });
      return;
    }catch{}
  }

  await copyText(url);
  $('btnShare').textContent = 'Copied!';
  setTimeout(() => $('btnShare').textContent = 'Share', 900);
}

function resetAll(){
  state = defaultState();
  saveLocal();
  stopTimer();
  setAmbient(false);
  releaseWakeLock();
  // clear URL hash
  history.replaceState(null, '', location.pathname + location.search);
  render();
}

function closeMenuIfOpen(){
  const menu = document.querySelector('.menu');
  if(menu && menu.open) menu.open = false;
}

function bindUI(){
  $('btnStart').addEventListener('click', () => startPhase('focus'));
  $('btnPause').addEventListener('click', () => {
    if(state.timer.running) pauseTimer();
    else resumeTimer();
  });
  $('btnSkip').addEventListener('click', skipPhase);
  $('btnStop').addEventListener('click', stopTimer);

  $('toggleWake').addEventListener('change', async (ev) => {
    state.prefs.wakeLockWanted = ev.target.checked;
    saveLocal();
    if(state.prefs.wakeLockWanted) await maybeRequestWakeLock();
    else await releaseWakeLock();
  });

  $('toggleSound').addEventListener('change', (ev) => {
    setAmbient(ev.target.checked);
  });

  $('btnShare').addEventListener('click', sharePermalink);
  $('btnExport').addEventListener('click', () => { closeMenuIfOpen(); openExportDialog(); });
  $('btnImport').addEventListener('click', () => { closeMenuIfOpen(); openImportDialog(); });
  $('btnReset').addEventListener('click', () => {
    closeMenuIfOpen();
    if(confirm('Reset Focus Café? This clears local data.')) resetAll();
  });

  $('btnCopyExport').addEventListener('click', async () => {
    await copyText($('exportText').value);
    $('btnCopyExport').textContent = 'Copied';
    setTimeout(() => $('btnCopyExport').textContent = 'Copy', 900);
  });

  $('btnImportApply').addEventListener('click', (ev) => {
    ev.preventDefault();
    const raw = $('importText').value.trim();
    try{
      const parsed = JSON.parse(raw);
      state = migrateState(parsed);
      // importing never keeps a running timer
      stopInterval();
      state.phase = 'idle';
      state.timer.running = false;
      state.timer.startedAt = null;
      state.timer.durationMs = 0;
      state.timer.remainingMs = 0;
      saveLocal();
      $('importDialog').close();
      render();
    }catch{
      alert('That JSON could not be parsed.');
    }
  });

  document.addEventListener('visibilitychange', async () => {
    if(document.visibilityState === 'visible'){
      await maybeRequestWakeLock();
    } else {
      // allow the system to release; also proactively release
      await releaseWakeLock();
    }
  });
}

function bootstrap(){
  const fromHash = tryLoadFromHash();
  const fromLocal = loadLocal();
  state = fromHash ?? fromLocal ?? defaultState();

  // Hash import should persist locally (so share links can "seed" someone)
  saveLocal();

  unlockBadges();
  bindUI();
  render();

  // If ambient pref was on, restore but keep quiet until user interaction (browser policies)
  if(state.prefs.ambientWanted){
    // will start when user toggles or presses start; keep UI checked
  }
}

bootstrap();
