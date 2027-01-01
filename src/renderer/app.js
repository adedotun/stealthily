// Hush! — Renderer Process
// AI engine, voice capture, waveform, clipboard watcher, proactive intelligence

'use strict';

// ─── STATE ────────────────────────────────────────────────────────────────────
const state = {
  settings:      {},
  messages:      [],          // full conversation history
  transcript:    [],          // live audio transcript lines
  sessions:      [],          // past session summaries
  isThinking:    false,
  snipeImages:   [],          // v3.5: queue of base64 PNGs from the sniper
  audioContext:  null,
  isCapturing:   false,
  isMicRecording: false,
  localCapture:  null,        // LocalCapture instance while running
  callCaptureWanted: false,   // Audio-panel toggle state
  dictationMode: false,       // mic button reroutes [You] lines to chat input
  proactiveTimer: null,
  lastScreenB64:  null,
  screenAnalysisInFlight: false,
  lastSolvedQuestions: [],
};

// v3.15: one SVG icon set for app chrome (stroke currentColor). Static
// markup in index.html uses the same paths; these cover JS-set labels.
const GM_ICON_HEADPHONES = '<svg class="icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 14v-2a8 8 0 0 1 16 0v2"/><rect x="3" y="14" width="4" height="7" rx="1.5"/><rect x="17" y="14" width="4" height="7" rx="1.5"/></svg>';
const GM_ICON_STOP = '<svg class="icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>';
const GM_ICON_MIC = '<svg class="icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="22"/></svg>';
const GM_ICON_SHRINK = '<svg class="icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3v5H3M16 3v5h5M8 21v-5H3M16 21v-5h5"/></svg>';
const GM_ICON_REFRESH = '<svg class="icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6"/></svg>';
const GM_ICON_EXPAND = '<svg class="icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>';

// ─── INIT ─────────────────────────────────────────────────────────────────────
function handleInit({ settings, sessions, permissions }) {
  state.settings = settings || {};
  state.sessions  = sessions || [];
  applySettings(state.settings);
  renderMemory(state.sessions);
  setStatus(state.settings.apiKey ? 'ready' : 'offline');
  showStartupHints(state.settings, permissions);
  refreshPermissionStatus(permissions);
  populateAudioDevices();
  // v3.5.8: warm the Whisper engine in the background so the first
  // Start Listening picks up in a couple of seconds (see below).
  prewarmTranscription();
  // First run (no AI key yet): greet with the friendly setup wizard.
  if (!state.settings.apiKey && !state.settings.anthropicKey) {
    setTimeout(() => openWizard(), 600);
  }
}

window.ghostmind.on('init', handleInit);

// v3.5: transcription problems are VISIBLE now. Before this, a failing
// engine produced permanent silence behind a healthy-looking CAPTURING bar.
// Errors are throttled: the same error re-appears at most every 30 s.
let lastTxError = { text: '', at: 0 };
window.ghostmind.on('transcription-error', ({ error }) => {
  if (!error) return;
  const now = Date.now();
  if (error === lastTxError.text && now - lastTxError.at < 30000) return;
  lastTxError = { text: error, at: now };
  addMsg('system', `⚠ Transcription problem: ${error}`);
});
let txNoticeShown = false;
window.ghostmind.on('transcription-notice', ({ text }) => {
  if (!text || txNoticeShown) return;
  txNoticeShown = true;
  addMsg('system', `⏳ ${text}`);
});

// System-audio health for the home pill: null = unknown yet, true =
// helper present/capturing, false = failed. Probed once at boot from
// diagnostics, then kept live by the sysaudio-status events below.
var sysAudioReady = null;
(async () => {
  try {
    const d = await window.ghostmind.getDiagnostics();
    if (d && d.sysAudio && sysAudioReady === null) { sysAudioReady = !!d.sysAudio.helper; updatePills(); }
  } catch (_) {}
})();

// System-audio (ScreenCaptureKit) feed for the [Them] track.
// PCM frames go straight into the running capture; status changes are
// logged, and errors are shown (throttled like transcription errors).
let lastSysErr = { text: '', at: 0 };
window.ghostmind.on('sysaudio-pcm', (data) => {
  if (state.localCapture) { try { state.localCapture.feedSystemAudio(data); } catch (_) {} }
});
window.ghostmind.on('sysaudio-status', (st) => {
  if (!st) return;
  alog(`sysaudio: ${st.state}${st.message ? ' — ' + st.message : ''}`);
  if (st.state === 'running') sysAudioReady = true;
  if (st.state === 'error') sysAudioReady = false;
  try { updatePills(); } catch (_) {}
  if (st.state === 'error' && st.message) {
    const now = Date.now();
    if (st.message === lastSysErr.text && now - lastSysErr.at < 30000) return;
    lastSysErr = { text: st.message, at: now };
    addMsg('system', `⚠ System audio: ${st.message}`);
  }
});

// ── v3.8.1: echo suppression ─────────────────────────────────────────────
// With system-audio capture, the call arrives clean as [Them] — but if it
// also plays through speakers, the microphone hears it and transcribes
// the caller's words a second time, as [You]. The old guard only warned
// about this; the transcript kept the wrong attribution. Now the [You]
// copy is dropped when it matches a recent [Them] line, and if the echo
// landed first, the incoming [Them] line relabels it in place. [Them]
// always wins: it is the direct feed; the mic copy is only the echo.
const recentYouLines = [];   // { text, raw, el, idx, t }
function echoSim(a, b) {
  const aw = wordSet(a), bw = wordSet(b);
  if (aw.size < 4 || bw.size < 4) return 0;
  let inter = 0;
  aw.forEach(w => { if (bw.has(w)) inter++; });
  return inter / Math.min(aw.size, bw.size);
}
function pruneEchoState(now) {
  while (themRecent.length && now - themRecent[0].t > 6000) themRecent.shift();
  while (recentYouLines.length && now - recentYouLines[0].t > 8000) recentYouLines.shift();
}
// Returns 'drop', 'relabel' or 'keep' for an incoming final line.
function echoVerdict(line) {
  const now = Date.now();
  pruneEchoState(now);
  if (line.startsWith('[You]')) {
    const text = line.replace(/^\[You\]\s*/, '');
    for (const th of themRecent) {
      if (echoSim(text, th.text) >= 0.65) return 'drop';
    }
    return 'keep';
  }
  if (line.startsWith('[Them]')) {
    const text = line.replace(/^\[Them\]\s*/, '');
    for (let i = recentYouLines.length - 1; i >= 0; i--) {
      const y = recentYouLines[i];
      if (echoSim(text, y.text) >= 0.65) {
        // Relabel the echo in place: stored line, its sentence span
        // (v3.11 turns hold one .t-sent span per sentence), and the
        // plain-text mirror in the Audio panel.
        state.transcript[y.idx] = line;
        if (y.sentEl && y.sentEl.isConnected) gmRelabelSentence(y, text);
        const all = document.getElementById('transcript-all');
        if (all && y.raw) all.textContent = all.textContent.replace(y.raw, line);
        recentYouLines.splice(i, 1);
        return 'relabel';
      }
    }
  }
  return 'keep';
}

window.ghostmind.on('external-transcript', ({ line, partial, speaker }) => {
  if (!line) return;

  // v3.2 live partials: provisional words for an utterance still being
  // spoken — shown dimmed in the transcript bar, never stored, and
  // cleared when the final segment for that speaker lands.
  // v3.11: the partial is a faded tail inside the speaker's open turn
  // (gmShowLiveTail), not a detached line; the final clears it.
  if (partial) {
    gmShowLiveTail(line, speaker);
    document.getElementById('transcript-bar').classList.add('visible');
    return;
  }
  gmClearLiveTail(speaker);

  // Dictation mode (mic button): your own lines go to the chat input
  // instead of the call transcript, and auto-send when you stop.
  if (state.dictationMode && line.startsWith('[You]')) {
    const text = line.replace(/^\[You\]\s*/, '');
    chatInput.value = (chatInput.value ? chatInput.value + ' ' : '') + text;
    chatInput.style.height = 'auto';
    chatInput.style.height = Math.min(chatInput.scrollHeight, 100) + 'px';
    return;
  }

  document.getElementById('capture-bar').classList.add('visible');
  document.getElementById('capture-label').textContent = 'CAPTURING · LOCAL WHISPER';
  document.getElementById('audio-badge').classList.add('visible');
  document.getElementById('transcript-bar').classList.add('visible');
  setStatus('listening');

  state.isCapturing = true;
  // v3.8.1: echo suppression — a [You] line matching the caller feed is
  // speaker echo, not the user (see echoVerdict above).
  const verdict = echoVerdict(line);
  if (verdict === 'drop') {
    try { alog('echo: dropped a [You] line matching the caller feed'); } catch (_) {}
    return;
  }
  if (verdict === 'keep') {
    state.transcript.push(line);
    const el = addTranscriptLine(line);
    if (line.startsWith('[You]')) {
      recentYouLines.push({ text: line.replace(/^\[You\]\s*/, ''), raw: line, el, sentEl: el && el.__sent ? el.__sent : null, idx: state.transcript.length - 1, t: Date.now() });
      if (recentYouLines.length > 6) recentYouLines.shift();
    }
  }
  processTranscriptLine(line);
  trackEchoAndChips(line);

  if (state.transcript.length % 6 === 0 && state.settings.proactiveMode) {
    triggerProactiveInsight();
  }
  if (state.transcript.length % 12 === 0) {
    updateLiveSummary();
  }
});

// Sidecar state from main: true = Whisper sidecar process is up.
// Capture start/stop itself is driven from this renderer.
window.ghostmind.on('external-state', ({ active }) => {
  const btn = document.getElementById('local-transcription-toggle-btn');
  if (btn && state.callCaptureWanted) {
    btn.innerHTML = GM_ICON_MIC + '<span>' + (active ? 'Stop Transcription' : 'Start Transcription') + '</span>';
    btn.style.color = active ? 'var(--amber)' : 'var(--acid)';
  }
  if (state.callCaptureWanted) syncHomeListen(active);
});

// Fetch initial data immediately on load to prevent race condition in packaged app
async function fetchInitialData() {
  try {
    const settings = await window.ghostmind.getSettings();
    const sessions = await window.ghostmind.getSessions();
    const permissions = await window.ghostmind.getPermissions();
    handleInit({ settings, sessions, permissions });
  } catch (e) {
    console.error('Error fetching initial data:', e);
  }
}
fetchInitialData();

async function refreshPermissionStatus(permissions) {
  const el = document.getElementById('perm-screen-status');
  if (!el) return;
  const perms = permissions || await window.ghostmind.getPermissions();
  const status = perms?.screen || 'unknown';
  el.textContent = status.toUpperCase();
  el.style.color = status === 'granted' ? 'var(--acid)' : 'var(--amber)';
}

document.getElementById('open-screen-settings-btn')?.addEventListener('click', () => {
  window.ghostmind.openScreenSettings();
});

function showStartupHints(settings, permissions) {
  if (!settings.apiKey) {
    addMsg('system', '⚠ No API key — go to Settings, add your Anthropic key, and click Save');
  }
  if (permissions?.screen && permissions.screen !== 'granted') {
    const appName = 'Electron'; // dev mode; packaged app shows as Hush!
    addMsg('system',
      `⚠ Screen Recording not granted (status: ${permissions.screen}). ` +
      `Enable "${appName}" in System Settings → Privacy & Security → Screen Recording, then restart.`);
  }
}

window.ghostmind.on('permission-needed', ({ type, status }) => {
  if (type === 'screen') {
    addMsg('system',
      `⚠ Screen Recording required for snipe & audio (status: ${status}). ` +
      'Open System Settings → Privacy & Security → Screen Recording, enable Electron, then restart.');
  }
});

window.ghostmind.on('focus-input', () => {
  switchTab('chat');
  document.getElementById('chat-input').focus();
});

// Memory search (v3.2): filter the session list as you type.
document.getElementById('memory-search')?.addEventListener('input', () => {
  renderMemory(state.sessions);
});

// ─── LIVE SUMMARY + POST-CALL MAGIC (v3.1) ───────────────────────────────────
// A running "so far" line in the transcript bar, refreshed every 12 lines,
// and — when a call ends — an automatic summary + follow-up email draft.
let summaryBusy = false;
async function updateLiveSummary() {
  if (summaryBusy || !state.settings?.apiKey || state.transcript.length < 6) return;
  summaryBusy = true;
  try {
    const data = await window.ghostmind.sendAIRequest({
      messages: [{ role: 'user', content: state.transcript.slice(-40).join('\n') }],
      model: gmSmallModel(),
      systemPrompt: 'Summarize this call transcript so far in ONE friendly sentence (max 25 words) starting with "So far:". Plain words, no preamble.',
      maxTokens: 90,
    });
    const text = data.content?.[0]?.text?.trim();
    const el = document.getElementById('live-summary');
    if (text && el) { el.textContent = '🧭 ' + text; el.style.display = 'block'; }
  } catch (_) {}
  summaryBusy = false;
}

let postCallBusy = false;
async function generatePostCall() {
  if (postCallBusy || !state.settings?.apiKey || state.transcript.length < 4) return;
  postCallBusy = true;
  try {
    const transcript = state.transcript.slice(-80).join('\n');
    const data = await window.ghostmind.sendAIRequest({
      messages: [{ role: 'user', content: transcript }],
      model: gmModelFor(gmProvider()),
      systemPrompt: 'You are Hush!. From the call transcript, reply with exactly two sections headed "SUMMARY" and "EMAIL". SUMMARY: 3-5 short bullet lines (decisions, key points, action items with owners). EMAIL: a short, warm follow-up email the user could send (subject line first, then 3-5 sentences, sign off as the user). Plain language. No other text.',
      maxTokens: 700,
    });
    const text = data.content?.[0]?.text?.trim();
    if (!text) return;
    const idx = text.indexOf('EMAIL');
    const summary = (idx >= 0 ? text.slice(0, idx) : text).replace(/^SUMMARY\s*/i, '').trim();
    const email = idx >= 0 ? text.slice(idx).replace(/^EMAIL\s*/i, '').trim() : '';

    const wrap = document.createElement('div');
    wrap.className = 'msg system';
    const card = document.createElement('div');
    card.className = 'postcall-card';
    const h1 = document.createElement('h4'); h1.textContent = '📋 Call summary';
    const p1 = document.createElement('div'); p1.textContent = summary;
    card.appendChild(h1); card.appendChild(p1);
    if (email) {
      const h2 = document.createElement('h4'); h2.textContent = '✉️ Follow-up email draft';
      const p2 = document.createElement('div'); p2.textContent = email;
      card.appendChild(h2); card.appendChild(p2);
    }
    const actions = document.createElement('div');
    actions.className = 'pc-actions';
    const mkBtn = (label, getText) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.addEventListener('click', () => {
        navigator.clipboard.writeText(getText()).catch(() => {});
        b.textContent = 'Copied ✓';
        setTimeout(() => { b.textContent = label; }, 1500);
      });
      return b;
    };
    actions.appendChild(mkBtn('Copy summary', () => summary));
    if (email) actions.appendChild(mkBtn('Copy email', () => email));
    card.appendChild(actions);
    wrap.appendChild(card);
    const messages = document.getElementById('messages');
    messages.appendChild(wrap);
    messages.scrollTop = messages.scrollHeight;
  } catch (_) {}
  postCallBusy = false;
}

