// Windows-app: laadt de web-app zonder browserbeperkingen (geen CORS, http-streams toegestaan)
// en kan streams doorgeven aan een externe speler (VLC, mpv, MPC-HC, PotPlayer, …).
const { app, BrowserWindow, shell, ipcMain, dialog, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const net = require('net');

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

// Ingebouwde mpv: mpv tekent in een apart, door Kijkdoos aangestuurd (niet-Chromium) hostvenster, zodat Kijkdoos gewoon
// met hardwareversnelling kan blijven tekenen. De oude methode (hardwareversnelling van Kijkdoos uitzetten via een vlag)
// is niet meer nodig: een eventuele oude vlag wordt hier opgeruimd.
const embedSwFlag = () => path.join(app.getPath('userData'), 'embed-sw.flag');
try { fs.rmSync(embedSwFlag(), { force: true }); } catch {}
ipcMain.handle('kd:embedSw', () => ({ ok: true }));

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

// ---------- Ingebouwde mpv: mpv tekent in een venster dat precies over Kijkdoos ligt (--wid) ----------
// Het hostvenster is eigendom van het hoofdvenster: het beweegt, schaalt, minimaliseert en gaat volledig scherm mee,
// zodat mpv voelt als de speler van de app zelf. Toetsen gaan via mpv's IPC-pijp naar mpv; Esc/Backspace = terug.
let embedRun = null;
const MPV_KEYS = {
  ArrowLeft: 'LEFT', ArrowRight: 'RIGHT', ArrowUp: 'UP', ArrowDown: 'DOWN', ' ': 'SPACE', Enter: 'ENTER', Escape: 'ESC',
  Backspace: 'BS', Tab: 'TAB', PageUp: 'PGUP', PageDown: 'PGDWN', Home: 'HOME', End: 'END', Delete: 'DEL', Insert: 'INS',
  MediaPlayPause: 'PLAYPAUSE', MediaTrackNext: 'NEXT', MediaTrackPrevious: 'PREV', MediaStop: 'STOP',
  AudioVolumeUp: 'VOLUME_UP', AudioVolumeDown: 'VOLUME_DOWN', AudioVolumeMute: 'MUTE',
};
function mpvKey(input) {
  let k = MPV_KEYS[input.key] || (/^F\d{1,2}$/.test(input.key) ? input.key : input.key && input.key.length === 1 ? input.key : null);
  if (!k) return null;
  if (input.shift && k.length > 1) k = 'Shift+' + k;
  if (input.alt) k = 'Alt+' + k;
  if (input.control) k = 'Ctrl+' + k;
  return k;
}
function embedLua() {
  const lua = path.join(os.tmpdir(), 'kijkdoos', 'kd-embed.lua'); fs.mkdirSync(path.dirname(lua), { recursive: true });
  fs.writeFileSync(lua, [
    'local fs = false',
    'mp.register_script_message("kd-fs-state", function(v) fs = (v == "yes") end)',
    'local function full() mp.commandv("script-message", "kd-fullscreen") end',
    'local function back() mp.command("quit") end',
    'mp.add_forced_key_binding("ESC", "kd-esc", function() if fs then full() else back() end end)',
    'mp.add_forced_key_binding("BS", "kd-back", back)',
    'mp.add_forced_key_binding("MBTN_BACK", "kd-mback", back)',
    'mp.add_forced_key_binding("f", "kd-f", full)',
    'mp.add_forced_key_binding("F11", "kd-f11", full)',
    'mp.add_forced_key_binding("MBTN_LEFT_DBL", "kd-dbl", full)',
    'local shown = false',
    'mp.register_event("file-loaded", function()',
    '  if shown then return end; shown = true',
    '  mp.osd_message("Esc of Backspace = terug naar Kijkdoos   ·   F = volledig scherm", 4)',
    'end)', ''].join('\n'));
  return lua;
}
function killRun(r) { if (!r) return; r.killed = true; try { r.proc && r.proc.kill(); } catch {} }
function closeEmbed() {
  const r = embedRun; if (!r) return; embedRun = null;
  try { r.sock && r.sock.destroy(); } catch {}
  r.unhook();
  try { r.put && r.put('quit'); } catch {}
  try { setTimeout(() => { try { r.host.kill(); } catch {} }, 300); } catch {}
  try { if (!r.parent.isDestroyed()) { r.parent.focus(); r.parent.webContents.focus(); } } catch {}
}
// Hostvenster zonder Chromium: een klein PowerShell/WinForms-programma maakt een randloos venster dat eigendom is van
// Kijkdoos en er precies overheen ligt. mpv tekent daarin (--wid). Omdat het geen Chromium-venster is, legt DirectComposition
// zich er niet overheen en blijft hardwareversnelling in Kijkdoos aan.
function hostScript() {
  const f = path.join(os.tmpdir(), 'kijkdoos', 'kd-host.ps1'); fs.mkdirSync(path.dirname(f), { recursive: true });
  const cs = [
    'using System;', 'using System.Drawing;', 'using System.Threading;', 'using System.Windows.Forms;', 'using System.Runtime.InteropServices;',
    'public class KdOwner : IWin32Window { public IntPtr Handle { get; private set; } public KdOwner(IntPtr h) { Handle = h; } }',
    'public class KdHost : Form {',
    '  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();',
    '  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);',
    '  [DllImport("user32.dll")] static extern IntPtr SetFocus(IntPtr h);',
    '  public KdHost() { FormBorderStyle = FormBorderStyle.None; ShowInTaskbar = false; StartPosition = FormStartPosition.Manual; BackColor = Color.Black; Text = "Kijkdoos mpv"; }',
    '  protected override void OnFormClosing(FormClosingEventArgs e) { if (e.CloseReason == CloseReason.UserClosing) e.Cancel = true; base.OnFormClosing(e); }',
    '  void FocusChild() { IntPtr c = GetWindow(Handle, 5); if (c != IntPtr.Zero) SetFocus(c); }',
    '  static Rectangle Parse(string[] p, int i) { return new Rectangle(int.Parse(p[i]), int.Parse(p[i + 1]), int.Parse(p[i + 2]), int.Parse(p[i + 3])); }',
    '  public static void Run(long parent, string bounds) {',
    '    SetProcessDPIAware();',
    '    var f = new KdHost();',
    '    f.Bounds = Parse(bounds.Split(\',\'), 0);',
    '    f.Show(new KdOwner(new IntPtr(parent)));',
    '    Console.Out.WriteLine("HWND " + f.Handle.ToInt64()); Console.Out.Flush();',
    '    var t = new Thread(() => {',
    '      string line;',
    '      while ((line = Console.In.ReadLine()) != null) {',
    '        string[] p = line.Split(\' \');',
    '        if (p[0] == "bounds" && p.Length == 5) { Rectangle r = Parse(p, 1); f.BeginInvoke((Action)(() => { f.Bounds = r; })); }',
    '        else if (p[0] == "focus") f.BeginInvoke((Action)(() => { f.FocusChild(); }));',
    '        else if (p[0] == "quit") break;',
    '      }',
    '      f.BeginInvoke((Action)(() => { Application.ExitThread(); }));',
    '    });',
    '    t.IsBackground = true; t.Start();',
    '    Application.Run();',
    '  }',
    '}'].join('\n');
  fs.writeFileSync(f, ['param([string]$Parent, [string]$Bounds)', "$ErrorActionPreference = 'Stop'",
    'Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @\'', cs, '\'@',
    '[KdHost]::Run([long]$Parent, $Bounds)', ''].join('\r\n'), 'utf8');
  return f;
}
async function startEmbed(parent, token) {
  if (embedRun) { killRun(embedRun); closeEmbed(); }
  const rect = () => screen.dipToScreenRect(parent, parent.getContentBounds());   // Electron werkt in DIP, het hostvenster in echte pixels
  const r0 = rect();
  const h = parent.getNativeWindowHandle();
  const parentHwnd = (h.length >= 8 ? h.readBigUInt64LE(0) : BigInt(h.readUInt32LE(0))).toString();
  const hostLog = path.join(os.tmpdir(), 'kijkdoos', 'host.log'); try { fs.writeFileSync(hostLog, ''); } catch {}
  const proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', hostScript(),
    '-Parent', parentHwnd, '-Bounds', [r0.x, r0.y, r0.width, r0.height].join(',')], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  proc.stderr.on('data', d => { try { fs.appendFileSync(hostLog, d); } catch {} });
  proc.stdin.on('error', () => {});
  const put = line => { try { if (!proc.stdin.destroyed) proc.stdin.write(line + '\n'); } catch {} };
  const sync = () => { try { if (!parent.isDestroyed()) { const b = rect(); put('bounds ' + [b.x, b.y, b.width, b.height].join(' ')); } } catch {} };
  const later = () => { sync(); setTimeout(sync, 120); setTimeout(sync, 450); };
  const evs = ['move', 'resize', 'maximize', 'unmaximize', 'restore', 'enter-full-screen', 'leave-full-screen'];
  evs.forEach(ev => parent.on(ev, later));
  const fsState = () => send(['script-message', 'kd-fs-state', parent.isFullScreen() ? 'yes' : 'no']);
  parent.on('enter-full-screen', fsState); parent.on('leave-full-screen', fsState);
  const onClose = () => { killRun(run); closeEmbed(); };
  parent.on('closed', onClose);
  const unhook = () => { evs.forEach(ev => parent.removeListener(ev, later)); parent.removeListener('enter-full-screen', fsState); parent.removeListener('leave-full-screen', fsState); parent.removeListener('closed', onClose); };
  const run = embedRun = { parent, host: proc, put, unhook, proc: null, sock: null, pipe: '\\\\.\\pipe\\kijkdoos-mpv-' + token };
  function send(cmd) { try { if (run.sock && !run.sock.destroyed) run.sock.write(JSON.stringify({ command: cmd }) + '\n'); } catch {} }
  run.send = send;
  run.connect = (tries = 40) => {
    if (embedRun !== run) return;
    const sock = net.connect(run.pipe);
    let buf = '';
    sock.on('connect', () => { run.sock = sock; fsState(); put('focus'); setTimeout(() => put('focus'), 1000); });
    sock.on('data', d => {
      buf += d.toString('utf8'); let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.event !== 'client-message' || !m.args) continue;
        if (m.args[0] === 'kd-fullscreen') parent.setFullScreen(!parent.isFullScreen());
      }
    });
    sock.on('error', () => { if (!run.sock && tries > 0) setTimeout(() => run.connect(tries - 1), 250); });
  };
  // wachten tot het hostvenster er is (de eerste keer compileert PowerShell het even)
  run.wid = await new Promise((resolve, reject) => {
    let buf = '';
    const t = setTimeout(() => reject(new Error('hostvenster startte niet')), 20000);
    proc.stdout.on('data', d => { buf += d; const m = /HWND (\d+)/.exec(buf); if (m) { clearTimeout(t); resolve(m[1]); } });
    proc.on('error', e => { clearTimeout(t); reject(e); });
    proc.on('exit', () => { clearTimeout(t); reject(new Error('hostvenster stopte')); });
  });
  proc.on('exit', () => { if (embedRun === run && run.proc) { /* hostvenster weg terwijl mpv speelt: mpv sluiten */ killRun(run); } });
  return run;
}
app.on('before-quit', () => { killRun(embedRun); });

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
ipcMain.handle('kd:openPlayer', async (evt, o) => {
  let exe = o && o.path;
  if (!exe || !fs.existsSync(exe)) {
    // Bewaard pad klopt niet meer (bijv. de portable .exe pakt mpv bij elke start in een andere tijdelijke map uit,
    // of de speler is verwijderd): val terug op de meegeleverde/gevonden mpv in plaats van te stoppen.
    const alt = detectPlayers()[0];
    if (!alt) return { ok: false, msg: 'Speler niet gevonden: ' + exe };
    exe = alt.path;
  }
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
  if (o.subUrl) {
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
          '    if (mp.get_property_number("playlist-pos") or 0) > 0 then return end',   // alleen de eerste titel: de ondertitel hoort bij die aflevering
          '    mp.add_timeout(6, function()',
          '      local any = false', '      for _, t in ipairs(mp.get_property_native("track-list") or {}) do',
          '        if t.type == "sub" then any = true; if dutch(t) then return end end', '      end',
          '      if any and lang ~= "nl" then return end',
          '      mp.commandv("sub-add", url, "select", "OpenSubtitles", lang)', '    end)', '  end)', 'end', ''].join('\n'));
        argv.unshift('--scripts-append=' + lua); subEnv = { KD_SUB_URL: o.subUrl, KD_SUB_LANG: o.subLang || 'nl' };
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
    for _, p in ipairs(order) do local r = rec[p]; f:write(p, "	", string.format("%.0f", r.pos or 0), "	", string.format("%.0f", r.dur or 0), "	", r.done and "1" or "0", "\n") end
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
      argv.unshift('--scripts-append=' + lua); subEnv = { ...subEnv, KD_TRACK_FILE: trackFile };
    } catch { trackFile = null; }
  }
  // Hervatten + ondertitels: mpv bewaart zelf je positie; VLC vragen we dat ook te doen. NL-ondertitel (ook ingebouwde sporen), anders EN.
  const isMpv = /^mpv/.test(base);
  const parent = BrowserWindow.fromWebContents(evt.sender);
  // Ingebouwd afspelen: mpv in het Kijkdoos-venster (niet voor mpv.net, dat --wid niet zo ondersteunt)
  const canEmbed = o.embed === true && /^mpv(\.exe|\.com)?$/.test(base) && !!parent && process.platform === 'win32';
  const logFile = path.join(os.tmpdir(), 'kijkdoos', 'mpv.log');
  let defaults = [];
  if (isMpv) {
    try { fs.mkdirSync(path.dirname(logFile), { recursive: true }); fs.writeFileSync(logFile, ''); } catch {}
    defaults = ['--log-file=' + logFile, '--slang=nl,nld,dut,nl-NL,nl-BE,en,eng', '--tls-verify=no', '--hls-bitrate=max', '--cache=yes', '--demuxer-max-bytes=256MiB', '--demuxer-readahead-secs=60', '--hwdec=auto-safe', ...(o.live ? [] : ['--save-position-on-quit'])];
    // "Van begin af": mpv hervat anders zelf vanaf de bewaarde positie (watch_later)
    if (o.fromStart && !o.live) defaults.push('--resume-playback=no', '--start=0');
  } else if (/^vlc/.test(base)) defaults = ['--sub-language=nl,en', ...(o.live ? [] : [o.fromStart ? '--qt-continue=0' : '--qt-continue=2']), ...(o.fromStart && !o.live ? ['--start-time=0'] : [])];
  const notice = msg => { try { if (parent && !parent.isDestroyed()) parent.webContents.send('kd:notice', msg); } catch {} };
  const lastLogLine = () => {
    try {
      const lines = fs.readFileSync(logFile, 'utf8').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      // Echte oorzaak = de [e]/[f]-regels van ffmpeg/stream/file/demuxer (de laatste regel zegt alleen "loading failed").
      // URL's (met inloggegevens) laten we nooit zien.
      const clean = t => t.replace(/https?:\/\/\S+/gi, '<url>').replace(/\s+/g, ' ').trim();
      const errs = [];
      for (const l of lines) {
        const m = /^\[\s*[\d.]+\]\[(e|f)\]\[([\w-]+)\]\s*(.*)$/.exec(l);
        if (!m || /^(cplayer|ytdl_hook|stats|osc|console|select)$/.test(m[2])) continue;
        const t = m[2] + ': ' + clean(m[3]); if (t && !errs.includes(t)) errs.push(t);
      }
      if (errs.length) return errs.slice(-2).join(' · ').slice(0, 220);
      const bad = [...lines].reverse().find(l => /\b(fatal|error|failed|cannot|can't|unable)\b/i.test(l));
      return clean(String(bad || lines[lines.length - 1] || '').replace(/^\[[^\]]*\]\s*/, '')).slice(0, 180);
    } catch { return ''; }
  };
  const readTracks = () => {
    let tracks = [];
    try {
      tracks = fs.readFileSync(trackFile, 'utf8').split('\n').filter(Boolean).map(l => { const [u, pos, dur, done] = l.split('\t'); return { url: u, pos: +pos, dur: +dur, done: done === '1' }; });
      fs.unlinkSync(trackFile);
    } catch {}
    return tracks;
  };
  const launch = async useEmbed => {
    let run = null, args = argv;
    if (useEmbed) {
      try {
        run = await startEmbed(parent, o.token || ('e' + Date.now()));
        args = ['--wid=' + run.wid, '--input-ipc-server=' + run.pipe, '--force-window=yes', '--keep-open=no', '--idle=no', '--d3d11-flip=no',   // flip-model + --wid geeft in nieuwere mpv een zwart beeld met geluid
          '--osc=yes', '--script-opts=osc-layout=bottombar,osc-seekbarstyle=bar,osc-hidetimeout=1500', '--cursor-autohide=1200',
          '--scripts-append=' + embedLua(), ...argv];
      } catch { closeEmbed(); run = null; args = argv; }
    }
    args = [...defaults, ...args];
    return new Promise(resolve => {
    const t0 = Date.now();
    let settled = false;
    const settle = r => { if (!settled) { settled = true; resolve(r); } };
    try {
      const p = spawn(exe, args, { detached: !run, stdio: 'ignore', env: { ...process.env, ...subEnv } });
      p.on('error', e => { if (run) closeEmbed(); settle({ ok: false, msg: e.message }); });
      p.on('spawn', () => { if (run) { run.proc = p; run.connect(); } else p.unref(); settle({ ok: true, embedded: !!run, path: exe }); });
      p.on('exit', code => {
        const early = Date.now() - t0 < 10000, intended = !!(run && run.killed);
        if (run && embedRun === run) closeEmbed();
        if (isMpv && early && !intended && code !== 0) {
          // 0 = gewoon gesloten; 2/3/4 = stream niet te openen / signaal: dat verandert een los venster niet.
          if (run && ![2, 3, 4].includes(code)) {
            notice('Ingebouwde mpv startte niet (' + (lastLogLine() || 'code ' + code) + ') — opnieuw in een los mpv-venster');
            launch(false); return;                    // één keer terugvallen; de voortgang wordt na afloop van die tweede run doorgegeven
          }
          notice('mpv stopte direct' + (lastLogLine() ? ': ' + lastLogLine() : ' (code ' + code + ')'));
        }
        if (trackFile) {
          const tracks = readTracks();
          for (const w of BrowserWindow.getAllWindows()) { try { w.webContents.send('kd:playerexit', { token: o.token, tracks }); } catch {} }
        }
      });
    } catch (e) { if (run) closeEmbed(); settle({ ok: false, msg: e.message }); }
    });
  };
  return launch(canEmbed);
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
