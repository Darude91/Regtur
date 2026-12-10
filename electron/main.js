// Windows-app: laadt de web-app zonder browserbeperkingen (geen CORS, http-streams toegestaan)
// en kan streams doorgeven aan een externe speler (VLC, mpv, MPC-HC, PotPlayer, …).
const { app, BrowserWindow, shell, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

function createWindow() {
  const win = new BrowserWindow({
    width: 1360, height: 840, minWidth: 420, minHeight: 500,
    backgroundColor: '#0b0d14', autoHideMenuBar: true, title: 'Kijkdoos',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    webPreferences: {
      webSecurity: false, allowRunningInsecureContent: true, contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  win.loadFile(path.join(__dirname, '..', 'www', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  // F11 = volledig scherm
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'F11') { win.setFullScreen(!win.isFullScreen()); e.preventDefault(); }
  });
}

// ---------- Externe spelers ----------
const REL = [
  ['VLC', 'VideoLAN\\VLC\\vlc.exe'], ['mpv', 'mpv\\mpv.exe'], ['mpv.net', 'mpv.net\\mpvnet.exe'],
  ['MPC-HC', 'MPC-HC\\mpc-hc64.exe'], ['MPC-BE', 'MPC-BE x64\\mpc-be64.exe'],
  ['PotPlayer', 'DAUM\\PotPlayer\\PotPlayerMini64.exe'], ['PotPlayer', 'PotPlayer\\PotPlayerMini64.exe'],
];
function detectPlayers() {
  const found = new Map();
  const add = (name, p) => { try { if (p && fs.existsSync(p) && !found.has(p.toLowerCase())) found.set(p.toLowerCase(), { name, path: p }); } catch {} };
  const drives = [];
  for (let c = 67; c <= 90; c++) { const d = String.fromCharCode(c) + ':\\'; try { if (fs.existsSync(d)) drives.push(d); } catch {} }
  for (const d of drives) for (const [name, rel] of REL) {
    add(name, d + 'Program Files\\' + rel); add(name, d + 'Program Files (x86)\\' + rel);
    if (name === 'mpv') { add(name, d + 'mpv\\mpv.exe'); add(name, d + 'Programs\\mpv\\mpv.exe'); }
  }
  // Meegeleverde mpv (in de installer / portable .exe) gaat voor
  add('mpv', path.join(process.resourcesPath || '', 'mpv', 'mpv.exe'));
  add('mpv', path.join(__dirname, '..', 'build', 'mpv', 'mpv.exe'));   // ontwikkelmodus (npm start)
  const home = os.homedir(), local = process.env.LOCALAPPDATA || '';
  add('mpv', path.join(home, 'scoop', 'apps', 'mpv', 'current', 'mpv.exe'));
  add('mpv', path.join(local, 'Microsoft', 'WinGet', 'Links', 'mpv.exe'));
  add('mpv', 'C:\\ProgramData\\chocolatey\\bin\\mpv.exe');
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    add('mpv', path.join(dir, 'mpv.exe')); add('VLC', path.join(dir, 'vlc.exe'));
  }
  // mpv eerst (standaardspeler), daarna de rest in gevonden volgorde
  const all = [...found.values()];
  return [...all.filter(p => /^mpv/i.test(p.name)), ...all.filter(p => !/^mpv/i.test(p.name))];
}

function splitArgs(s) {
  const out = []; const re = /"([^"]*)"|(\S+)/g; let m;
  while ((m = re.exec(s || ''))) out.push(m[1] !== undefined ? m[1] : m[2]);
  return out;
}

function writePlaylist(items) {
  const dir = path.join(os.tmpdir(), 'kijkdoos');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `lijst-${Date.now()}.m3u`);
  const clean = t => String(t || '').replace(/[\r\n]+/g, ' ');
  fs.writeFileSync(file, '#EXTM3U\n' + items.map(i => `#EXTINF:-1,${clean(i.title)}\n${clean(i.url)}\n`).join(''), 'utf8');
  return file;
}
function cleanTemp() {
  const dir = path.join(os.tmpdir(), 'kijkdoos');
  try { for (const f of fs.readdirSync(dir)) { const p = path.join(dir, f); if (Date.now() - fs.statSync(p).mtimeMs > 12 * 3600e3) fs.unlinkSync(p); } } catch {}
}