// ─── FRIENDLY HOME BAR + SETUP WIZARD (v3.0) ─────────────────────────────────
function syncHomeListen(active) {
  const b = document.getElementById('home-listen-btn');
  if (!b) return;
  b.innerHTML = active ? GM_ICON_STOP + '<span>Stop</span>' : GM_ICON_HEADPHONES + '<span>Listen</span>';
  b.classList.toggle('listening', !!active);
  const call = document.getElementById('pill-call');
  if (call) {
    call.classList.toggle('live', !!active);
    if (active) call.classList.add('ok');
  }
}

function updatePills() {
  const mic  = document.getElementById('pill-mic');
  const call = document.getElementById('pill-call');
  const ai   = document.getElementById('pill-ai');
  if (ai) {
    // v3.4: the AI pill tells the truth — green only after a real probe
    // request succeeded (see checkAIConnection below). Before the first
    // probe completes it falls back to "a key exists".
    ai.classList.toggle('ok', aiProbe.state === 'ok' || (aiProbe.state === 'unknown' && !!(state.settings && state.settings.apiKey)));
    ai.classList.toggle('bad', aiProbe.state === 'fail');
    ai.classList.toggle('checking', aiProbe.state === 'checking');
    ai.title = aiProbe.state === 'ok' ? `AI verified — ${aiProbe.model} answered in ${aiProbe.ms}ms`
      : aiProbe.state === 'fail' ? `AI check failed: ${aiProbe.error}`
      : aiProbe.state === 'checking' ? 'Checking the AI connection…'
      : 'AI connection not verified yet';
  }
  const youSel  = document.getElementById('s-you-device');
  if (mic  && youSel)  mic.classList.toggle('ok', youSel.options.length > 0);
  if (call) {
    call.classList.toggle('ok', sysAudioReady === true);
    call.classList.toggle('bad', sysAudioReady === false);
    call.title = sysAudioReady === false
      ? 'System audio capture hit a problem — open Settings → Transcription for details'
      : 'Call audio comes from your Mac\u2019s system audio — nothing to install or route';
  }
}

document.getElementById('home-listen-btn')?.addEventListener('click', () => {
  document.getElementById('local-transcription-toggle-btn')?.click();
});
document.getElementById('home-setup-btn')?.addEventListener('click', () => openWizard());

// ─── v3.4: TRUTHFUL AI PILL, LIVE MODEL LIST, DIAGNOSTICS ────────────────────
let aiProbe = { state: 'unknown', model: '', ms: 0, error: '', at: 0 };

async function checkAIConnection(force = false) {
  if (!state.settings || !state.settings.apiKey) {
    aiProbe = { state: 'unknown', model: '', ms: 0, error: '', at: Date.now() };
    updatePills();
    return;
  }
  if (!force && aiProbe.state === 'ok' && Date.now() - aiProbe.at < 30000) return;
  aiProbe = { ...aiProbe, state: 'checking' };
  updatePills();
  try {
    const r = await window.ghostmind.checkAI();
    aiProbe = r.ok
      ? { state: 'ok', model: r.model || '', ms: r.ms || 0, error: '', at: Date.now() }
      : { state: 'fail', model: r.model || '', ms: 0, error: r.error || 'Unknown error', at: Date.now() };
  } catch (e) {
    aiProbe = { state: 'fail', model: '', ms: 0, error: e.message, at: Date.now() };
  }
  updatePills();
}

async function populateModels() {
  const sel = document.getElementById('s-model');
  if (!sel) return;
  try {
    let models = await window.ghostmind.listModels();
    const meta = GM_PROVIDERS[gmProvider()] || GM_PROVIDERS.anthropic;
    // The live list is read from saved settings, so right after a
    // provider switch (before Save) it can still describe the previous
    // provider. If none of it matches this provider's family, ignore it.
    if (models && models.length && meta.family && !models.some(m => meta.family.test(m.id))) models = null;
    if (!models || !models.length) {
      // No live list (no key yet / offline): fall back to the active
      // provider's built-in defaults so the picker is never stale.
      const fb = [];
      if (meta.models) for (const id of meta.models) fb.push({ id, name: id });
      if (meta.def && !fb.some(m => m.id === meta.def)) fb.push({ id: meta.def, name: meta.def });
      if (meta.small && meta.small !== meta.def && !fb.some(m => m.id === meta.small)) fb.push({ id: meta.small, name: meta.small });
      if (!fb.length) return;
      models = fb;
    } else if (meta.models) {
      // Presets with a known static list (DeepSeek) always offer it,
      // even if the live list came back partial.
      for (const id of meta.models) if (!models.some(m => m.id === id)) models.push({ id, name: id });
    }
    const current = gmModelFor(gmProvider()) || sel.value;
    sel.innerHTML = '';
    for (const m of models.slice(0, 12)) {
      const o = document.createElement('option');
      o.value = m.id;
      o.textContent = m.name === m.id ? m.id : `${m.name} — ${m.id}`;
      sel.appendChild(o);
    }
    if (current && ![...sel.options].some(o => o.value === current)) {
      const o = document.createElement('option');
      o.value = current;
      o.textContent = `${current} (saved)`;
      sel.prepend(o);
    }
    if (current) sel.value = current;
  } catch (_) {}
}

document.getElementById('run-checks-btn')?.addEventListener('click', async () => {
  const box = document.getElementById('diag-results');
  if (!box) return;
  box.style.display = 'block';
  box.innerHTML = '';
  const mkRow = (icon, title, hint) => {
    const row = document.createElement('div');
    row.className = 'diag-row';
    const ico = document.createElement('span');
    ico.className = 'diag-ico';
    ico.textContent = icon;
    const body = document.createElement('span');
    body.textContent = title;
    if (hint) {
      const h = document.createElement('span');
      h.className = 'diag-hint';
      h.textContent = hint;
      body.appendChild(h);
    }
    row.appendChild(ico);
    row.appendChild(body);
    box.appendChild(row);
  };
  mkRow('⏳', 'Running checks…', '');

  const hasKey = !!(state.settings && state.settings.apiKey);
  const probe = hasKey ? await window.ghostmind.checkAI().catch(e => ({ ok: false, error: e.message })) : { ok: false, error: 'No key' };
  if (probe.ok) checkAIConnection(true);

  let devs = [];
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    devs = all.filter(d => d.kind === 'audioinput');
  } catch (_) {}
  const diag = await window.ghostmind.getDiagnostics().catch(() => null);

  box.innerHTML = '';
  mkRow(hasKey ? '✅' : '❌', 'API key saved', hasKey ? '' : 'Add your Anthropic key in Settings, then Save.');
  mkRow(probe.ok ? '✅' : '❌', probe.ok ? `AI answers — ${probe.model} in ${probe.ms}ms` : 'AI is not answering', probe.ok ? '' : (probe.error || ''));
  mkRow(devs.length ? '✅' : '❌', devs.length ? `Microphone found — ${devs.length} input device${devs.length === 1 ? '' : 's'}` : 'No microphone found', devs.length ? '' : 'Check the macOS Microphone permission, and that a mic is connected.');
  mkRow(diag && diag.sysAudio && diag.sysAudio.helper ? '✅' : '❌', 'Call audio — Mac system audio', diag && diag.sysAudio && diag.sysAudio.helper ? '' : 'The system-audio helper is missing from this build, so the other side of calls cannot be captured.');
  if (diag) {
    const eng = diag.engine || {};
    const engOk = eng.bundled || (eng.python && eng.sidecar);
    mkRow(engOk ? '✅' : '❌', eng.bundled ? 'Transcription engine — bundled binary' : 'Transcription engine — Python sidecar', engOk ? '' : 'Run: npm run setup:sidecar (README install guide).');
    const si = diag.secureInput || {};
    mkRow(si.available ? '✅' : '⚠️', si.available ? `Secure input — ${si.enabled ? 'ON (this window is focused)' : 'ready, engages when this window is focused'}` : 'Secure input unavailable', si.available ? '' : 'The native helper is missing from this build; keystrokes typed here are not shielded from event taps.');
  }
});

// ─── v3.4: ECHO GUARD + LIVE SUGGESTION CHIPS ────────────────────────────────
const themRecent = [];
let lastEchoWarnAt = 0;
let chipsTimer = null;

function wordSet(t) {
  return new Set(t.toLowerCase().replace(/[^a-z0-9\s]/g, '').split(/\s+/).filter(w => w.length > 2));
}

function trackEchoAndChips(line) {
  const now = Date.now();
  if (line.startsWith('[Them]')) {
    const text = line.replace(/^\[Them\]\s*/, '');
    themRecent.push({ text, t: now });
    while (themRecent.length && now - themRecent[0].t > 5000) themRecent.shift();
    if (text.includes('?')) showSuggestChips();
    return;
  }
  if (line.startsWith('[You]')) {
    const yw = wordSet(line.replace(/^\[You\]\s*/, ''));
    if (yw.size < 4) return;
    for (const th of themRecent) {
      const tw = wordSet(th.text);
      if (!tw.size) continue;
      let inter = 0;
      yw.forEach(w => { if (tw.has(w)) inter++; });
      const sim = inter / Math.max(yw.size, tw.size);
      if (sim >= 0.7 && now - lastEchoWarnAt > 60000) {
        lastEchoWarnAt = now;
        addMsg('system', '⚠ Echo check: your microphone seems to be picking up the caller through your speakers. Headphones fix this.');
        break;
      }
    }
  }
}

function showSuggestChips() {
  const box = document.getElementById('suggest-chips');
  if (!box) return;
  box.innerHTML = '';
  const chips = [
    ['Draft my reply', 'Draft my reply to the caller'],
    ['Explain that', 'Explain what the caller just said, simply and briefly'],
    ['Summarize so far', 'Summarize the call so far'],
  ];
  for (const [label, prompt] of chips) {
    const b = document.createElement('button');
    b.className = 'schip';
    b.textContent = label;
    b.addEventListener('click', () => { hideSuggestChips(); askAI(prompt); });
    box.appendChild(b);
  }
  box.classList.add('visible');
  clearTimeout(chipsTimer);
  chipsTimer = setTimeout(hideSuggestChips, 25000);
}

function hideSuggestChips() {
  const box = document.getElementById('suggest-chips');
  if (box) { box.classList.remove('visible'); box.innerHTML = ''; }
}

// ─── v3.4: COMPACT MODE, EXPORT, ASK-MY-CALLS ────────────────────────────────
document.getElementById('home-compact-btn')?.addEventListener('click', () => {
  const on = document.body.classList.toggle('compact');
  const btn = document.getElementById('home-compact-btn');
  if (btn) btn.innerHTML = (on ? GM_ICON_EXPAND : GM_ICON_SHRINK) + '<span>' + (on ? 'Expand' : 'Compact') + '</span>';
  if (on) document.getElementById('transcript-bar')?.classList.add('visible');
  try { window.ghostmind.resizeWindow(window.innerWidth, on ? 320 : 700); } catch (_) {}
});

document.getElementById('export-session-btn')?.addEventListener('click', async () => {
  const lines = [`# Hush! session — ${new Date().toLocaleString()}`];
  if (state.transcript.length) {
    lines.push('', '## Call transcript', '', ...state.transcript);
  }
  const chat = (state.messages || []).filter(m => typeof m.content === 'string');
  if (chat.length) {
    lines.push('', '## Chat', '');
    for (const m of chat) lines.push(`**${m.role === 'user' ? 'You' : 'Hush!'}:** ${m.content}`, '');
  }
  try {
    const r = await window.ghostmind.exportSession(lines.join('\n'));
    addMsg('system', `⬇ Session exported to ${r.path}`);
    switchTab('chat');
  } catch (e) {
    addMsg('system', `✗ Export failed: ${e.message}`);
  }
});

document.getElementById('ask-calls-btn')?.addEventListener('click', async () => {
  const input = document.getElementById('ask-calls-input');
  const out = document.getElementById('ask-calls-answer');
  const q = (input?.value || '').trim();
  if (!q || !out) return;
  out.style.display = 'block';
  if (!state.sessions || !state.sessions.length) {
    out.textContent = 'No saved sessions yet — have a call, save the session, then ask about it here.';
    return;
  }
  out.textContent = 'Thinking…';
  try {
    const ctx = state.sessions.map(s => `- ${s.date}: ${s.summary}`).join('\n');
    const data = await window.ghostmind.sendAIRequest({
      messages: [{ role: 'user', content: `Here are summaries of my past Hush! sessions:\n\n${ctx}\n\nQuestion: ${q}\n\nAnswer using only these summaries. If they don't cover the question, say so plainly.` }],
      model: gmSmallModel(),
      maxTokens: 600,
    });
    out.innerHTML = renderMarkdown(data.content?.[0]?.text || 'No answer.');
  } catch (e) {
    out.textContent = `✗ ${e.message}`;
  }
});

// Wizard ---------------------------------------------------------------
let wizStep = 1;
function wizShow(step) {
  wizStep = step;
  document.querySelectorAll('.wiz-step').forEach(el => {
    el.classList.toggle('active', Number(el.dataset.step) === step);
  });
  const dots = document.getElementById('wiz-dots');
  if (dots) dots.textContent = [1, 2, 3, 4].map(i => (i === step ? '●' : '○')).join(' ');
}
function openWizard() {
  const w = document.getElementById('wizard');
  if (!w) return;
  const keyInput = document.getElementById('wiz-key');
  if (keyInput && state.settings?.apiKey) keyInput.value = state.settings.apiKey;
  w.classList.add('open');
  wizShow(1);
}
function closeWizard() {
  document.getElementById('wizard')?.classList.remove('open');
  stopWizTest();
}

let wizStream = null, wizRaf = null;
function stopWizTest() {
  if (wizRaf) cancelAnimationFrame(wizRaf);
  wizRaf = null;
  if (wizStream) { wizStream.getTracks().forEach(t => t.stop()); wizStream = null; }
  const fill = document.getElementById('wiz-level-fill');
  if (fill) fill.style.width = '0%';
}

async function wizFillDevices() {
  try {
    try {
      const tmp = await navigator.mediaDevices.getUserMedia({ audio: true });
      tmp.getTracks().forEach(t => t.stop());
    } catch (_) {}
    const devices = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput');
    const sel = document.getElementById('wiz-you');
    if (sel) {
      sel.innerHTML = '';
      devices.forEach((d, i) => {
        const opt = document.createElement('option');
        opt.value = d.deviceId;
        opt.textContent = d.label || `Microphone ${i + 1}`;
        sel.appendChild(opt);
      });
      const r = resolveYouDeviceId(devices, state.settings?.youDeviceId);
      if (r) sel.value = r;
    }
  } catch (e) { console.warn('Wizard device list failed', e); }
}

