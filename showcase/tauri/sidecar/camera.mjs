// The camera on demand: a button (panel or floating UI) turns it on, the `look` tool sees through it, and it turns
// itself off after a quiet spell. Off at every start. The page holding the stream (roamies/camera.js) sends a JPEG
// frame when asked; the latest one lives in memory only, is dropped when the camera goes off, and is never written to disk.

// How long the camera stays on with no use of `look` (and no press of the button) before it switches itself off.
export const CAMERA_IDLE_MS = 5 * 60 * 1000;
// How long `look` waits for the page to answer a frame request.
export const CAMERA_FRAME_WAIT_MS = 4000;

// The self-view in a corner of the screen while the camera is on (roamies/camera.js; local display only, never sent).
// Settings: cameraPreview (on/off, default on), cameraPreviewCorner (default bottom-left, away from the camera button and
// guide pill at bottom-right), cameraPreviewSize (width in px: small 150, medium 200, large 280).
export const PREVIEW_CORNERS = ['bottom-left', 'bottom-right', 'top-left', 'top-right'];
export const PREVIEW_SIZES = { small: 150, medium: 200, large: 280 };
export function previewSettings(config = {}) {
  const corner = PREVIEW_CORNERS.includes(config?.cameraPreviewCorner) ? config.cameraPreviewCorner : 'bottom-left';
  const size = Object.hasOwn(PREVIEW_SIZES, config?.cameraPreviewSize) ? config.cameraPreviewSize : 'medium';
  return { on: config?.cameraPreview !== false, corner, size, width: PREVIEW_SIZES[size] };
}

export function createCamera({ ui = () => {}, changed = () => {}, idleMs = CAMERA_IDLE_MS, waitMs = CAMERA_FRAME_WAIT_MS, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let on = false, timer = null, frame = null, wanted = null;
  const arm = () => { clearTimer(timer); timer = setTimer(() => set(false, 'idle'), idleMs); timer?.unref?.(); };
  const set = (next, why = 'button') => {
    next = !!next;
    if (next === on) { if (on) arm(); return on; }
    on = next;
    clearTimer(timer); timer = null;
    if (on) arm();
    else { frame = null; if (wanted) { wanted.done(null); wanted = null; } }
    ui({ kind: 'camera', on, why });
    changed(on, why);
    return on;
  };
  const asImage = (data) => (data ? { type: 'image', mediaType: 'image/jpeg', data } : null);
  const fetchFrame = async () => {
    if (wanted) return wanted.promise; // one request at a time; everyone gets its answer
    let done;
    const promise = new Promise((r) => { done = r; });
    const t = setTimer(() => { if (wanted?.promise === promise) { wanted = null; done(frame); } }, waitMs);
    t?.unref?.();
    wanted = { promise, done: (d) => { clearTimer(t); done(d); } };
    ui({ kind: 'camera_frame_request' });
    return promise;
  };
  return {
    get on() { return on; },
    set, toggle: () => set(!on),
    // A frame from the page: base64 JPEG. Ignored when the camera is off.
    frame(data) {
      if (!on || typeof data !== 'string' || !data) return;
      frame = data;
      if (wanted) { wanted.done(data); wanted = null; }
    },
    // The newest frame as an image block, asking the page for a fresh one first. Null when it never arrives.
    async look() {
      if (!on) return null;
      arm(); // using it counts as activity
      return asImage(await fetchFrame());
    },
    // The same, without counting as activity: for the Live frame feed, so streaming alone never keeps the camera on.
    async sample() {
      if (!on) return null;
      return asImage(await fetchFrame());
    },
  };
}