ipcMain.handle('kd:detectPlayers', () => detectPlayers());
ipcMain.handle('kd:browsePlayer', async () => {
  const r = await dialog.showOpenDialog(BrowserWindow.getFocusedWindow() || undefined,
    { title: 'Kies een mediaspeler', properties: ['openFile'], filters: [{ name: 'Programma', extensions: ['exe'] }] });
  return r.canceled ? null : r.filePaths[0];
});
/**
 * Start de speler. Bij meerdere afleveringen wordt een afspeellijst (.m3u) geopend, beginnend bij de
 * gekozen aflevering; VLC, mpv, MPC-HC en PotPlayer spelen die vanzelf achter elkaar af.
 */
ipcMain.handle('kd:openPlayer', async (_e, o) => {
  const exe = o && o.path;
  if (!exe || !fs.existsSync(exe)) return { ok: false, msg: 'Speler niet gevonden: ' + exe };
  const list = Array.isArray(o.playlist) && o.playlist.length ? o.playlist : [{ url: o.url, title: o.title }];
  const multi = list.length > 1;
  const target = multi ? writePlaylist(list) : o.url;
  const tokens = splitArgs(o.args);
  const sub = t => t.replace(/\{url\}/g, target).replace(/\{title\}/g, o.title || '');
  const argv = tokens.map(sub);
  let subEnv = {};
  if (!tokens.some(t => t.includes('{url}'))) argv.push(target);
  const base = path.basename(exe).toLowerCase();
  if (!multi && /^mpv/.test(base) && o.title) argv.unshift('--force-media-title=' + o.title);
  // Ondertitel van OpenSubtitles: mpv kan een URL aan; VLC heeft een bestand nodig
  if (o.subUrl && !multi) {
    if (/^mpv/.test(base)) {
      // OpenSubtitles als terugval: een klein Lua-script kijkt 30 s na het starten of er een Nederlands spoor is en voegt anders de OpenSubtitles-ondertitel toe
      // (--sub-file zou altijd voorrang krijgen op ingebouwde sporen)
      try {
        const lua = path.join(os.tmpdir(), 'kijkdoos', 'kd-sub.lua'); fs.mkdirSync(path.dirname(lua), { recursive: true });
        fs.writeFileSync(lua, [
          'local url = os.getenv("KD_SUB_URL")', 'local lang = os.getenv("KD_SUB_LANG") or "nl"',
          'local function dutch(t)', '  local s = ((t.lang or "") .. " " .. (t.title or "")):lower()',
          '  return s:find("^nl") or s:find("nld") or s:find("dut") or s:find("nederland") or s:find("flemish") or s:find("vlaams")', 'end',
          'if url and url ~= "" then', '  mp.register_event("file-loaded", function()',
          '    mp.add_timeout(30, function()',
          '      local any = false', '      for _, t in ipairs(mp.get_property_native("track-list") or {}) do',
          '        if t.type == "sub" then any = true; if dutch(t) then return end end', '      end',
          '      if any and lang ~= "nl" then return end',
          '      mp.commandv("sub-add", url, "select", "OpenSubtitles", lang)', '    end)', '  end)', 'end', ''].join('\n'));
        argv.unshift('--script-append=' + lua); subEnv = { KD_SUB_URL: o.subUrl, KD_SUB_LANG: o.subLang || 'nl' };
      } catch {}
    }
    else if (/^vlc/.test(base)) {
      try {
        const r = await fetch(o.subUrl); if (r.ok) { const f = path.join(os.tmpdir(), 'kijkdoos', 'sub-' + Date.now() + '.srt'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, Buffer.from(await r.arrayBuffer())); argv.unshift('--sub-file=' + f); }
      } catch {}
    }
  }
  // Voortgang: een Lua-script schrijft per bestand positie/duur/uitgekeken weg; na afloop geven we dat door aan de app (gezien-vinkjes, verder kijken)
  let trackFile = null;
  if (/^mpv/.test(base) && !o.live && o.token) {
    try {
      const dir = path.join(os.tmpdir(), 'kijkdoos'); fs.mkdirSync(dir, { recursive: true });
      const lua = path.join(dir, 'kd-track.lua'); trackFile = path.join(dir, 'track-' + o.token + '.tsv');
      fs.writeFileSync(lua, String.raw`local file = os.getenv("KD_TRACK_FILE")
if file and file ~= "" then
  local rec, order, last = {}, {}, nil
  local function snap()
    local p = mp.get_property("path"); if not p then return end
    local pos, dur = mp.get_property_number("time-pos"), mp.get_property_number("duration")
    if not pos then return end
    if not rec[p] then rec[p] = { done = false }; table.insert(order, p) end
    rec[p].pos = pos; rec[p].dur = dur or 0; last = p
  end
  local function flush()
    local f = io.open(file, "w"); if not f then return end
    for _, p in ipairs(order) do local r = rec[p]; f:write(p, "	", string.format("%.0f", r.pos or 0), "	", string.format("%.0f", r.dur or 0), "	", r.done and "1" or "0", "
") end
    f:close()
  end
  mp.add_periodic_timer(5, function() snap(); flush() end)
  mp.register_event("end-file", function(ev)
    snap()
    if ev and ev.reason == "eof" and last and rec[last] then rec[last].done = true end
    flush()
  end)
  mp.register_event("shutdown", function() snap(); flush() end)
end
`);
      argv.unshift('--script-append=' + lua); subEnv = { ...subEnv, KD_TRACK_FILE: trackFile };
    } catch { trackFile = null; }
  }
  // Hervatten + ondertitels: mpv bewaart zelf je positie; VLC vragen we dat ook te doen. NL-ondertitel (ook ingebouwde sporen), anders EN.
  if (/^mpv/.test(base)) argv.unshift('--slang=nl,nld,dut,nl-NL,nl-BE,en,eng', '--hls-bitrate=max', '--cache=yes', '--demuxer-max-bytes=256MiB', '--demuxer-readahead-secs=60', ...(o.live ? [] : ['--save-position-on-quit']));
  else if (/^vlc/.test(base)) argv.unshift('--sub-language=nl,en', ...(o.live ? [] : ['--qt-continue=2']));
  return new Promise(resolve => {
    try {
      const p = spawn(exe, argv, { detached: true, stdio: 'ignore', env: { ...process.env, ...subEnv } });
      p.on('error', e => resolve({ ok: false, msg: e.message }));
      p.on('spawn', () => { p.unref(); resolve({ ok: true }); });
      if (trackFile) p.on('exit', () => {
        let tracks = [];
        try {
          tracks = fs.readFileSync(trackFile, 'utf8').split('\n').filter(Boolean).map(l => { const [u, pos, dur, done] = l.split('\t'); return { url: u, pos: +pos, dur: +dur, done: done === '1' }; });
          fs.unlinkSync(trackFile);
        } catch {}
        for (const w of BrowserWindow.getAllWindows()) { try { w.webContents.send('kd:playerexit', { token: o.token, tracks }); } catch {} }
      });
    } catch (e) { resolve({ ok: false, msg: e.message }); }
  });
});