async function wizSave(patch) {
  const current = (await window.ghostmind.getSettings()) || {};
  const merged = { ...current, ...(state.settings || {}), ...patch };
  await window.ghostmind.saveSettings(merged);
  state.settings = merged;
  applySettings(merged);
  return merged;
}

document.getElementById('wiz-start-btn')?.addEventListener('click', () => wizShow(2));
document.getElementById('wiz-skip-1')?.addEventListener('click', closeWizard);
document.getElementById('wiz-skip-2')?.addEventListener('click', () => { wizFillDevices(); wizShow(3); });
document.getElementById('wiz-skip-3')?.addEventListener('click', () => wizShow(4));
document.getElementById('wiz-key-btn')?.addEventListener('click', async () => {
  const key = document.getElementById('wiz-key').value.trim();
  if (key) await wizSave({ apiKey: key, anthropicKey: key });
  await wizFillDevices();
  wizShow(3);
});
document.getElementById('wiz-test-btn')?.addEventListener('click', async () => {
  stopWizTest();
  try {
    const deviceId = document.getElementById('wiz-you').value;
    wizStream = await navigator.mediaDevices.getUserMedia({
      audio: deviceId ? { deviceId: { exact: deviceId } } : true,
    });
    const ctx = new AudioContext();
    const src = ctx.createMediaStreamSource(wizStream);
    const an = ctx.createAnalyser();
    an.fftSize = 512;
    src.connect(an);
    const buf = new Uint8Array(an.fftSize);
    const fill = document.getElementById('wiz-level-fill');
    const started = Date.now();
    const tick = () => {
      an.getByteTimeDomainData(buf);
      let sum = 0;
      for (const v of buf) { const d = (v - 128) / 128; sum += d * d; }
      const rms = Math.sqrt(sum / buf.length);
      if (fill) fill.style.width = Math.min(100, Math.round(rms * 260)) + '%';
      if (Date.now() - started < 6000) { wizRaf = requestAnimationFrame(tick); }
      else { stopWizTest(); ctx.close(); }
    };
    tick();
  } catch (e) {
    addMsg('system', '⚠ Microphone test failed — check the Microphone permission in macOS Settings');
  }
});
document.getElementById('wiz-sound-btn')?.addEventListener('click', async () => {
  stopWizTest();
  const you  = document.getElementById('wiz-you').value;
  await wizSave({ youDeviceId: you, transcriptionMethod: 'local' });
  wizShow(4);
});
document.getElementById('wiz-finish-btn')?.addEventListener('click', () => {
  closeWizard();
  addMsg('system', 'You are all set — tap Listen whenever a call begins');
});

// ─── SETTINGS ─────────────────────────────────────────────────────────────────
// Themes are pure CSS-variable sets in index.html keyed by data-theme.
function applyTheme(name) {
  document.documentElement.setAttribute('data-theme', name || 'obsidian');
}

// ─── v3.12 PROVIDERS + NEW SESSION ────────────────────────────────────────────
const GM_PROVIDERS = {
  anthropic: { small: 'claude-haiku-5-5', def: 'claude-sonnet-5-5', keyLabel: 'Anthropic API Key', family: /^claude-/,  ph: 'sk-ant-api03-...' },
  openai:    { small: 'gpt-5-mini',       def: 'gpt-5.1',          keyLabel: 'OpenAI API Key',    ph: 'sk-...',  family: /^(gpt-|o[0-9]|chatgpt)/ },
  gemini:    { small: 'gemini-2.5-flash', def: 'gemini-2.5-pro',   keyLabel: 'Google AI API Key', ph: 'AIza...', family: /^gemini/ },
  deepseek:  { small: 'deepseek-chat',    def: 'deepseek-chat',    keyLabel: 'DeepSeek API Key',  ph: 'sk-...',  family: /^deepseek-/, models: ['deepseek-chat', 'deepseek-reasoner'] },
  custom:    { small: '',                 def: '',                 keyLabel: 'API Key (optional for local servers)', ph: 'sk-... (blank for Ollama)' },
};
function gmProvider() { return (state.settings && state.settings.provider) || 'anthropic'; }
function gmSmallModel() {
  const meta = GM_PROVIDERS[gmProvider()];
  return (meta && meta.small) || gmModelFor(gmProvider()) || 'claude-haiku-5-5';
}
function gmKeyFor(p) {
  const s = state.settings || {};
  if (s.keys && s.keys[p]) return s.keys[p];
  return p === 'anthropic' ? (s.apiKey || '') : '';
}
function gmModelFor(p) {
  const s = state.settings || {};
  if (p === 'anthropic') return s.model || GM_PROVIDERS.anthropic.def;
  const meta = GM_PROVIDERS[p];
  const saved = s.models && s.models[p];
  // A saved id from another provider's family (e.g. a Claude id left
  // under DeepSeek) falls back to the provider default, mirroring
  // resolveModel in the main process.
  if (saved && (!meta || !meta.family || meta.family.test(saved))) return saved;
  return (meta && meta.def) || saved || '';
}
function gmSyncProviderUI(s) {
  s = s || state.settings || {};
  const sel = document.getElementById('s-provider');
  const p = (sel && sel.value) || s.provider || 'anthropic';
  const meta = GM_PROVIDERS[p] || GM_PROVIDERS.anthropic;
  const lbl = document.getElementById('s-apikey-label');
  if (lbl) lbl.textContent = meta.keyLabel;
  const key = document.getElementById('s-apikey');
  if (key) { key.value = gmKeyFor(p); key.placeholder = meta.ph; }
  const row = document.getElementById('s-baseurl-row');
  if (row) row.style.display = p === 'custom' ? '' : 'none';
  const bu = document.getElementById('s-baseurl');
  if (bu && document.activeElement !== bu) bu.value = s.baseUrl || '';
  const m = document.getElementById('s-model');
  if (m) { const mv = gmModelFor(p); if (mv) m.value = mv; }
}
// New session: wipe the context the AI actually sees. state.messages is
// the history sent with every request — including the model's own earlier
// refusals, which is exactly what makes a stuck conversation keep
// refusing. An auto-draft of the old conversation is saved first
// (v3.5.3), so nothing is lost. The live call transcript stays: it is
// the current call, not chat history.
function startNewSession() {
  try { pushAutoDraft(); } catch (_) {}
  state.messages = [];
  const box = document.getElementById('messages');
  if (box) box.innerHTML = '';
  const ls = document.getElementById('live-summary');
  if (ls) ls.textContent = '';
  addMsg('system', 'New session — the previous conversation has been cleared, so the AI starts fresh from your next message.');
}

function applySettings(s) {
  const sid = v => document.getElementById(v);
  const provSel0 = sid('s-provider'); if (provSel0) provSel0.value = s.provider || 'anthropic';
  gmSyncProviderUI(s);
  sid('s-localmodel').value = s.localModel || 'base.en';
  sid('s-model').value     = gmModelFor(s.provider || 'anthropic') || 'claude-sonnet-5-5';
  sid('s-system').value    = s.systemPrompt || '';
  setHotkeyField(sid('s-hotkey'), s.hotkey || 'CommandOrControl+Shift+G');
  setHotkeyField(sid('s-snipe-hotkey'), s.snipeHotkey || 'CommandOrControl+Shift+S');
  sid('s-watch').value     = s.watchInterval || 0;
  sid('s-position').value  = s.position  || 'bottom-right';
  sid('s-opacity').value   = s.opacity   || 0.97;
  sid('s-theme').value     = s.theme     || 'obsidian';
  applyTheme(s.theme || 'obsidian');
  if (s.proactiveMode) document.getElementById('t-proactive').classList.add('on');
  const copilotVal = s.copilotAutoAnswer !== undefined ? s.copilotAutoAnswer : true;
  if (copilotVal) document.getElementById('t-copilot').classList.add('on');
  else document.getElementById('t-copilot').classList.remove('on');
  
  const pcVal = s.promptCaching !== undefined ? s.promptCaching : true;
  if (pcVal) document.getElementById('t-promptcaching').classList.add('on');
  else document.getElementById('t-promptcaching').classList.remove('on');

  if (s.deepThinking) document.getElementById('t-deepthinking').classList.add('on');
  else document.getElementById('t-deepthinking').classList.remove('on');

  if (s.codeOnlyMode) document.getElementById('t-codeonly').classList.add('on');
  else document.getElementById('t-codeonly').classList.remove('on');

  // Auto-collapse is opt-in (default off): the window stays open until
  // the user collapses it with the collapse button.
  if (s.autoCollapse) document.getElementById('t-autocollapse').classList.add('on');
  else document.getElementById('t-autocollapse').classList.remove('on');

  if (s.fadeWhenIdle) document.getElementById('t-fade').classList.add('on');
  else document.getElementById('t-fade').classList.remove('on');

  if (s.clipboardWatcher !== false) document.getElementById('t-clipboard').classList.add('on');
  else document.getElementById('t-clipboard').classList.remove('on');

  // Device dropdowns are populated async by populateAudioDevices();
  // apply the saved picks once options exist.
  if (s.youDeviceId)  sid('s-you-device').value  = s.youDeviceId;
  syncDepthSeg();
  updatePills();
  checkAIConnection();
  populateModels();
}

document.getElementById('save-settings-btn').addEventListener('click', async () => {
  const prov = document.getElementById('s-provider').value;
  const keyVal = document.getElementById('s-apikey').value.trim();
  const modelVal = document.getElementById('s-model').value;
  const keys = { ...((state.settings && state.settings.keys) || {}) };
  keys[prov] = keyVal;
  const models = { ...((state.settings && state.settings.models) || {}) };
  if (prov !== 'anthropic') models[prov] = modelVal;
  const s = {
    ...state.settings,
    provider:      prov,
    keys,
    models,
    baseUrl:       ((document.getElementById('s-baseurl') || {}).value || '').trim(),
    apiKey:        keys.anthropic || '',
    transcriptionMethod: 'local',
    localModel:    document.getElementById('s-localmodel').value,
    youDeviceId:   document.getElementById('s-you-device').value,
    model:         prov === 'anthropic' ? modelVal : ((state.settings && state.settings.model) || 'claude-sonnet-5-5'),
    systemPrompt:  document.getElementById('s-system').value.trim(),
    hotkey:        document.getElementById('s-hotkey').dataset.accel || 'CommandOrControl+Shift+G',
    snipeHotkey:   document.getElementById('s-snipe-hotkey').dataset.accel || 'CommandOrControl+Shift+S',
    watchInterval: (() => {
      const v = parseInt(document.getElementById('s-watch').value) || 0;
      return v === 0 ? 0 : Math.max(30, v);
    })(),
    position:      document.getElementById('s-position').value,
    theme:         document.getElementById('s-theme').value,
    opacity:       parseFloat(document.getElementById('s-opacity').value) || 0.97,
    proactiveMode: document.getElementById('t-proactive').classList.contains('on'),
    copilotAutoAnswer: document.getElementById('t-copilot').classList.contains('on'),
    promptCaching: document.getElementById('t-promptcaching').classList.contains('on'),
    deepThinking: document.getElementById('t-deepthinking').classList.contains('on'),
    codeOnlyMode: document.getElementById('t-codeonly').classList.contains('on'),
    autoCollapse: document.getElementById('t-autocollapse').classList.contains('on'),
    fadeWhenIdle: document.getElementById('t-fade').classList.contains('on'),
    answerDepth: (state.settings && state.settings.answerDepth) || 'standard',
    clipboardWatcher: document.getElementById('t-clipboard').classList.contains('on'),
  };
  await window.ghostmind.saveSettings(s);
  state.settings = s;
  checkAIConnection(true);
  populateModels();
  setStatus((prov === 'custom' ? !!s.baseUrl : !!keyVal) ? 'ready' : 'offline');
  showSettingsSaved();
});

// v3.15 answer depth: segmented control beside the Ask row. Applies
// from the next answer and persists immediately.
function syncDepthSeg() {
  const cur = (state.settings && state.settings.answerDepth) || 'standard';
  document.querySelectorAll('#depth-seg button').forEach(b => {
    b.classList.toggle('on', b.dataset.depth === cur);
  });
}
document.querySelectorAll('#depth-seg button').forEach(b => {
  b.addEventListener('click', async () => {
    const depth = b.dataset.depth;
    if (state.settings) state.settings.answerDepth = depth;
    syncDepthSeg();
    try {
      const cur = await window.ghostmind.getSettings();
      await window.ghostmind.saveSettings({ ...cur, answerDepth: depth });
    } catch (_) {}
  });
});

// Theme picker previews live; it is persisted by Save Settings.
document.getElementById('s-theme').addEventListener('change', (e) => {
  applyTheme(e.target.value);
});

// Toggles — bind every .toggle in Settings. (v3.5 fix: t-deepthinking was
// added to the panel in v3.3 but never to the old hand-maintained list, so
// the Deep Thinking switch was dead. Binding by class makes that class of
// bug impossible for future toggles.)
// v3.15: toggles auto-save — flipping one persists immediately, applies
// its effect, and shows a brief Saved note. No Save button, no ejection
// to the Chat tab. Text fields (keys, prompt) still save explicitly.
const TOGGLE_KEYS = {
  't-promptcaching': 'promptCaching',
  't-deepthinking': 'deepThinking',
  't-codeonly': 'codeOnlyMode',
  't-copilot': 'copilotAutoAnswer',
  't-clipboard': 'clipboardWatcher',
  't-proactive': 'proactiveMode',
  't-autocollapse': 'autoCollapse',
  't-fade': 'fadeWhenIdle',
};
let _savedTimer = null;
function showSettingsSaved() {
  const el = document.getElementById('settings-saved');
  if (!el) return;
  el.textContent = 'Saved ✓';
  el.classList.add('show');
  clearTimeout(_savedTimer);
  _savedTimer = setTimeout(() => el.classList.remove('show'), 1800);
}
async function persistSetting(key, value) {
  if (state.settings) state.settings[key] = value;
  try {
    const cur = await window.ghostmind.getSettings();
    await window.ghostmind.saveSettings({ ...cur, [key]: value });
    showSettingsSaved();
  } catch (_) {}
}
document.querySelectorAll('#panel-settings .toggle').forEach(t => {
  t.addEventListener('click', () => {
    t.classList.toggle('on');
    const key = TOGGLE_KEYS[t.id];
    if (!key) return;
    const on = t.classList.contains('on');
    // Immediate effects that can't wait for the next read of settings.
    if (key === 'fadeWhenIdle' && !on) {
      try { window.ghostmind.setWindowOpacity((state.settings && state.settings.opacity) || 0.97); } catch (_) {}
    }
    persistSetting(key, on);
  });
});

