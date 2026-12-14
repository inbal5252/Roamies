// The camera, on demand: a small button on the floating UI and the stream behind it. The sidecar owns the on/off
// state (the panel's button and the idle timeout live there too); this page opens the Mac camera when told it's on,
// shows a red "camera on" light, and answers a frame request with one downscaled JPEG. Frames are only held in
// memory, never saved. Only the overlay that holds the sidekick opens the camera (there is one per screen).
// The overlay is click-through, so the host asks Roamie.cameraHit(x, y) (and on Linux Roamie.cameraRect()).
// While it's on, a small mirrored self-view (the SAME stream, a second muted <video>, nothing sent anywhere) sits in a
// corner so you see what Jarvis sees; its "sent to Jarvis" tag lights for a moment each time a frame is taken for him.
// Click-through except its close button (Roamie.cameraHit / cameraPreviewRect); the sidecar's cameraPreview,
// cameraPreviewCorner and cameraPreviewSize settings arrive as { kind: 'camera_preview', on, corner, width }.
// API: Roamie.camera.set(on) .frame() → base64 JPEG | null .preview(cfg), Roamie.cameraHit(x, y), Roamie.cameraRect(), Roamie.cameraPreviewRect()
(() => {
  const R = window.Roamie;
  const MAX = 1568; // the longest side, as for screenshots (tools.mjs fitImage)
  // The size a frame is sent at: at most MAX on its long side, never enlarged.
  R.cameraFit = (w, h) => { const k = Math.min(1, MAX / Math.max(w, h, 1)); return [Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k))]; };
  if (typeof document === 'undefined') return;
  const owner = !window.ROAMIE_ONLY || window.ROAMIE_ONLY.includes('sidekick');
  if (!owner) return;

  const css = `
.cam-btn { position: fixed; right: 14px; bottom: 14px; z-index: 6; display: flex; align-items: center; gap: 6px; height: 28px; padding: 0 10px;
  border: 1px solid var(--roam-edge); border-radius: var(--roam-radius); background: var(--roam-panel); color: var(--roam-muted);
  font: 500 11px/1 var(--roam-mono); cursor: pointer; opacity: .55; transition: opacity .14s; }
.cam-btn:hover, .cam-btn:focus-visible, .cam-btn.on { opacity: 1; }
.cam-btn svg { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.cam-btn.on { color: #ff6b6b; border-color: #ff6b6b; }
.cam-btn .cam-dot { display: none; width: 7px; height: 7px; border-radius: 50%; background: #ff3b30; box-shadow: 0 0 6px #ff3b30; animation: cam-pulse 1.6s ease-in-out infinite; }
.cam-btn.on .cam-dot { display: block; }
@keyframes cam-pulse { 50% { opacity: .35; } }
@media (prefers-reduced-motion: reduce) { .cam-btn .cam-dot { animation: none; } }
.cam-pv { position: fixed; z-index: 6; display: none; width: var(--pv-w, 200px); aspect-ratio: 16 / 9; overflow: hidden; pointer-events: none;
  border: 1px solid var(--roam-edge); border-radius: 12px; background: #000; box-shadow: 0 4px 18px rgba(0,0,0,.35); }
.cam-pv.on { display: block; }
.cam-pv.bottom-left { left: 14px; bottom: 14px; } .cam-pv.top-left { left: 14px; top: 14px; } .cam-pv.top-right { right: 14px; top: 14px; }
.cam-pv.bottom-right { right: 14px; bottom: 86px; } /* above the camera button and the guide pill */
.cam-pv video { width: 100%; height: 100%; object-fit: cover; transform: scaleX(-1); display: block; }
.cam-pv .pv-live { position: absolute; left: 8px; top: 7px; width: 7px; height: 7px; border-radius: 50%; background: #ff3b30; box-shadow: 0 0 6px #ff3b30; animation: cam-pulse 1.6s ease-in-out infinite; }
.cam-pv .pv-tag { position: absolute; left: 0; right: 0; bottom: 0; padding: 12px 8px 4px; font: 500 9px/1 var(--roam-mono); color: #fff; opacity: .7;
  background: linear-gradient(transparent, rgba(0,0,0,.6)); transition: opacity .2s; }
.cam-pv .pv-tag.sent { opacity: 1; color: #ff9a92; }
.cam-pv .pv-x { position: absolute; right: 4px; top: 4px; width: 20px; height: 20px; padding: 0; border: 0; border-radius: 50%; pointer-events: auto; cursor: pointer;
  background: rgba(0,0,0,.55); color: #fff; font: 600 12px/1 var(--roam-mono); opacity: .6; }
.cam-pv .pv-x:hover, .cam-pv .pv-x:focus-visible { opacity: 1; }
@media (prefers-reduced-motion: reduce) { .cam-pv .pv-live { animation: none; } }
`;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  let btn = null, label = null, stream = null, video = null, starting = 0, on = false;
  let pv = null, pvVideo = null, pvTag = null, pvX = null, pvHidden = false, pvTimer = 0, pvCfg = { on: true, corner: 'bottom-left', width: 200 };
  const send = (m) => window.__TAURI__?.core?.invoke?.('sidecar_send', { msg: m }).catch(() => {});
  // The self-view: only while the camera is on, a stream is held, the setting is on and it wasn't closed this time.
  const paintPreview = () => {
    const show = on && !!stream && pvCfg.on && !pvHidden;
    if (show && !pv) buildPreview();
    if (!pv) return;
    pv.className = `cam-pv ${pvCfg.corner}${show ? ' on' : ''}`;
    pv.style.setProperty('--pv-w', `${pvCfg.width}px`);
    if (show) { if (pvVideo.srcObject !== stream) { pvVideo.srcObject = stream; pvVideo.play?.().catch(() => {}); } }
    else { pvVideo.srcObject = null; clearTimeout(pvTimer); pvTag.classList.remove('sent'); }
  };
  const buildPreview = () => {
    pv = document.createElement('div'); pv.className = 'cam-pv';
    pvVideo = document.createElement('video'); pvVideo.muted = true; pvVideo.playsInline = true; pvVideo.setAttribute('aria-hidden', 'true');
    pvTag = document.createElement('span'); pvTag.className = 'pv-tag'; pvTag.textContent = 'only you see this';
    pvX = document.createElement('button'); pvX.type = 'button'; pvX.className = 'pv-x'; pvX.textContent = '×';
    pvX.title = 'Hide the preview (the camera stays on)'; pvX.setAttribute('aria-label', 'Hide the camera preview');
    pvX.addEventListener('click', () => { pvHidden = true; paintPreview(); });
    const dot = document.createElement('i'); dot.className = 'pv-live'; dot.setAttribute('aria-hidden', 'true');
    pv.append(pvVideo, dot, pvTag, pvX);
    document.body.appendChild(pv);
  };
  // A frame was just taken for the assistant: light the tag for a moment.
  const flashSent = () => {
    if (!pv || !pv.classList.contains('on')) return;
    pvTag.textContent = `sent to ${R.notch?.name ?? 'Jarvis'}`; pvTag.classList.add('sent');
    clearTimeout(pvTimer);
    pvTimer = setTimeout(() => { pvTag.textContent = 'only you see this'; pvTag.classList.remove('sent'); }, 2500);
  };
  const stop = () => {
    starting++;
    stream?.getTracks().forEach((t) => t.stop());
    stream = null;
    if (video) { video.srcObject = null; video = null; }
    pvHidden = false; // closed for this time only
    paintPreview();
  };
  const start = async () => {
    const mine = ++starting;
    try {
      const s = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
      if (mine !== starting || !on) { s.getTracks().forEach((t) => t.stop()); return; }
      stream = s;
      video = document.createElement('video');
      video.muted = true; video.playsInline = true; video.srcObject = s;
      await video.play();
      paintPreview();
    } catch (e) {
      // Permission refused or no camera: say so to the sidecar so every button shows it off again.
      if (mine === starting) { stop(); on = false; paint(); send({ type: 'camera_toggle', on: false }); }
    }
  };
  // One JPEG of what the camera sees now, shrunk to at most MAX px: base64 without the data: prefix, or null.
  const frame = () => {
    if (!video || !video.videoWidth) return null;
    const [w, h] = R.cameraFit(video.videoWidth, video.videoHeight);
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    c.getContext('2d').drawImage(video, 0, 0, w, h);
    const url = c.toDataURL('image/jpeg', 0.8);
    flashSent();
    return url.slice(url.indexOf(',') + 1);
  };
  const paint = () => {
    if (!btn) return;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
    btn.title = on ? 'Camera on: press to turn it off' : 'Turn the camera on so I can see';
    label.textContent = on ? 'camera on' : 'camera';
  };
  const build = () => {
    btn = document.createElement('button'); btn.type = 'button'; btn.className = 'cam-btn';
    btn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7h4l2-3h6l2 3h4v13H3zM12 17a4 4 0 100-8 4 4 0 000 8"/></svg><i class="cam-dot" aria-hidden="true"></i><span></span>';
    label = btn.querySelector('span');
    btn.addEventListener('click', () => send({ type: 'camera_toggle', on: !on }));
    document.body.appendChild(btn);
    paint();
  };
  const api = {
    set(next) {
      next = !!next;
      if (next === on && (btn || !next)) return;
      on = next;
      if (!btn) build();
      paint();
      if (on) start(); else stop();
    },
    frame,
    // { on, corner, width } from the sidecar's settings.
    preview(cfg) {
      pvCfg = { on: cfg?.on !== false, corner: ['bottom-left', 'bottom-right', 'top-left', 'top-right'].includes(cfg?.corner) ? cfg.corner : 'bottom-left',
        width: Math.min(400, Math.max(100, Number(cfg?.width) || 200)) };
      paintPreview();
    },
  };
  R.camera = api;
  // Always there (off by default), so the button can be pressed.
  if (document.body) build(); else addEventListener('DOMContentLoaded', build, { once: true });
  const inRect = (r, x, y) => !!r && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  // Only the preview's close button takes clicks; the picture itself lets them through.
  const pvRect = () => (pv?.classList.contains('on') ? pvX.getBoundingClientRect() : null);
  const over = (x, y) => inRect(btn?.getBoundingClientRect(), x, y) || inRect(pvRect(), x, y);
  R.cameraHit = over;
  R.cameraPreviewRect = () => { const r = pvRect(); return r ? [r.left, r.top, r.width, r.height] : null; };
  R.cameraRect = () => { const r = btn?.getBoundingClientRect(); return r ? [r.left, r.top, r.width, r.height] : null; };
})();
