// Guide mode's light: a small pill on the floating UI while the sidecar is watching the screen for guide mode
// (sidecar/coach.mjs), with a Stop button. The sidecar owns the state and sends { kind: 'coach', on, goal, paused };
// this only shows it. Hidden when off. Only the overlay that holds the sidekick shows it.
// API: Roamie.guide.set(msg), Roamie.guideHit(x, y), Roamie.guideRect()
(() => {
  const R = window.Roamie;
  if (!R || typeof document === 'undefined') return;
  if (window.ROAMIE_ONLY && !window.ROAMIE_ONLY.includes('sidekick')) return;
  const style = document.createElement('style');
  style.textContent = `
.guide-pill { position: fixed; right: 14px; bottom: 50px; z-index: 6; display: none; align-items: center; gap: 6px; height: 28px; padding: 0 10px;
  border: 1px solid #ff6b6b; border-radius: var(--roam-radius); background: var(--roam-panel); color: #ff6b6b; font: 500 11px/1 var(--roam-mono); cursor: pointer; }
.guide-pill.on { display: flex; }
.guide-pill i { width: 7px; height: 7px; border-radius: 50%; background: #ff3b30; box-shadow: 0 0 6px #ff3b30; animation: guide-pulse 1.6s ease-in-out infinite; }
@keyframes guide-pulse { 50% { opacity: .35; } }
@media (prefers-reduced-motion: reduce) { .guide-pill i { animation: none; } }`;
  document.head.appendChild(style);
  let pill = null, text = null;
  const build = () => {
    pill = document.createElement('button'); pill.type = 'button'; pill.className = 'guide-pill';
    pill.innerHTML = '<i aria-hidden="true"></i><span></span>';
    text = pill.querySelector('span');
    pill.addEventListener('click', () => window.__TAURI__?.core?.invoke?.('sidecar_send', { msg: { type: 'coach_stop' } }).catch(() => {}));
    document.body.appendChild(pill);
  };
  R.guide = {
    set(m) {
      if (!pill) build();
      pill.classList.toggle('on', !!m.on);
      text.textContent = m.paused ? 'guide paused (password) · stop' : 'guide watching your screen · stop';
      pill.title = m.on ? 'Press to stop guide mode' : '';
    },
  };
  const over = (x, y) => { const r = pill?.classList.contains('on') ? pill.getBoundingClientRect() : null; return !!r && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom; };
  R.guideHit = over;
  R.guideRect = () => { const r = pill?.classList.contains('on') ? pill.getBoundingClientRect() : null; return r ? [r.left, r.top, r.width, r.height] : null; };
})();