// v3.15 hotkey recorder: click a field, press the combination. Stored as
// an Electron accelerator in dataset.accel, displayed as symbols, saved
// and re-registered live. Esc cancels; Delete/Backspace resets default.
const HOTKEY_DEFAULTS = { 's-hotkey': 'CommandOrControl+Shift+G', 's-snipe-hotkey': 'CommandOrControl+Shift+S' };
function accelToSymbols(accel) {
  return String(accel || '')
    .replace(/CommandOrControl/g, '⌘').replace(/Command/g, '⌘').replace(/Control/g, '⌃')
    .replace(/Alt/g, '⌥').replace(/Shift/g, '⇧').replace(/\+/g, '');
}
function setHotkeyField(input, accel) {
  if (!input) return;
  input.dataset.accel = accel;
  input.value = accelToSymbols(accel);
}
document.querySelectorAll('.hotkey-recorder').forEach(input => {
  input.addEventListener('click', () => {
    if (input.classList.contains('recording')) return;
    input.classList.add('recording');
    const prev = input.dataset.accel || HOTKEY_DEFAULTS[input.id];
    input.value = 'Press keys…';
    const done = (accel) => {
      input.classList.remove('recording');
      document.removeEventListener('keydown', onKey, true);
      setHotkeyField(input, accel);
      input.blur();
    };
    const onKey = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') { done(prev); return; }
      if (e.key === 'Backspace' || e.key === 'Delete') {
        const def = HOTKEY_DEFAULTS[input.id];
        done(def);
        persistSetting(input.id === 's-hotkey' ? 'hotkey' : 'snipeHotkey', def);
        return;
      }
      if (['Meta', 'Control', 'Alt', 'Shift'].includes(e.key)) return; // wait for the real key
      if (!e.metaKey && !e.ctrlKey && !e.altKey) {
        input.value = 'Add ⌘, ⌃ or ⌥…';
        return;
      }
      const parts = [];
      if (e.metaKey || e.ctrlKey) parts.push('CommandOrControl');
      if (e.altKey) parts.push('Alt');
      if (e.shiftKey) parts.push('Shift');
      let key = e.key.length === 1 ? e.key.toUpperCase() : e.key;
      if (key === ' ') key = 'Space';
      parts.push(key);
      const accel = parts.join('+');
      done(accel);
      persistSetting(input.id === 's-hotkey' ? 'hotkey' : 'snipeHotkey', accel);
    };
    document.addEventListener('keydown', onKey, true);
  });
});

// v3.15 warmup status: visible in the status popover and the Audio panel
// instead of silence while the Whisper model loads.
function setWarmupStatus(text, ready) {
  const pop = document.getElementById('warmup-status');
  if (pop) {
    pop.innerHTML = '<span class="dot"></span><span></span>';
    pop.lastChild.textContent = text;
    pop.classList.toggle('ready', !!ready);
    pop.style.display = 'flex';
    if (ready) setTimeout(() => { pop.style.display = 'none'; }, 5000);
  }
  const audio = document.getElementById('warmup-status-audio');
  if (audio) { audio.textContent = text; audio.style.display = ''; }
}

// ─── STATUS ───────────────────────────────────────────────────────────────────
function setStatus(s) {
  const pill = document.getElementById('status-pill');
  const text = document.getElementById('status-text');
  const map  = { offline: 'OFFLINE', ready: 'READY', thinking: 'THINKING', listening: 'LIVE' };
  pill.className  = s;
  text.textContent = map[s] || s.toUpperCase();
}

// ─── TAB SWITCHING ────────────────────────────────────────────────────────────
function switchTab(name) {
  document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
  document.querySelector(`.tab[data-panel="${name}"]`).classList.add('active');
  const panelMap = { chat: 'panel-chat', audio: 'panel-audio-panel', memory: 'panel-memory-panel', context: 'panel-context-panel', settings: 'panel-settings-panel' };
  document.getElementById(panelMap[name]).classList.add('active');
}

document.querySelectorAll('.tab').forEach(tab => {
  tab.addEventListener('click', () => {
    switchTab(tab.dataset.panel);
    if (tab.dataset.panel === 'memory') loadMemoryPanel();
    if (tab.dataset.panel === 'context') loadContextPanel();
  });
});

// ─── MESSAGES ─────────────────────────────────────────────────────────────────
function addMsg(role, content, imgB64, isCopilot = false, usageStats = null) {
  const now   = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const el    = document.createElement('div');
  el.className = `msg ${role} ${isCopilot ? 'copilot' : ''}`;

  let inner = '';
  if (imgB64) {
    // v3.5: one image or an array of queued snapshots
    const imgs = Array.isArray(imgB64) ? imgB64 : [imgB64];
    inner += imgs.map(b => `<img class="msg-img" src="data:image/png;base64,${b}" alt="screenshot">`).join('');
  }
  let bubbleContent = renderMarkdown(content);
  if (isCopilot) {
    const label = role === 'user' ? '⬡ COPILOT AUTO-ANSWER (QUESTION)' : '⬡ COPILOT AUTO-ANSWER (ANSWER)';
    const colorStyle = role === 'user' ? 'color:var(--amber)' : 'color:var(--acid)';
    bubbleContent = `<span style="font-family:var(--font-mono);font-size:8px;letter-spacing:1px;${colorStyle};display:block;margin-bottom:4px;text-transform:uppercase;">${label}</span>` + bubbleContent;
  }
  inner += `<div class="bubble">${bubbleContent}</div>`;
  if (role !== 'system') {
    let cacheLabel = '';
    if (usageStats) {
      const read = usageStats.cache_read_input_tokens || 0;
      const created = usageStats.cache_creation_input_tokens || 0;
      if (read > 0) {
        cacheLabel = `<span class="cache-stat hit" title="Reused ${read} tokens from prompt cache">⚡ Cache Hit: ${read}</span>`;
      } else if (created > 0) {
        cacheLabel = `<span class="cache-stat write" title="Wrote ${created} tokens to prompt cache">💾 Cache Write: ${created}</span>`;
      }
    }

    inner += `<div class="msg-meta">
      <span>${now}</span>
      ${cacheLabel}
      <button class="msg-copy" onclick="copyText(this)" data-text="${escAttr(content)}">copy</button>
    </div>`;
  }
  el.innerHTML = inner;

  // v3.15: follow-up chips under each completed chat answer — one tap
  // sends the follow-up in the same session.
  if (role === 'ai' && !isCopilot) {
    const chips = document.createElement('div');
    chips.className = 'follow-chips';
    const followUps = [
      ['Shorter', 'Make that shorter — same answer, tighter.'],
      ['Give an example', 'Give a concrete example of that.'],
      ['More technical', 'Go more technical on that — implementation detail.'],
      ['What would you do differently?', 'What would you do differently, and why?'],
    ];
    for (const [label, prompt] of followUps) {
      const b = document.createElement('button');
      b.className = 'fchip';
      b.textContent = label;
      b.addEventListener('click', () => { if (!state.isThinking) askAI(prompt); });
      chips.appendChild(b);
    }
    el.appendChild(chips);
  }

  const msgs = document.getElementById('messages');
  msgs.appendChild(el);
  msgs.scrollTop = msgs.scrollHeight;

  if (role === 'user' || role === 'assistant') {
    state.messages.push({ role: role === 'ai' ? 'assistant' : role, content });
  }
}

function addTyping() {
  const el  = document.createElement('div');
  el.id     = 'typing-el';
  el.className = 'msg ai';
  el.innerHTML = '<div class="bubble"><div class="skeleton-line" style="width:92%"></div><div class="skeleton-line" style="width:78%"></div><div class="skeleton-line" style="width:55%"></div></div>';
  document.getElementById('messages').appendChild(el);
  document.getElementById('messages').scrollTop = 99999;
  return el;
}

window.copyText = (btn) => {
  navigator.clipboard.writeText(btn.dataset.text);
  const orig = btn.textContent;
  btn.textContent = 'copied!';
  btn.style.color = 'var(--acid)';
  setTimeout(() => { btn.textContent = orig; btn.style.color = ''; }, 1500);
};

// ─── STREAMING AI (v3.3) ─────────────────────────────────────────────────────
// One dispatcher for the app's lifetime; askAI() is serialized by
// state.isThinking, so a single active stream is all we ever track.
let activeStream = null;
window.ghostmind.on('ai-stream-chunk', ({ requestId, text }) => {
  if (!activeStream || activeStream.requestId !== requestId) return;
  activeStream.full += text;
  activeStream.render();
});
window.ghostmind.on('ai-stream-done', ({ requestId, text, stopped }) => {
  if (!activeStream || activeStream.requestId !== requestId) return;
  const s = activeStream; activeStream = null;
  hideStopBtn();
  s.resolve({ text: text || s.full, stopped: !!stopped });
});
window.ghostmind.on('ai-stream-error', ({ requestId, message }) => {
  if (!activeStream || activeStream.requestId !== requestId) return;
  const s = activeStream; activeStream = null;
  hideStopBtn();
  s.reject(new Error(message || 'Stream failed'));
});

// v3.15 stop generation: visible only while an answer streams.
function showStopBtn() {
  const b = document.getElementById('stop-btn');
  if (b) { b.style.display = ''; b.disabled = false; b.textContent = 'Stop'; }
}
function hideStopBtn() {
  const b = document.getElementById('stop-btn');
  if (b) b.style.display = 'none';
}
document.getElementById('stop-btn')?.addEventListener('click', async (e) => {
  if (!activeStream) return;
  e.currentTarget.disabled = true;
  e.currentTarget.textContent = 'Stopping…';
  try { await window.ghostmind.stopAIRequest(activeStream.requestId); } catch (_) {}
});

function streamAIRequest(payload, typingEl) {
  return new Promise((resolve, reject) => {
    const requestId = 'r' + Date.now() + Math.random().toString(36).slice(2, 8);
    const bubble = typingEl.querySelector('.bubble');
    let renderQueued = false;
    activeStream = {
      requestId, full: '', resolve, reject,
      render() {
        if (renderQueued) return;
        renderQueued = true;
        requestAnimationFrame(() => {
          renderQueued = false;
          if (bubble && activeStream) bubble.innerHTML = renderMarkdown(activeStream.full);
          const msgs = document.getElementById('messages');
          if (msgs) msgs.scrollTop = msgs.scrollHeight;
        });
      },
    };
    showStopBtn();
    window.ghostmind.sendAIRequestStream({ requestId, ...payload }).catch((e) => {
      if (activeStream && activeStream.requestId === requestId) activeStream = null;
      hideStopBtn();
      reject(e);
    });
  });
}

// ─── AI ENGINE ────────────────────────────────────────────────────────────────
// v3.5.2 Code Only mode: appended to the system prompt when the Settings
// toggle is on. Wording is an explicit override — the built-in Snipe Solve
// prompt asks for commented code, and this must win.
const CODE_ONLY_SUFFIX = '\n\nCODE-ONLY MODE IS ON: when the request involves code, reply with ONLY the code in a single code block. No comments inside the code, no explanations, no preamble, no follow-up notes. This overrides any other instruction asking for comments or step-by-step explanation.';

async function askAI(userText, imgB64, apiTextOverride) {
  if (!state.settings.apiKey) {
    addMsg('system', '⚠ Add API key in Settings');
    return;
  }
  if (state.isThinking) return;

  // Show user message
  addMsg('user', userText, imgB64);
  state.isThinking = true;
  setStatus('thinking');
  document.getElementById('send-btn').disabled = true;

  // Build messages for API — include transcript context if live
  let content = apiTextOverride || userText;
  if (state.transcript.length > 0 && !apiTextOverride) {
    const ctx = state.transcript.slice(-10).join('\n');
    content = `[LIVE TRANSCRIPT CONTEXT]\n${ctx}\n\n[QUESTION]\n${userText}`;
  }

  // Build messages array, include session memory as context prefix
  const sessionCtx = state.sessions.length > 0
    ? `[PREVIOUS SESSION MEMORY]\n${state.sessions.map(s => `${s.date}: ${s.summary}`).join('\n')}\n\n`
    : '';

  const apiMessages = state.messages.slice(0, -1); // don't re-include what we just pushed
  const imgList = !imgB64 ? [] : (Array.isArray(imgB64) ? imgB64 : [imgB64]);
  if (imgList.length > 0) {
    apiMessages.push({
      role: 'user',
      content: [
        ...imgList.map(b => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: b } })),
        { type: 'text', text: sessionCtx + content }
      ]
    });
  } else {
    apiMessages.push({ role: 'user', content: sessionCtx + content });
  }

  const typingEl = addTyping();

  try {
    // Streamed (v3.3): the answer types itself into the typing bubble.
    const result = await streamAIRequest({
      messages: apiMessages,
      model: gmModelFor(gmProvider()),
      systemPrompt: (state.settings.systemPrompt || 'You are Hush!, an invisible AI copilot. Lead with the answer, keep it tight and scannable, no preamble.') + (state.settings.codeOnlyMode ? CODE_ONLY_SUFFIX : ''),
      maxTokens: 2048,
      applyDepth: true
    }, typingEl);
    typingEl.remove();
    const text = result.stopped
      ? (result.text ? result.text + '\n\n_(stopped)_' : '_(stopped)_')
      : result.text;

    addMsg('ai', text, null, false, null);
    // Update state messages correctly
    state.messages[state.messages.length - 1] = { role: 'user', content: userText };
    state.messages.push({ role: 'assistant', content: text });
    pushAutoDraft();
  } catch (e) {
    typingEl.remove();
    addMsg('system', `✗ API Error: ${e.message}`);
  }

  state.isThinking = false;
  setStatus(state.isCapturing ? 'listening' : 'ready');
  document.getElementById('send-btn').disabled = false;
}

// ─── COPILOT AUTO-ANSWER ENGINE ────────────────────────────────────────────────
// v3.5.8: the first sentence of a transcript line, terminator included.
function firstSentence(text) {
  const m = String(text).match(/^[^.!?]+[.!?]?/);
  return (m ? m[0] : String(text)).trim();
}

function isQuestion(line) {
  if (!line) return false;
  // v3.5.8: judge ONLY the first sentence of the segment. Whisper
  // segments bundle several sentences, and the old any-position checks
  // fired the copilot on ordinary statements — a "?" buried mid-segment,
  // or a fragment starting with an auxiliary verb ("Are going to be…",
  // "Is why some of your…"), produced 7 auto-answers in ~100 s of
  // monologue. Bare auxiliaries now count only with a trailing "?".
  const s = firstSentence(line);
  if (s.length < 10) return false;
  if (s.endsWith('?')) return true;
  const clean = s.toLowerCase();
  const starters = [
    'what', 'why', 'how', 'who', 'where', 'when', 'which', 'whom', 'whose',
    'can you', 'could you', 'can i', 'could i',
    'explain', 'write a', 'write an', 'implement', 'tell me',
  ];
  return starters.some(w => clean.startsWith(w));
}

function isDuplicateQuestion(line) {
  const normalized = line.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  for (const item of state.lastSolvedQuestions) {
    const itemNorm = item.text.replace(/[^a-z0-9]/g, '');
    if (itemNorm === normalized || itemNorm.includes(normalized) || normalized.includes(itemNorm)) {
      if (Date.now() - item.time < 120000) { // 2 minutes cooldown
        return true;
      }
    }
  }
  return false;
}

