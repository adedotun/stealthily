// Hush! — Preload Script
// Secure contextBridge between Electron main process and renderer UI

'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ghostmind', {

  // ── Settings ──────────────────────────────────────────────────────────────
  getSettings:    ()       => ipcRenderer.invoke('get-settings'),
  saveSettings:   (s)      => ipcRenderer.invoke('save-settings', s),
  sendAIRequest:  (data)   => ipcRenderer.invoke('send-ai-request', data),
  sendAIRequestStream: (data) => ipcRenderer.invoke('send-ai-request-stream', data),
  stopAIRequest:  (requestId) => ipcRenderer.invoke('stop-ai-request', { requestId }),
  checkAI:        ()       => ipcRenderer.invoke('check-ai'),
  listModels:     ()       => ipcRenderer.invoke('list-models'),
  getDiagnostics: ()       => ipcRenderer.invoke('get-diagnostics'),
  // ── Updates (v3.13) ────────────────────────────────────────────────────
  getUpdateState: ()       => ipcRenderer.invoke('get-update-state'),
  checkForUpdates: ()      => ipcRenderer.invoke('check-for-updates'),
  downloadUpdate: ()       => ipcRenderer.invoke('download-update'),
  installUpdate:  ()       => ipcRenderer.invoke('install-update'),
  exportSession:  (md)     => ipcRenderer.invoke('export-session', { markdown: md }),
  // --- Job context profiles (v3.14) ---
  listContextProfiles:   ()  => ipcRenderer.invoke('context-list'),
  saveContextProfile:    (p) => ipcRenderer.invoke('context-save', p),
  deleteContextProfile:  (id) => ipcRenderer.invoke('context-delete', id),
  setActiveContextProfile: (id) => ipcRenderer.invoke('context-set-active', id),

  // ── Sessions / Memory ─────────────────────────────────────────────────────
  getSessions:    ()       => ipcRenderer.invoke('get-sessions'),
  saveSession:    (data)   => ipcRenderer.invoke('save-session', data),
  // v3.5.3 auto-save: fire-and-forget draft updates (send, not invoke —
  // the renderer must never block on these, including during quit)
  updateSessionDraft: (text) => ipcRenderer.send('session-draft', text),
  clearSessionDraft:  ()     => ipcRenderer.send('session-draft-clear'),
  // v3.5.6 diagnostics: fire-and-forget audio-device log lines.
  audioDebug:         (line) => ipcRenderer.send('audio-debug', line),

  // ── Window control ────────────────────────────────────────────────────────
  hide:           ()       => ipcRenderer.invoke('hide-window'),
  quit:           ()       => ipcRenderer.invoke('quit-app'),
  toggleVisible:  ()       => ipcRenderer.invoke('toggle-visibility'),
  moveWindow:     (x, y)   => ipcRenderer.invoke('move-window', { x, y }),
  resizeWindow:   (w, h)   => ipcRenderer.invoke('resize-window', { w, h }),
  openExternal:   (url)    => ipcRenderer.invoke('open-external', { url }),
  getPlatform:    ()       => ipcRenderer.invoke('get-platform'),

  // ── Screen capture ────────────────────────────────────────────────────────
  captureScreen:  (rect)   => ipcRenderer.invoke('capture-screen', rect),
  triggerSnipe:   ()       => ipcRenderer.invoke('trigger-snipe'),
  captureFullScreen: ()    => ipcRenderer.invoke('capture-full-screen'),
  setChromeCollapsed: (c)  => ipcRenderer.send('set-chrome-collapsed', !!c),
  setWindowOpacity: (v)    => ipcRenderer.send('set-window-opacity', v),
  getPermissions:  ()      => ipcRenderer.invoke('get-permissions'),
  openScreenSettings: ()  => ipcRenderer.invoke('open-screen-settings'),

  // ── Local transcription (v2.1, replaces Chrome Helper + Whisper API) ─────
  startLocalTranscription: ()        => ipcRenderer.invoke('local-transcription-start'),
  stopLocalTranscription:  ()        => ipcRenderer.invoke('local-transcription-stop'),
  transcribeLocalSegment:  (segment) => ipcRenderer.invoke('transcribe-local-segment', segment),

  // ── System audio (ScreenCaptureKit — the [Them] track). PCM frames
  // and status arrive on the on() channels below.
  startSysAudio:           ()        => ipcRenderer.invoke('sysaudio-start'),
  stopSysAudio:            ()        => ipcRenderer.invoke('sysaudio-stop'),

  // ── Sniper window IPC (used by sniper.html) ───────────────────────────────
  snipeResult:    (rect)   => ipcRenderer.invoke('snipe-result', { rect }),
  snipeCancel:    ()       => ipcRenderer.invoke('snipe-cancel'),

  // ── Events from main → renderer ───────────────────────────────────────────
  on: (channel, fn) => {
    const allowed = [
      'init', 'clipboard-change', 'screen-snapshot',
      'snipe-captured', 'focus-input', 'permission-needed',
      'transcription-error', 'transcription-notice',
      'sysaudio-pcm', 'sysaudio-status',
      'external-transcript', 'external-state',
      'ai-stream-chunk', 'ai-stream-done', 'ai-stream-error', 'update-status',
      'click-through', 'panic-stop',
    ];
    if (allowed.includes(channel)) {
      ipcRenderer.on(channel, (_, data) => fn(data));
    }
  },
  off: (channel, fn) => ipcRenderer.removeListener(channel, fn),
});
