// The camera, on demand: a small button on the floating UI and the stream behind it. The sidecar owns the on/off
// state (the panel's button and the idle timeout live there too); this page opens the Mac camera when told it's on,
// shows a red "camera on" light, and answers a frame request with one downscaled JPEG. Frames are only held in
// memory, never saved. Only the overlay that holds the sidekick opens the camera (there is one per screen).
// The overlay is click-through, so the host asks Roamie.cameraHit(x, y) (and on Linux Roamie.cameraRect()).
// API: Roamie.camera.set(on) .frame() → base64 JPEG | null, Roamie.cameraHit(x, y), Roamie.cameraRect()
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
`;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  let btn = null, label = null, stream = null, video = null, starting = 0, on = false;
  const send = (m) => window.__TAURI__?.core?.invoke?.('sidecar_send', { msg: m }).catch(() => {});
  const stop = () => {
    starting++;
    stream?.getTracks().forEach((t) => t.stop());
    stream = null;
    if (video) { video.srcObject = null; video = null; }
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
  };
  R.camera = api;
  // Always there (off by default), so the button can be pressed.
  if (document.body) build(); else addEventListener('DOMContentLoaded', build, { once: true });
  const over = (x, y) => { const r = btn?.getBoundingClientRect(); return !!r && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom; };
  R.cameraHit = over;
  R.cameraRect = () => { const r = btn?.getBoundingClientRect(); return r ? [r.left, r.top, r.width, r.height] : null; };
})();