async function askCopilotAI(question) {
  if (state.isThinking) return; // avoid overlapping requests
  if (!state.settings.apiKey) return;

  state.isThinking = true;
  setStatus('thinking');
  document.getElementById('send-btn').disabled = true;

  // Show user bubble as Copilot Auto-Answer
  addMsg('user', question, null, true);

  const copilotSystemPrompt = "You are Hush! Copilot. Solve the user's question directly, clearly, and concisely. If it is a coding question, provide working, well-commented code blocks. Keep non-essential explanations to a minimum.";
  
  const apiMessages = state.messages.slice(0, -1);
  const sessionCtx = state.sessions.length > 0
    ? `[PREVIOUS SESSION MEMORY]\n${state.sessions.map(s => `${s.date}: ${s.summary}`).join('\n')}\n\n`
    : '';
  apiMessages.push({ role: 'user', content: sessionCtx + question });

  const typingEl = addTyping();

  try {
    const data = await window.ghostmind.sendAIRequest({
      messages: apiMessages,
      model: gmModelFor(gmProvider()),
      systemPrompt: copilotSystemPrompt,
      maxTokens: 2048
    });
    typingEl.remove();

    const text = data.content?.[0]?.text || '';
    addMsg('ai', text, null, true, data.usage);
    
    // Update state messages correctly
    state.messages[state.messages.length - 1] = { role: 'user', content: question };
    state.messages.push({ role: 'assistant', content: text });
  } catch (e) {
    typingEl.remove();
    addMsg('system', `✗ Copilot Error: ${e.message}`);
  }

  state.isThinking = false;
  setStatus(state.isCapturing ? 'listening' : 'ready');
  document.getElementById('send-btn').disabled = false;
}

function processTranscriptLine(line) {
  if (!line || line.trim().length === 0) return;
  const isCopilotEnabled = state.settings.copilotAutoAnswer !== undefined ? state.settings.copilotAutoAnswer : true;
  if (!isCopilotEnabled) return;
  // v3.5.7: transcript lines arrive as "[Them] …" / "[You] …" — the
  // speaker prefix silently defeated every question-starter check in
  // isQuestion ("[them] what is…" never starts with "what"), so
  // auto-answer only fired when a segment happened to end in "?".
  // Detect on the clean text, and ask with the clean text.
  const clean = line.replace(/^\[(You|Them)\]\s*/, '');
  if (isQuestion(clean)) {
    // v3.5.8: ask with the first sentence only — the question that
    // triggered detection — not the whole multi-sentence segment.
    const q = firstSentence(clean);
    if (!isDuplicateQuestion(q)) {
      state.lastSolvedQuestions.push({ text: q, time: Date.now() });
      if (state.lastSolvedQuestions.length > 5) {
        state.lastSolvedQuestions.shift();
      }
      alog(`copilot: auto-answering: ${q.slice(0, 120)}`);
      askCopilotAI(q);
    }
  }
}

// ─── CHAT INPUT ───────────────────────────────────────────────────────────────
const chatInput = document.getElementById('chat-input');

chatInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    send();
  }
});
chatInput.addEventListener('input', () => {
  chatInput.style.height = 'auto';
  chatInput.style.height = Math.min(chatInput.scrollHeight, 100) + 'px';
});

document.getElementById('send-btn').addEventListener('click', send);

function send() {
  const text = chatInput.value.trim();
  if (!text) return;
  chatInput.value = '';
  chatInput.style.height = 'auto';
  askAI(text);
}

document.querySelectorAll('.qbtn').forEach(btn => {
  btn.addEventListener('click', () => askAI(btn.dataset.p));
});

// ─── HIDE BUTTON ──────────────────────────────────────────────────────────────
document.getElementById('hide-btn').addEventListener('click', () => {
  window.ghostmind.hide();
});

document.getElementById('quit-btn').addEventListener('click', () => {
  window.ghostmind.quit();
});

// ─── SNIPE ────────────────────────────────────────────────────────────────────
document.getElementById('snipe-hotkey-btn').addEventListener('click', () => {
  window.ghostmind.triggerSnipe();
});

// ── v3.8: Cluely bar wiring ─────────────────────────────────────────────
// Quick Answer chip: full-screen capture (same path as Cmd+Shift+F) —
// the shot lands in the snipe queue, ready for Solve/Explain/Ask.
document.getElementById('qa-full-btn')?.addEventListener('click', () => {
  window.ghostmind.captureFullScreen();
});
// The Ask box is global now (above the panels): sending from any tab
// lands you on Chat, where the answer streams in.
document.getElementById('send-btn')?.addEventListener('click', () => switchTab('chat'));
document.getElementById('chat-input')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) switchTab('chat');
});
// Session timer in the pill bar, driven by the capture bar's visible
// state (the one reliable capture-on signal across mic/dictation/call).
(function () {
  const el = document.getElementById('session-timer');
  if (!el) return;
  let startedAt = null;
  setInterval(() => {
    const on = document.getElementById('capture-bar')?.classList.contains('visible');
    if (on) {
      if (!startedAt) startedAt = Date.now();
      const s = Math.floor((Date.now() - startedAt) / 1000);
      el.textContent = String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
      el.style.display = '';
    } else {
      startedAt = null;
      el.style.display = 'none';
    }
  }, 1000);
})();

// Receive captured snipe image from main process
window.ghostmind.on('snipe-captured', ({ b64 }) => {
  if (!b64) {
    addMsg('system', '⚠ Screen capture failed — enable Screen Recording for Electron in System Settings → Privacy & Security, then restart the app.');
    switchTab('chat');
    return;
  }
  // v3.5: snipes queue up — capture several, then send one batch (or a
  // single one) to Claude with one prompt.
  state.snipeImages.push(b64);
  renderSnipeTray();
  switchTab('chat');
});

function renderSnipeTray() {
  const tray  = document.getElementById('snipe-tray');
  const wrap  = document.getElementById('snipe-thumbs');
  const count = document.getElementById('snipe-count');
  wrap.innerHTML = '';
  state.snipeImages.forEach((b64, i) => {
    const item = document.createElement('div');
    item.className = 'snipe-thumb-wrap';
    const img = document.createElement('img');
    img.src = `data:image/png;base64,${b64}`;
    img.alt = `snapshot ${i + 1}`;
    img.addEventListener('click', () => {
      const win = window.open('', '_blank', 'width=900,height=600');
      win.document.write(`<body style="margin:0;background:#000"><img src="${img.src}" style="max-width:100%;max-height:100vh;display:block;margin:auto;"></body>`);
    });
    const x = document.createElement('button');
    x.className = 'snipe-x';
    x.textContent = '×';
    x.title = 'Remove this snapshot';
    x.addEventListener('click', () => { state.snipeImages.splice(i, 1); renderSnipeTray(); });
    item.appendChild(img);
    item.appendChild(x);
    wrap.appendChild(item);
  });
  const n = state.snipeImages.length;
  count.textContent = n === 0 ? '' : (n === 1 ? '1 snapshot — or ＋ Add more' : `${n} snapshots — sent together`);
  document.getElementById('snipe-custom-prompt').placeholder =
    n > 1 ? 'Custom question about these snapshots...' : 'Custom question about this...';
  tray.classList.toggle('visible', n > 0);
}

function clearSnipeQueue() {
  state.snipeImages = [];
  renderSnipeTray();
}

document.getElementById('snipe-dismiss').addEventListener('click', clearSnipeQueue);

document.getElementById('snipe-add').addEventListener('click', () => {
  window.ghostmind.triggerSnipe();
});

document.getElementById('snipe-solve').addEventListener('click', () => {
  // Code Only mode: don't even ask for comments/explanation (the system
  // prompt override would win anyway, but don't fight it).
  if (state.settings.codeOnlyMode) {
    runSnipe('Solve the coding problem in this screenshot completely with working code.');
  } else {
    runSnipe('Analyze this screenshot carefully. If it contains a coding problem, algorithm challenge, or technical assessment — solve it completely with working, well-commented code. Explain your approach step by step.');
  }
});
document.getElementById('snipe-explain').addEventListener('click', () => {
  runSnipe('Explain everything visible in this screenshot in detail. Break down any code, UI elements, diagrams, or text you see.');
});
document.getElementById('snipe-extract').addEventListener('click', () => {
  runSnipe('Extract all visible text from this screenshot exactly as it appears. Format it cleanly.');
});
document.getElementById('snipe-debug').addEventListener('click', () => {
  runSnipe('Look at this code screenshot. Identify any bugs, errors, or issues. Provide the fixed version with explanation of what was wrong.');
});
document.getElementById('snipe-ask').addEventListener('click', () => {
  const q = document.getElementById('snipe-custom-prompt').value.trim();
  if (q) runSnipe(q);
});

function runSnipe(prompt) {
  if (state.snipeImages.length === 0) return;
  const imgs = state.snipeImages.slice();
  clearSnipeQueue();
  document.getElementById('snipe-custom-prompt').value = '';
  // v3.5.4: batch snipes are usually fragments of ONE thing — a question
  // and its options, a problem and its code, a screen and its continuation
  // after scrolling, an error and what caused it. The old "(attached N
  // snapshots — consider all of them)" left the model to answer each one
  // separately. This note makes it reconcile first: one unified answer
  // when the snapshots belong together; separate answers only when they
  // are clearly unrelated.
  const batchNote = imgs.length > 1
    ? ` (I have attached ${imgs.length} snapshots, in the order I captured them. Before answering, work out how they relate: snapshots captured together are usually parts of ONE thing — a question and its options, a problem statement and its code, a screen and its continuation after scrolling, an error and the code that caused it. If they belong together, reconcile them into ONE unified answer: merge overlapping or continuing content, do not repeat yourself, and do not answer them one by one. Only if they are clearly unrelated, answer each one briefly and separately, and say they are unrelated.)`
    : '';
  askAI(prompt + batchNote, imgs);
}

// ─── MIC DICTATION (chat input, via the local pipeline) ─────────────────────
// The mic button turns on dictationMode and makes sure local capture is
// running. [You] transcript lines are rerouted to the chat input by the
// external-transcript handler above; stopping auto-sends, as before.
const micBtn = document.getElementById('mic-btn');

micBtn.addEventListener('click', async () => {
  if (state.isMicRecording) {
    state.isMicRecording = false;
    state.dictationMode = false;
    micBtn.classList.remove('recording');
    setStatus('ready');
    if (!state.callCaptureWanted) await stopLocalCapture();
    const val = chatInput.value.trim();
    if (val) { chatInput.value = ''; send(); }
  } else {
    chatInput.value = '';
    state.dictationMode = true;
    state.isMicRecording = true;
    micBtn.classList.add('recording');
    setStatus('listening');
    await ensureLocalCapture();
  }
});

// ─── LOCAL AUDIO CAPTURE (dual-track, on-device Whisper) ────────────────────
// Track "you"  = your microphone (exact deviceId from Settings)
// Track "them" = the Mac's system audio (ScreenCaptureKit, via main)
// v3.5.5: device-id resolution for the microphone, shared by the
// Settings picker, the setup wizard and capture start. 'default' is
// Chromium's pseudo-device for the system default input. A saved id
// that is a placeholder or stale (device gone) is treated as unset and
// resolved to a real microphone. Virtual loopback devices (BlackHole
// and friends) are never chosen AS the microphone — they carry call
// audio, not the user's voice. Explicit real choices are respected.
// (Function declarations, so boot order is safe.)
function isCallDevice(d) { return /blackhole|loopback/i.test((d && d.label) || ''); }
function isPlaceholderId(id) { return !id || id === 'default'; }

// v3.5.6 diagnostics: append device facts to userData/audio-debug.log
// (via main) so audio problems can be diagnosed from the file — the
// app's window deliberately can't be inspected from outside.
function alog(msg) {
  try { window.ghostmind.audioDebug?.(`[${new Date().toISOString()}] ${msg}`); } catch (_) {}
}
function fmtInputs(inputs) {
  return inputs.map(d => `${d.label || '(no label)'}#${String(d.deviceId || '').slice(0, 8)}`).join(' | ');
}

function resolveYouDeviceId(inputs, savedYou) {
  if (!isPlaceholderId(savedYou) &&
      inputs.some(d => d.deviceId === savedYou)) return savedYou;
  // Prefer the physical device the 'default' pseudo-device stands for:
  // Chromium labels it "Default - <real label>" (hyphen or em dash).
  // This keeps You on the system default mic even when a sleeping
  // Continuity/iPhone mic happens to enumerate first.
  const def = inputs.find(d => d.deviceId === 'default');
  if (def && def.label) {
    const m = /^Default\s*[-—–]\s*(.+)$/.exec(def.label);
    if (m) {
      const hit = inputs.find(d => d.deviceId !== 'default' && !isCallDevice(d) && (d.label || '') === m[1]);
      if (hit) return hit.deviceId;
    }
  }
  const builtin = inputs.find(d => !isCallDevice(d) && d.deviceId !== 'default' && /macbook|built[- ]?in/i.test(d.label || ''));
  if (builtin) return builtin.deviceId;
  const real = inputs.find(d => !isCallDevice(d) && d.deviceId !== 'default');
  if (real) return real.deviceId;
  const any = inputs.find(d => !isCallDevice(d));
  return any ? any.deviceId : '';
}

async function populateAudioDevices() {
  try {
    // A throwaway getUserMedia call unlocks device labels.
    try {
      const tmp = await navigator.mediaDevices.getUserMedia({ audio: true });
      tmp.getTracks().forEach(t => t.stop());
    } catch (_) {}
    const inputs = await LocalCapture.listAudioInputs();
    const beforeYou = state.settings.youDeviceId;
    const youId  = resolveYouDeviceId(inputs, state.settings.youDeviceId);
    alog(`populate: inputs=[${fmtInputs(inputs)}] savedYou=${beforeYou || ''} -> you=${youId || ''}`);
    const fill = (selectId, resolvedId) => {
      const sel = document.getElementById(selectId);
      if (!sel) return;
      sel.innerHTML = '<option value="">— not set —</option>';
      inputs.forEach(d => {
        const o = document.createElement('option');
        o.value = d.deviceId;
        o.textContent = d.label || d.deviceId;
        sel.appendChild(o);
      });
      sel.value = resolvedId || '';
    };
    fill('s-you-device', youId);
    // Persist the resolved pick — this also repairs a placeholder or
    // stale saved id the first time the panel is populated.
    if (youId) state.settings.youDeviceId = youId;
    // v3.5.6: persist a repair to disk too, so the saved config matches
    // what capture will use (previously only capture start persisted).
    if (youId && youId !== beforeYou) {
      try {
        const current = (await window.ghostmind.getSettings()) || {};
        await window.ghostmind.saveSettings({ ...current, ...state.settings });
        alog('populate: persisted repaired device ids to settings');
      } catch (_) {}
    }
    updatePills();
  } catch (e) {
    console.log('Could not enumerate audio devices:', e);
  }
}