// ---------- Downloads (offline kijken) ----------
const dl = require('./download');
const dlDir = () => path.join(app.getPath('userData'), 'downloads');
ipcMain.handle('kd:download', (e, o) => dl.download(dlDir(), o, (got, total) => { try { e.sender.send('kd:dlprogress', { id: o.id, got, total }); } catch {} }));
ipcMain.handle('kd:dlpause', (_e, id) => dl.pause(id));
ipcMain.handle('kd:dlremove', (_e, id) => dl.remove(dlDir(), id));
ipcMain.handle('kd:dlfolder', () => shell.openPath(dlDir()));

// ---------- Casten (Chromecast / Google TV) ----------
const cast = require('./cast');
ipcMain.handle('kd:castDevices', () => cast.scan());
ipcMain.handle('kd:castStart', async (_e, o) => { try { await cast.start(o); return { ok: true }; } catch (e) { return { ok: false, msg: e && e.message || 'Casten mislukt' }; } });
ipcMain.handle('kd:castControl', (_e, o) => { cast.control(o && o.action, o && o.ms); return true; });
ipcMain.handle('kd:castState', () => cast.state());

app.whenReady().then(() => {
  cleanTemp(); createWindow();
  cast.onState(st => { for (const w of BrowserWindow.getAllWindows()) { try { w.webContents.send('kd:caststate', st); } catch {} } });
});
app.on('window-all-closed', () => app.quit());