// v3.5.8: pre-warm the local transcription engine at launch. The
// Whisper model loads on the sidecar's first transcribe request, which
// used to be the first speech segment after Start Listening — the
// multi-second wait before the first transcript line appeared. One
// second of silence through the normal path loads it in the
// background instead. Fire-and-forget: a failure is logged, and Start
// Listening simply loads on first use as before.
let _prewarmed = false;
async function prewarmTranscription() {
  if (_prewarmed) return;
  if ((state.settings.transcriptionMethod || 'local') !== 'local') return;
  _prewarmed = true;
  setWarmupStatus('Warming up transcription…', false);
  try {
    const t0 = Date.now();
    await window.ghostmind.startLocalTranscription();
    const silence = float32ToWavBase64(new Float32Array(16000), 16000);
    await window.ghostmind.transcribeLocalSegment({ wavBase64: silence, speaker: 'you', startMs: 0, partial: false });
    alog(`warmup: Whisper engine warm in ${Date.now() - t0}ms`);
    setWarmupStatus('Transcription ready', true);
  } catch (e) {
    alog(`warmup: failed (${e.message}) — engine will load on first use instead`);
    setWarmupStatus('Transcription will load on first use', true);
  }
}

async function ensureLocalCapture() {
  if (state.localCapture) return true;
  let youDeviceId  = state.settings.youDeviceId  || document.getElementById('s-you-device')?.value || '';
  alog(`ensure: start you=${youDeviceId} (them = system audio)`);
  // v3.5.5: resolve the saved mic id against the devices that exist
  // right now, so a stale or placeholder id can't start a dead track.
  try {
    try {
      const tmp = await navigator.mediaDevices.getUserMedia({ audio: true });
      tmp.getTracks().forEach(t => t.stop());
    } catch (_) {}
    const inputs = await LocalCapture.listAudioInputs();
    if (inputs.length) {
      const rYou  = resolveYouDeviceId(inputs, youDeviceId);
      alog(`ensure: inputs=[${fmtInputs(inputs)}] -> rYou=${rYou || ''}`);
      if (rYou) youDeviceId = rYou;
      // Remember the repaired id so the fix sticks.
      if (youDeviceId !== state.settings.youDeviceId) {
        state.settings.youDeviceId = youDeviceId;
        try {
          const current = (await window.ghostmind.getSettings()) || {};
          await window.ghostmind.saveSettings({ ...current, ...state.settings });
        } catch (_) {}
      }
    }
  } catch (_) {}
  if (!youDeviceId) {
    addMsg('system', '⚠ No microphone selected — pick your mic in Settings first.');
    return false;
  }
  try {
    await window.ghostmind.startLocalTranscription();
    const rSys = await window.ghostmind.startSysAudio();
    if (rSys && rSys.ok === false) {
      addMsg('system', '⚠ System audio could not start — only your side of the call will be transcribed. (Details in the audio debug log.)');
    }
    const capture = new LocalCapture({
      sendSegment: (seg) => window.ghostmind.transcribeLocalSegment(seg),
      onTrackError: (speaker, e) => {
        alog(`track ${speaker} failed to start: ${e.name}: ${e.message}`);
        addMsg('system', `⚠ The ${speaker === 'you' ? 'microphone' : 'call-audio'} track failed to start (${e.name}). ${speaker === 'you' ? 'Your side will not be transcribed.' : 'Only your side will be transcribed.'}`);
      },
      onStream: (stream, speaker) => {
        // v3.7: the [Them] track has no MediaStream anymore (it is fed
        // from main), so the live waveform follows the microphone —
        // the first stream to arrive wires the analyser.
        if (state._waveWired) return;
        state._waveWired = true;
        try {
          if (!state.audioContext) state.audioContext = new AudioContext();
          const src = state.audioContext.createMediaStreamSource(stream);
          const analyser = state.audioContext.createAnalyser();
          analyser.fftSize = 512;
          src.connect(analyser);
          drawWaveform(analyser, 'waveform-canvas');
          drawWaveform(analyser, 'waveform-big');
        } catch (_) {}
      },
    });
    await capture.start({ youDeviceId });
    state.localCapture = capture;
    state.isCapturing = true;
    document.getElementById('capture-bar').classList.add('visible');
    document.getElementById('capture-label').textContent = 'CAPTURING · LOCAL WHISPER';
    const badge = document.getElementById('audio-badge');
    if (badge) badge.classList.add('visible', 'recording');
    document.getElementById('audio-waveform-big').style.display = 'block';
    document.getElementById('transcript-full').style.display = 'flex';
    document.getElementById('transcript-bar').classList.add('visible');
    setStatus('listening');
    addMsg('system', '🎙 Local transcription started (on-device Whisper, nothing leaves this Mac)');
    return true;
  } catch (e) {
    alog(`ensure: capture.start failed: ${e.name}: ${e.message}`);
    addMsg('system', `✗ Could not start local transcription: ${e.message}. Is the sidecar installed? See README → Installation.`);
    return false;
  }
}

async function stopLocalCapture() {
  if (state.localCapture) { try { state.localCapture.stop(); } catch (_) {} state.localCapture = null; }
  state._waveWired = false;
  try { await window.ghostmind.stopLocalTranscription(); } catch (_) {}
  try { await window.ghostmind.stopSysAudio(); } catch (_) {}
  if (state.audioContext) { try { state.audioContext.close(); } catch (_) {} state.audioContext = null; }
  state.isCapturing = false;
  document.getElementById('capture-bar').classList.remove('visible');
  document.getElementById('transcript-bar').classList.remove('visible');
  const badge = document.getElementById('audio-badge');
  if (badge) badge.classList.remove('visible', 'recording');
  document.getElementById('audio-waveform-big').style.display = 'none';
  const btn = document.getElementById('local-transcription-toggle-btn');
  if (btn) { btn.innerHTML = GM_ICON_MIC + '<span>Start Transcription</span>'; btn.style.color = 'var(--acid)'; }
  syncHomeListen(false);
  setStatus('ready');
  if (state._panicStop) {
    // Panic key: no summary request, no chat noise — just stopped.
    state._panicStop = false;
  } else {
    addMsg('system', '⏹ Local transcription stopped');
    generatePostCall();
  }
  pushAutoDraft();
}

function drawWaveform(analyser, canvasId) {
  const canvas = document.getElementById(canvasId);
  if (!canvas) return;
  const ctx    = canvas.getContext('2d');
  const buf    = new Uint8Array(analyser.frequencyBinCount);

  const accent = getComputedStyle(document.documentElement).getPropertyValue('--acid').trim() || '#00ff88';

  function draw() {
    if (!state.isCapturing) return;
    requestAnimationFrame(draw);
    analyser.getByteTimeDomainData(buf);

    canvas.width  = canvas.offsetWidth;
    canvas.height = canvas.offsetHeight;
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    ctx.strokeStyle = accent;
    ctx.lineWidth   = 1.5;
    ctx.shadowColor = accent;
    ctx.shadowBlur  = 4;
    ctx.beginPath();

    buf.forEach((v, i) => {
      const x = (i / buf.length) * canvas.width;
      const y = ((v / 128) - 1) * (canvas.height / 2.2) + canvas.height / 2;
      i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    });
    ctx.stroke();
  }
  draw();
}

function handleTranscriptLine(line) {
  if (!line || line.trim().length === 0) return;
  state.transcript.push(line);
  addTranscriptLine(line);
  processTranscriptLine(line);
  if (state.transcript.length % 6 === 0 && state.settings.proactiveMode) {
    triggerProactiveInsight();
  }
}

function addTranscriptLine(line) {
  const scroll = document.getElementById('transcript-scroll');
  const all    = document.getElementById('transcript-all');
  // Friendly turns (v3.0; merged in v3.11): "[You] …" -> You,
  // "[Them] …" -> Caller. The raw line is still what gets stored and
  // copied — only the display changes. Consecutive lines from one
  // speaker within 25 s flow into the open turn as sentence spans.
  const you  = line.startsWith('[You]');
  const them = line.startsWith('[Them]');
  let p = null;
  if (you || them) {
    const spk = you ? 'you' : 'them';
    const text = line.replace(/^\[(You|Them)\]\s*/, '');
    const now = Date.now();
    const sent = document.createElement('span');
    sent.className = 't-sent';
    sent.textContent = text;
    if (gmTurn && gmTurn.spk === spk && gmTurn.el.isConnected
        && !gmTurn.el.dataset.live
        && now - gmTurn.t < 25000
        && scroll.lastElementChild === gmTurn.el) {
      p = gmTurn.el;
      const box = p.querySelector('.t-text');
      box.appendChild(document.createTextNode(' '));
      box.appendChild(sent);
      gmTurn.t = now;
    } else {
      p = gmMakeTurn(spk, false);
      p.classList.add('new');
      p.querySelector('.t-text').appendChild(sent);
      scroll.appendChild(p);
      gmTurn = { spk, el: p, t: now };
      setTimeout(() => p.classList.remove('new'), 800);
    }
    p.__sent = sent;
  } else {
    p = document.createElement('p');
    p.className  = 't-line new';
    p.textContent = line;
    scroll.appendChild(p);
    gmTurn = null;
    setTimeout(() => p.classList.remove('new'), 800);
  }
  gmScrollFollow(scroll);

  if (all) {
    all.textContent += (all.textContent ? '\n' : '') + line;
    all.scrollTop = all.scrollHeight;
  }
  return p;
}

document.getElementById('capture-stop').addEventListener('click', async () => {
  state.callCaptureWanted = false;
  if (state.isMicRecording) { state.isMicRecording = false; state.dictationMode = false; micBtn.classList.remove('recording'); }
  await stopLocalCapture();
});
document.getElementById('local-transcription-toggle-btn')?.addEventListener('click', async () => {
  if (state.callCaptureWanted) {
    state.callCaptureWanted = false;
    if (!state.isMicRecording) await stopLocalCapture();
    else {
      const btn = document.getElementById('local-transcription-toggle-btn');
      if (btn) { btn.innerHTML = GM_ICON_MIC + '<span>Start Transcription</span>'; btn.style.color = 'var(--acid)'; }
    }
  } else {
    state.callCaptureWanted = true;
    const ok = await ensureLocalCapture();
    const btn = document.getElementById('local-transcription-toggle-btn');
    if (btn && ok) { btn.innerHTML = GM_ICON_MIC + '<span>Stop Transcription</span>'; btn.style.color = 'var(--amber)'; }
    if (!ok) state.callCaptureWanted = false;
  }
});
document.getElementById('transcript-toggle-btn').addEventListener('click', () => {
  const bar = document.getElementById('transcript-bar');
  bar.classList.toggle('visible');
});
document.getElementById('analyze-transcript-btn').addEventListener('click', () => {
  const text = state.transcript.join('\n');
  if (!text) { addMsg('system', 'No transcript yet'); return; }
  askAI(`Here is the full transcript so far. Give me: 1) A concise summary, 2) Key decisions made, 3) Action items, 4) Any open questions.\n\n${text}`);
  switchTab('chat');
});

// ─── PROACTIVE INTELLIGENCE ───────────────────────────────────────────────────
async function triggerProactiveInsight() {
  if (!state.settings.apiKey || state.isThinking) return;
  const recent = state.transcript.slice(-6).join(' ');
  try {
    const data = await window.ghostmind.sendAIRequest({
      messages: [{ role: 'user', content: `Conversation context: "${recent}"\n\nOne insight:` }],
      model: gmSmallModel(),
      systemPrompt: 'You are a silent assistant. Based on conversation context, give ONE ultra-short insight, warning, or suggestion (max 15 words). No preamble.',
      maxTokens: 80
    });
    const text = data.content?.[0]?.text?.trim();
    if (text) showProactiveBadge(text);
  } catch(_) {}
}

// Screen snapshot proactive analysis
window.ghostmind.on('screen-snapshot', async ({ b64, mediaType = 'image/png' }) => {
  if (!state.settings.proactiveMode || !state.settings.apiKey || state.isThinking) return;
  if (state.screenAnalysisInFlight || !b64) return;

  state.screenAnalysisInFlight = true;
  state.lastScreenB64 = b64;
  try {
    const data = await window.ghostmind.sendAIRequest({
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: mediaType, data: b64 } },
          { type: 'text', text: 'What do you notice?' }
        ]
      }],
      model: gmSmallModel(),
      systemPrompt: 'You are a silent AI assistant watching someone\'s screen. If you see something interesting, a problem, or something you can help with — give ONE short proactive suggestion (max 15 words). If nothing interesting, respond with just: "ok".',
      maxTokens: 80
    });
    const text = data.content?.[0]?.text?.trim();
    if (text && text.toLowerCase() !== 'ok' && text.length > 3) {
      showProactiveBadge(text);
    }
  } catch(_) {}
  finally {
    state.screenAnalysisInFlight = false;
    state.lastScreenB64 = null;
  }
});

function showProactiveBadge(text) {
  const badge = document.getElementById('proactive-badge');
  badge.textContent = text; // setter clears ::before pseudoelement text, which is fine
  // Re-add the label via a wrapper
  badge.innerHTML = `<span style="font-family:var(--font-mono);font-size:8px;letter-spacing:1.5px;color:var(--acid);display:block;margin-bottom:4px;">⬡ INSIGHT</span>${escHtml(text)}`;
  badge.classList.add('visible');
  clearTimeout(state.proactiveTimer);
  state.proactiveTimer = setTimeout(() => badge.classList.remove('visible'), 8000);
  badge.onclick = () => {
    badge.classList.remove('visible');
    askAI('Tell me more about your last insight: ' + text);
    switchTab('chat');
  };
}

// ─── CLIPBOARD WATCHER ────────────────────────────────────────────────────────
let clipboardDismissTimer;

window.ghostmind.on('clipboard-change', ({ text }) => {
  if (state.settings && state.settings.clipboardWatcher === false) return;
  const preview = document.getElementById('clipboard-preview');
  const toast   = document.getElementById('clipboard-toast');
  preview.textContent = text.slice(0, 80) + (text.length > 80 ? '…' : '');
  toast.classList.add('visible');
  clearTimeout(clipboardDismissTimer);
  clipboardDismissTimer = setTimeout(() => toast.classList.remove('visible'), 6000);
  // Store for use
  toast.dataset.text = text;
});

document.getElementById('clipboard-ask-btn').addEventListener('click', () => {
  const text = document.getElementById('clipboard-toast').dataset.text;
  document.getElementById('clipboard-toast').classList.remove('visible');
  askAI(`I just copied this — help me with it:\n\n${text}`);
  switchTab('chat');
});

document.getElementById('clipboard-dismiss').addEventListener('click', () => {
  document.getElementById('clipboard-toast').classList.remove('visible');
});

// ─── AUTO-SAVE (v3.5.3) ───────────────────────────────────────────────────────
// The live conversation exists only in memory until the user presses Save
// Session — quitting used to lose it entirely. Now the renderer keeps a
// locally-composed draft summary (no API call) and pushes it to main after
// each exchange and at the end of a call; main writes it to the session
// store synchronously on will-quit. A manual Save Session clears the draft
// so the same conversation is never stored twice.
function pushAutoDraft() {
  try {
    const msgs = state.messages.filter(m => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string');
    if (msgs.length < 2 && state.transcript.length === 0) return;
    const first = msgs.find(m => m.role === 'user');
    const last = msgs[msgs.length - 1];
    let s = `Auto-saved chat (${msgs.length} messages).`;
    if (first) s += ` Opened with: "${first.content.slice(0, 120)}"`;
    if (last && last !== first) s += ` Latest: "${last.content.slice(0, 120)}"`;
    if (state.transcript.length > 0) s += ` Call transcript: ${state.transcript.length} lines.`;
    window.ghostmind.updateSessionDraft(s);
  } catch (_) {}
}

// ─── SESSION MEMORY ───────────────────────────────────────────────────────────
document.getElementById('save-session-btn').addEventListener('click', async () => {
  if (state.messages.length < 2) { addMsg('system', 'No conversation to save yet'); return; }
  // Ask AI to summarize the session
  try {
    const data = await window.ghostmind.sendAIRequest({
      messages: state.messages.slice(-10),
      model: gmSmallModel(),
      systemPrompt: 'Summarize this conversation in 2-3 sentences. Focus on what was discussed and any conclusions. Be concise.',
      maxTokens: 150
    });
    const summary = data.content?.[0]?.text || 'Session recorded';
    await window.ghostmind.saveSession({ summary });
    window.ghostmind.clearSessionDraft();
    state.sessions = await window.ghostmind.getSessions();
    renderMemory(state.sessions);
    addMsg('system', '✓ Session saved to memory');
  } catch(e) {
    addMsg('system', `✗ Could not save: ${e.message}`);
  }
});

function renderMemory(sessions) {
  // Update badge if called before DOM is ready
  const list = document.getElementById('memory-list');
  if (!list) return;
  const q = (document.getElementById('memory-search')?.value || '').trim().toLowerCase();
  const filtered = (sessions || []).filter(s => !q || String(s.summary).toLowerCase().includes(q));
  if (!sessions || sessions.length === 0) {
    list.innerHTML = '<div class="empty-state">NO SESSIONS SAVED<br>CONVERSATIONS APPEAR HERE</div>';
    return;
  }
  if (filtered.length === 0) {
    list.innerHTML = '<div class="empty-state">NO SESSIONS MATCH YOUR SEARCH</div>';
    return;
  }
  list.innerHTML = filtered.slice().reverse().map(s => `
    <div class="memory-item">
      <div class="memory-date">${new Date(s.date).toLocaleString()}</div>
      <div class="memory-text">${escHtml(s.summary)}</div>
      <button class="memory-load" onclick="loadMemoryContext('${escAttr(s.summary)}')">LOAD AS CONTEXT</button>
    </div>
  `).join('');
}

function loadMemoryPanel() {
  renderMemory(state.sessions);
}

window.loadMemoryContext = (summary) => {
  state.messages.unshift({ role: 'user', content: `[Past session context] ${summary}` });
  addMsg('system', '✓ Session context loaded into conversation');
  switchTab('chat');
};

// ─── MARKDOWN RENDERER ────────────────────────────────────────────────────────
function renderMarkdown(text) {
  return escHtml(text)
    .replace(/```(\w*)\n([\s\S]*?)```/g, (_, lang, code) =>
      `<pre><code>${code.trim()}</code></pre>`)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g,     '<em>$1</em>')
    .replace(/^### (.+)$/gm,   '<strong style="color:var(--acid);display:block;margin:8px 0 4px;">$1</strong>')
    .replace(/^## (.+)$/gm,    '<strong style="color:var(--acid);font-size:14px;display:block;margin:10px 0 4px;">$1</strong>')
    .replace(/^- (.+)$/gm,     '· $1')
    .replace(/\n/g,             '<br>');
}

// ─── UTILS ────────────────────────────────────────────────────────────────────
function escHtml(s) {
  return String(s)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;')
    .replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}
function escAttr(s) {
  return String(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Global key shortcut for quitting (Cmd/Ctrl + Q)
window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'q') {
    e.preventDefault();
    window.ghostmind.quit();
  }
});

// ─── STEALTH VIRTUAL CURSOR ───────────────────────────────────────────────────
function initStealthCursor() {
  const cursor = document.createElement('div');
  cursor.id = 'stealth-cursor';
  document.body.appendChild(cursor);

  document.addEventListener('mousemove', (e) => {
    cursor.style.left = e.clientX + 'px';
    cursor.style.top = e.clientY + 'px';
    cursor.style.display = 'block';

    const target = e.target;
    if (!target) return;

    const computedStyle = window.getComputedStyle(target);
    const cursorType = computedStyle.cursor;

    if (cursorType === 'pointer' || target.tagName === 'BUTTON' || target.closest('a') || target.classList.contains('qbtn') || target.classList.contains('tab') || target.classList.contains('source-item') || target.id === 'status' || target.id === 'keep-alive-banner' || target.id === 'local-transcription-toggle-btn') {
      cursor.className = 'pointer';
    } else if (cursorType === 'text' || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') {
      cursor.className = 'text';
    } else {
      cursor.className = 'default';
    }
  });

  document.addEventListener('mouseleave', () => {
    cursor.style.display = 'none';
  });

  document.addEventListener('mouseenter', () => {
    cursor.style.display = 'block';
  });
}

initStealthCursor();

// ─── v3.9: DECLUTTER — auto-collapse, status popover, contextual
// actions, model pill, advanced-settings fold, shortcut sheet ───────────
(function () {
  // Advanced-settings fold (Hotkeys + Proactive sections)
  const advBtn = document.getElementById('adv-toggle');
  advBtn?.addEventListener('click', () => {
    const p = document.getElementById('panel-settings');
    const on = p.classList.toggle('show-adv');
    advBtn.textContent = on ? '▾ Advanced settings' : '▸ Advanced settings';
  });
  // Status popover (Mic / Call audio / AI pills + Setup + Compact + checks)
  const pop = document.getElementById('status-popover');
  const pill = document.getElementById('status-pill');
  pill?.addEventListener('click', (e) => { e.stopPropagation(); pop?.classList.toggle('open'); poke(); });
  document.addEventListener('click', (e) => {
    if (pop?.classList.contains('open') && !pop.contains(e.target)) pop.classList.remove('open');
  });
  document.getElementById('popover-checks-btn')?.addEventListener('click', () => {
    pop?.classList.remove('open');
    switchTab('settings');
    document.getElementById('run-checks-btn')?.click();
  });
  // ── Updater button (v3.13) ─────────────────────────────────────────────
  const updBtn = document.getElementById('update-btn');
  const updNote = document.getElementById('update-note');
  const updDot = document.getElementById('update-dot');
  const updBanner = document.getElementById('update-banner');
  const updBannerText = document.getElementById('update-banner-text');
  const updBannerBtn = document.getElementById('update-banner-btn');
  let updState = { status: 'idle' };
  let updIdleTimer = null;
  function renderUpdate(s) {
    if (!updBtn) return;
    updState = s || updState;
    const st = updState.status;
    updBtn.classList.toggle('upd-ready', st === 'available' || st === 'downloaded');
    if (updDot) updDot.style.display = (st === 'available' || st === 'downloaded') ? '' : 'none';
    let note = '';
    updBtn.disabled = false;
    if (st === 'checking') { updBtn.textContent = 'Checking for updates…'; updBtn.disabled = true; }
    else if (st === 'available') { updBtn.textContent = `Download update v${updState.version || ''}`; note = `Hush! v${updState.version || ''} is available.`; }
    else if (st === 'downloading') { updBtn.textContent = `Downloading… ${updState.percent || 0}%`; updBtn.disabled = true; }
    else if (st === 'downloaded') { updBtn.textContent = 'Restart to update'; note = `v${updState.version || ''} is downloaded and ready — restarting applies it.`; }
    else if (st === 'uptodate') { updBtn.textContent = '✓ Up to date'; note = 'You are on the latest version.'; clearTimeout(updIdleTimer); updIdleTimer = setTimeout(() => renderUpdate({ status: 'idle' }), 5000); }
    else if (st === 'error') { updBtn.textContent = 'Update failed — get it manually'; note = (updState.message || 'Something went wrong.') + ' Click the button to open the download page.'; }
    else { updBtn.innerHTML = GM_ICON_REFRESH + '<span>Check for updates</span>'; }
    if (updNote) { updNote.textContent = note; updNote.style.display = note ? '' : 'none'; }
    // v3.13.4: the same state, surfaced OUTSIDE the popover as a banner
    // under the titlebar — visible whenever an update exists.
    if (updBanner) {
      const show = st === 'available' || st === 'downloading' || st === 'downloaded' || st === 'error';
      updBanner.style.display = show ? 'flex' : 'none';
      if (show) {
        if (st === 'available') { updBannerText.textContent = `Hush! v${updState.version || ''} is available`; updBannerBtn.textContent = 'Download'; updBannerBtn.disabled = false; }
        else if (st === 'downloading') { updBannerText.textContent = `Downloading update… ${updState.percent || 0}%`; updBannerBtn.textContent = 'Downloading…'; updBannerBtn.disabled = true; }
        else if (st === 'downloaded') { updBannerText.textContent = `Hush! v${updState.version || ''} is ready to install`; updBannerBtn.textContent = 'Restart to update'; updBannerBtn.disabled = false; }
        else { updBannerText.textContent = 'The update did not complete'; updBannerBtn.textContent = 'Get it manually'; updBannerBtn.disabled = false; }
      }
    }
  }
  async function handleUpdateClick() {
    const st = updState.status;
    try {
      if (st === 'available') { renderUpdate({ status: 'downloading', percent: 0, version: updState.version }); await window.ghostmind.downloadUpdate(); }
      else if (st === 'downloaded') { await window.ghostmind.installUpdate(); }
      else if (st === 'error') { await window.ghostmind.openExternal('https://github.com/adedotun/stealthily/releases/latest'); }
      else { renderUpdate({ status: 'checking' }); await window.ghostmind.checkForUpdates(); }
    } catch (e) { renderUpdate({ status: 'error', message: String(e?.message || e) }); }
  }
  updBtn?.addEventListener('click', handleUpdateClick);
  updBannerBtn?.addEventListener('click', handleUpdateClick);
  window.ghostmind.on('update-status', renderUpdate);
  window.ghostmind.getUpdateState?.().then(renderUpdate).catch(() => {});
  // Contextual action row: quick actions only during/after a call
  const refreshCallActive = () => document.body.classList.toggle('call-active', !!(state.isCapturing || (state.transcript && state.transcript.length)));
  setInterval(refreshCallActive, 2000);
  refreshCallActive();
  // Model pill in the Ask row, two-way synced with Settings → Model
  const mp = document.getElementById('model-pill');
  const sm = document.getElementById('s-model');
  if (mp && sm) {
    const mirror = () => { mp.innerHTML = sm.innerHTML; if (sm.value) mp.value = sm.value; };
    mirror();
    new MutationObserver(mirror).observe(sm, { childList: true });
    sm.addEventListener('change', () => { mp.value = sm.value; });
    mp.addEventListener('change', async () => {
      try {
        sm.value = mp.value;
        const p = gmProvider();
        if (state.settings) {
          if (p === 'anthropic') state.settings.model = mp.value;
          else state.settings.models = { ...(state.settings.models || {}), [p]: mp.value };
        }
        const cur = await window.ghostmind.getSettings();
        const patch = p === 'anthropic' ? { model: mp.value } : { models: { ...(cur.models || {}), [p]: mp.value } };
        await window.ghostmind.saveSettings({ ...cur, ...patch });
      } catch (_) {}
    });
  }
  // Shortcut sheet
  const sheet = document.getElementById('shortcuts-overlay');
  const toggleSheet = (open) => sheet?.classList.toggle('open', open ?? !sheet.classList.contains('open'));
  document.getElementById('shortcuts-btn')?.addEventListener('click', () => toggleSheet());
  document.getElementById('shortcuts-open-btn')?.addEventListener('click', () => toggleSheet(true));
  document.getElementById('shortcuts-close-btn')?.addEventListener('click', () => toggleSheet(false));
  sheet?.addEventListener('click', (e) => { if (e.target === sheet) toggleSheet(false); });
  document.addEventListener('keydown', (e) => {
    const tag = (document.activeElement && document.activeElement.tagName) || '';
    if (e.key === '?' && !/INPUT|TEXTAREA|SELECT/.test(tag)) toggleSheet();
    if (e.key === 'Escape') toggleSheet(false);
  });
  // v3.12: switching provider re-labels the key field + refreshes models
  document.getElementById('s-provider')?.addEventListener('change', (e) => {
    if (state.settings) state.settings.provider = e.target.value;
    gmSyncProviderUI(state.settings);
    populateModels();
  });
  // v3.12: New session button + Cmd/Ctrl+Shift+N
  document.getElementById('new-session-btn')?.addEventListener('click', () => startNewSession());
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === 'N' || e.key === 'n')) { e.preventDefault(); startNewSession(); }
  });
  // Auto-collapse (opt-in, Settings > Window; default off): idle on the
  // Chat tab for 90s -> bar + Ask only. The collapse button always works.
  let collapsed = false;
  let lastActivity = Date.now();
  function setCollapsed(c) {
    if (c === collapsed) return;
    collapsed = c;
    document.body.classList.toggle('collapsed', c);
    try { window.ghostmind.setChromeCollapsed(c); } catch (_) {}
  }
  function poke() { lastActivity = Date.now(); if (collapsed) setCollapsed(false); }
  document.getElementById('collapse-btn')?.addEventListener('click', () => {
    if (collapsed) { poke(); } else { setCollapsed(true); }
  });
  document.getElementById('home-listen-btn')?.addEventListener('click', poke);
  document.getElementById('send-btn')?.addEventListener('click', poke);
  document.getElementById('chat-input')?.addEventListener('keydown', () => { lastActivity = Date.now(); });
  document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', poke));
  window.ghostmind.on('snipe-captured', () => poke());
  window.ghostmind.on('external-transcript', () => { lastActivity = Date.now(); });
  // Reading counts as activity: moving or scrolling over the window
  // resets the idle clock (without force-expanding a collapsed bar).
  document.addEventListener('mousemove', () => { lastActivity = Date.now(); });
  document.addEventListener('wheel', () => { lastActivity = Date.now(); }, { passive: true });
  setInterval(() => {
    if (collapsed) return;
    if (!state.settings?.autoCollapse) return;
    const panel = document.querySelector('.tab.active')?.dataset.panel;
    const wiz = document.getElementById('wizard');
    const wizOpen = wiz && getComputedStyle(wiz).display !== 'none' && wiz.classList.contains('open');
    const busy = state.isCapturing
      || document.getElementById('capture-bar')?.classList.contains('visible')
      || document.getElementById('send-btn')?.disabled
      || (state.snipeImages && state.snipeImages.length > 0)
      || wizOpen;
    if (!busy && panel === 'chat' && Date.now() - lastActivity > 90000) setCollapsed(true);
  }, 5000);
})();

// ─── v3.15 PRESENCE: click-through chip, fade on hover, panic stop ────
window.ghostmind.on('click-through', ({ on }) => {
  const chip = document.getElementById('clickthrough-chip');
  if (chip) chip.style.display = on ? '' : 'none';
  document.body.classList.toggle('click-through', !!on);
});
window.ghostmind.on('panic-stop', () => {
  state.callCaptureWanted = false;
  if (state.isMicRecording) { state.isMicRecording = false; state.dictationMode = false; }
  if (state.isCapturing || state.localCapture) {
    state._panicStop = true;
    stopLocalCapture();
  }
});
// Fade when not hovered (Settings → Window, default off): ghost back to
// max(0.35, base - 0.45) when the pointer leaves, full base on return.
(function () {
  const base = () => (state.settings && state.settings.opacity) || 0.97;
  const apply = (hovered) => {
    if (!state.settings || !state.settings.fadeWhenIdle) return;
    const v = hovered ? base() : Math.max(0.35, base() - 0.45);
    try { window.ghostmind.setWindowOpacity(v); } catch (_) {}
  };
  document.documentElement.addEventListener('mouseenter', () => apply(true));
  document.documentElement.addEventListener('mouseleave', () => apply(false));
})();

// ═══ v3.11 TRANSCRIPT REDESIGN ═══════════════════════════════════════
// Turn merging (one speaker's consecutive lines flow into one turn),
// the live partial as a faded tail inside the speaker's open turn
// instead of a detached line, smart auto-scroll with a "↓ Live" pill,
// and the listening strip (state + live level meters fed by
// __gmLevels from capture.js). Echo suppression (v3.8.1) works per
// sentence: each sentence is its own .t-sent span, so a merged turn
// can still hand a single echoed sentence over to the Caller.
let gmTurn = null;   // { spk, el, t } — the currently open turn
let gmTail = null;   // { spk, turn, span } — the live partial tail

function gmSpkOfLine(line) {
  if (line.startsWith('[You]')) return 'you';
  if (line.startsWith('[Them]')) return 'them';
  return null;
}

function gmMakeTurn(spk, provisional) {
  const p = document.createElement('p');
  p.className = 't-line ' + spk;
  if (provisional) p.dataset.live = '1';
  const name = document.createElement('span');
  name.className = 't-name';
  name.textContent = spk === 'you' ? 'You' : 'Caller';
  const box = document.createElement('span');
  box.className = 't-text';
  p.appendChild(name);
  p.appendChild(box);
  return p;
}

function gmShowLiveTail(line, speaker) {
  const spk = gmSpkOfLine(line) || (speaker === 'you' ? 'you' : speaker === 'them' ? 'them' : null);
  if (!spk) return;
  const text = line.replace(/^\[(You|Them)\]\s*/, '');
  const scroll = document.getElementById('transcript-scroll');
  if (!scroll) return;
  if (gmTail && gmTail.spk !== spk) gmClearLiveTail(gmTail.spk);
  if (gmTail && gmTail.spk === spk && gmTail.span.isConnected) {
    gmTail.span.textContent = (gmTail.turn.querySelectorAll('.t-sent').length ? ' ' : '') + text;
    gmScrollFollow(scroll);
    return;
  }
  let turn = (gmTurn && gmTurn.spk === spk && gmTurn.el.isConnected && scroll.lastElementChild === gmTurn.el) ? gmTurn.el : null;
  if (!turn) {
    turn = gmMakeTurn(spk, true);
    scroll.appendChild(turn);
  }
  const span = document.createElement('span');
  span.className = 't-live';
  span.textContent = (turn.querySelectorAll('.t-sent').length ? ' ' : '') + text;
  turn.querySelector('.t-text').appendChild(span);
  gmTail = { spk, turn, span };
  gmScrollFollow(scroll);
}

function gmClearLiveTail(speaker) {
  if (!gmTail) return;
  const spk = speaker === 'you' ? 'you' : speaker === 'them' ? 'them' : null;
  if (spk && gmTail.spk !== spk) return;
  const turn = gmTail.turn, span = gmTail.span;
  gmTail = null;
  if (span) span.remove();
  if (turn && turn.dataset.live && !turn.querySelector('.t-sent')) turn.remove();
}

// Move one echoed sentence out of a You turn into a Caller turn.
function gmRelabelSentence(y, text) {
  const turn = y.el, sent = y.sentEl;
  if (!turn || !sent) return;
  const sents = turn.querySelectorAll('.t-sent');
  if (sents.length <= 1) {
    turn.classList.remove('you');
    turn.classList.add('them');
    const name = turn.querySelector('.t-name');
    if (name) name.textContent = 'Caller';
    sent.textContent = text;
    if (gmTurn && gmTurn.el === turn) gmTurn = null;
    return;
  }
  const nt = gmMakeTurn('them', false);
  const ns = document.createElement('span');
  ns.className = 't-sent';
  ns.textContent = text;
  nt.querySelector('.t-text').appendChild(ns);
  sent.remove();
  turn.after(nt);
  if (gmTurn && gmTurn.el === turn) gmTurn.t = 0;
}

function gmScrollFollow(scroll) {
  const gap = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight;
  if (gap < 140) {
    scroll.scrollTop = scroll.scrollHeight;
    gmHideLivePill();
  } else {
    gmShowLivePill();
  }
}
function gmShowLivePill() { const b = document.getElementById('live-pill'); if (b) b.classList.add('show'); }
function gmHideLivePill() { const b = document.getElementById('live-pill'); if (b) b.classList.remove('show'); }

(function initV311() {
  const scroll = document.getElementById('transcript-scroll');
  const pill = document.getElementById('live-pill');
  if (pill && scroll) {
    pill.addEventListener('click', () => {
      scroll.scrollTop = scroll.scrollHeight;
      gmHideLivePill();
    });
  }
  if (scroll) {
    scroll.addEventListener('scroll', () => {
      const gap = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight;
      if (gap < 60) gmHideLivePill();
    }, { passive: true });
  }
  // Listening strip: visible while capture is live; the clock runs
  // from when it appears; meters follow __gmLevels with decay.
  const bar = document.getElementById('transcript-bar');
  const capBar = document.getElementById('capture-bar');
  const timeEl = document.getElementById('ls-time');
  const labelEl = document.getElementById('ls-label');
  const youEl = document.getElementById('ls-you');
  const themEl = document.getElementById('ls-them');
  let stripStart = 0;
  const disp = { you: 0, them: 0 };
  setInterval(() => {
    if (!bar || !capBar) return;
    const active = capBar.classList.contains('visible') && bar.classList.contains('visible');
    bar.classList.toggle('listening', active);
    if (!active) { stripStart = 0; return; }
    if (!stripStart) stripStart = Date.now();
    if (timeEl) {
      const s = Math.floor((Date.now() - stripStart) / 1000);
      timeEl.textContent = String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
    }
    if (labelEl) labelEl.textContent = state.transcript.length ? 'Listening' : 'Listening — waiting for speech';
    const L = globalThis.__gmLevels || {};
    const now = performance.now();
    for (const k of ['you', 'them']) {
      const fresh = L[k] && (now - L[k].t) < 350 ? L[k].v : 0;
      disp[k] = Math.max(fresh, disp[k] * 0.72);
      const el = k === 'you' ? youEl : themEl;
      if (el) el.style.width = Math.round(disp[k] * 100) + '%';
    }
  }, 150);
})();

// --- JOB CONTEXT PROFILES (v3.14) ---------------------------------------
const CTX_JD_CAP = 30000;
const CTX_RESUME_CAP = 20000;
let ctxState = { profiles: [], activeId: null };
let ctxEditingId = null;

function ctxEstimateTokens(text) { return Math.ceil(String(text || '').length / 4); }

function ctxActiveProfile() {
  return ctxState.profiles.find(p => p.id === ctxState.activeId) || null;
}

function updateContextPill() {
  const pill = document.getElementById('context-pill');
  const nameEl = document.getElementById('context-pill-name');
  if (!pill || !nameEl) return;
  const active = ctxActiveProfile();
  if (active) {
    nameEl.textContent = active.name;
    pill.classList.add('show');
  } else {
    pill.classList.remove('show');
  }
}

async function loadContextPanel() {
  try {
    const data = await window.ghostmind.listContextProfiles();
    ctxState = { profiles: data.profiles || [], activeId: data.activeId || null };
  } catch (_) {}
  renderCtxList();
  updateContextPill();
  updateCtxActivateBtn();
}

function renderCtxList() {
  const list = document.getElementById('ctx-list');
  if (!list) return;
  list.innerHTML = '';
  if (!ctxState.profiles.length) {
    list.innerHTML = '<div style="font-size:11px;color:var(--muted2);padding:4px 0;">No profiles yet - paste a job description below and save.</div>';
    return;
  }
  for (const p of ctxState.profiles) {
    const row = document.createElement('div');
    row.className = 'ctx-profile-row' + (p.id === ctxState.activeId ? ' active' : '') + (p.id === ctxEditingId ? ' selected' : '');
    const label = document.createElement('span');
    label.style.flex = '1';
    label.textContent = p.name + (p.id === ctxState.activeId ? ' - ACTIVE' : '');
    row.appendChild(label);
    const tok = document.createElement('span');
    tok.style.color = 'var(--muted2)';
    tok.style.fontSize = '11px';
    tok.textContent = '~ ' + (ctxEstimateTokens(p.jdText) + ctxEstimateTokens(p.resumeText)).toLocaleString() + ' tok';
    row.appendChild(tok);
    row.addEventListener('click', () => fillCtxEditor(p));
    list.appendChild(row);
  }
}

function fillCtxEditor(p) {
  ctxEditingId = p ? p.id : null;
  document.getElementById('ctx-name').value = p ? (p.name || '') : '';
  document.getElementById('ctx-company').value = p ? (p.company || '') : '';
  document.getElementById('ctx-role').value = p ? (p.role || '') : '';
  document.getElementById('ctx-jd').value = p ? (p.jdText || '') : '';
  document.getElementById('ctx-resume').value = p ? (p.resumeText || '') : '';
  document.getElementById('ctx-trim-note').style.display = 'none';
  updateCtxReadout();
  renderCtxList();
  updateCtxActivateBtn();
}

function updateCtxActivateBtn() {
  const btn = document.getElementById('ctx-activate-btn');
  if (!btn) return;
  btn.textContent = (ctxEditingId && ctxEditingId === ctxState.activeId) ? 'DEACTIVATE' : 'SET ACTIVE';
}

function updateCtxReadout() {
  const jdEl = document.getElementById('ctx-jd');
  if (!jdEl) return;
  const jd = jdEl.value;
  const resume = document.getElementById('ctx-resume').value;
  document.getElementById('ctx-jd-count').textContent = jd.length.toLocaleString() + ' / ' + CTX_JD_CAP.toLocaleString() + ' chars';
  document.getElementById('ctx-resume-count').textContent = resume.length.toLocaleString() + ' / ' + CTX_RESUME_CAP.toLocaleString() + ' chars';
  const tokens = ctxEstimateTokens(jd) + ctxEstimateTokens(resume);
  document.getElementById('ctx-token-readout').textContent = tokens
    ? '~ ' + tokens.toLocaleString() + ' tokens ride along with each answer while this profile is active.'
    : '';
}

function ctxStatus(msg) {
  const el = document.getElementById('ctx-status');
  if (el) el.textContent = msg || '';
}

function ctxCollectEditor() {
  return {
    id: ctxEditingId || undefined,
    name: document.getElementById('ctx-name').value.trim(),
    company: document.getElementById('ctx-company').value.trim() || null,
    role: document.getElementById('ctx-role').value.trim() || null,
    jdText: document.getElementById('ctx-jd').value,
    resumeText: document.getElementById('ctx-resume').value,
  };
}

async function ctxSave() {
  const data = ctxCollectEditor();
  if (!data.jdText.trim()) { ctxStatus('Paste a job description first - that is the minimum a profile needs.'); return false; }
  const res = await window.ghostmind.saveContextProfile(data);
  if (res && res.ok) {
    ctxEditingId = res.profile.id;
    const note = document.getElementById('ctx-trim-note');
    if (res.trimmed && (res.trimmed.jd || res.trimmed.resume)) {
      const parts = [];
      if (res.trimmed.jd) parts.push('job description trimmed to ' + CTX_JD_CAP.toLocaleString() + ' characters');
      if (res.trimmed.resume) parts.push('resume trimmed to ' + CTX_RESUME_CAP.toLocaleString() + ' characters');
      note.textContent = 'Heads up: ' + parts.join(' and ') + ' (the caps keep answer costs sane).';
      note.style.display = 'block';
      document.getElementById('ctx-jd').value = res.profile.jdText || '';
      document.getElementById('ctx-resume').value = res.profile.resumeText || '';
    } else {
      note.style.display = 'none';
    }
    ctxStatus('Saved "' + res.profile.name + '".');
    await loadContextPanel();
    fillCtxEditor(res.profile);
    return true;
  }
  ctxStatus('Save failed - please try again.');
  return false;
}

async function ctxActivateToggle() {
  if (!ctxEditingId) { ctxStatus('Save the profile first, then set it active.'); return; }
  if (ctxEditingId === ctxState.activeId) {
    await window.ghostmind.setActiveContextProfile(null);
    ctxStatus('Context off - answers are generic again.');
  } else {
    const saved = await ctxSave();
    if (!saved) return;
    const res = await window.ghostmind.setActiveContextProfile(ctxEditingId);
    if (res && res.ok) ctxStatus('Active - answers are now grounded in this profile.');
  }
  await loadContextPanel();
  const p = ctxState.profiles.find(x => x.id === ctxEditingId);
  fillCtxEditor(p || null);
}

async function ctxDelete() {
  if (!ctxEditingId) { ctxStatus('Nothing to delete - pick a saved profile first.'); return; }
  const p = ctxState.profiles.find(x => x.id === ctxEditingId);
  if (!window.confirm('Delete profile "' + (p ? p.name : '') + '"? This cannot be undone.')) return;
  await window.ghostmind.deleteContextProfile(ctxEditingId);
  ctxEditingId = null;
  fillCtxEditor(null);
  ctxStatus('Profile deleted.');
  await loadContextPanel();
}

function ctxLoadFile(input, textarea) {
  const file = input.files && input.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => { textarea.value = String(reader.result || ''); updateCtxReadout(); };
  reader.onerror = () => ctxStatus('Could not read that file - paste the text instead.');
  reader.readAsText(file);
  input.value = '';
}

(function initContextPanel() {
  const byId = (id) => document.getElementById(id);
  if (!byId('ctx-save-btn')) return;
  byId('ctx-new-btn').addEventListener('click', () => { ctxEditingId = null; fillCtxEditor(null); ctxStatus(''); });
  byId('ctx-save-btn').addEventListener('click', ctxSave);
  byId('ctx-activate-btn').addEventListener('click', ctxActivateToggle);
  byId('ctx-delete-btn').addEventListener('click', ctxDelete);
  byId('ctx-jd').addEventListener('input', updateCtxReadout);
  byId('ctx-resume').addEventListener('input', updateCtxReadout);
  byId('ctx-jd-file-btn').addEventListener('click', () => byId('ctx-jd-file').click());
  byId('ctx-resume-file-btn').addEventListener('click', () => byId('ctx-resume-file').click());
  byId('ctx-jd-file').addEventListener('change', (e) => ctxLoadFile(e.target, byId('ctx-jd')));
  byId('ctx-resume-file').addEventListener('change', (e) => ctxLoadFile(e.target, byId('ctx-resume')));
  byId('context-pill').addEventListener('click', () => { switchTab('context'); loadContextPanel(); });
  loadContextPanel();
})();
