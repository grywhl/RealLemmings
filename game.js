const WIDTH = 256, HEIGHT = 224, STEP = 1000 / 60.1;
const $ = id => document.getElementById(id);
const canvas = $("game"), context = canvas.getContext("2d", { alpha: false });
const keyMaps = [null,
  new Map(Object.entries({ ArrowUp: 0x0800, ArrowDown: 0x0400, ArrowLeft: 0x0200, ArrowRight: 0x0100,
    KeyZ: 0x4000, KeyX: 0x8000, KeyC: 0x0080, KeyV: 0x0010, Enter: 0x1000, ShiftRight: 0x2000 })),
  new Map(Object.entries({ KeyW: 0x0800, KeyS: 0x0400, KeyA: 0x0200, KeyD: 0x0100,
    KeyF: 0x4000, KeyG: 0x8000, KeyH: 0x0080, KeyR: 0x0010, Tab: 0x1000, KeyQ: 0x2000 })),
];
const heldKeys = new Set();
const latchedPads = [0, 0, 0];
// One pointer (mouse, pen or first finger) in game pixels; a press shorter than a tick still counts.
const pointer = { x: 0, y: 0, down: false, pressed: false, id: null };
let game, ready = false, playing = false, paused = false, failed = false;
let lastTime = 0, accumulator = 0;
let frameImage = null, imageBuffer = null, imagePointer = -1;
let titlePointer = 0;
let focusLost = false;
// Touch mode's debug control for the selector's size: on with debug in the page's address, or F2;
// while it is on, the size set last on this device is kept.
const RING_KEY = "big-lub-ring";
let debugControl = false, keptRing = 0;

function setState(state) {
  canvas.dataset.state = state;
}

function clearInputs() {
  heldKeys.clear();
  latchedPads.fill(0);
  pointer.down = pointer.pressed = false;
  pointer.id = null;
}

function sendPointer() {
  const active = !paused && !focusLost && !document.hidden;
  game._web_pointer(pointer.x, pointer.y, active && (pointer.down || pointer.pressed) ? 1 : 0);
  pointer.pressed = false;
}

function canvasPoint(event) {
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return [pointer.x, pointer.y];
  return [Math.floor((event.clientX - rect.left) * WIDTH / rect.width),
          Math.floor((event.clientY - rect.top) * HEIGHT / rect.height)];
}

function keyboardPad(player) {
  let result = 0;
  for (const code of heldKeys) result |= keyMaps[player].get(code) || 0;
  return result;
}

function gamepadPad(index) {
  let pads;
  try { pads = navigator.getGamepads?.(); } catch { return 0; }
  const pad = pads?.[index];
  if (!pad?.connected) return 0;
  const pressed = i => !!pad.buttons[i]?.pressed;
  let result = 0;
  if (pressed(12) || (pad.axes[1] || 0) < -0.4) result |= 0x0800;
  if (pressed(13) || (pad.axes[1] || 0) > 0.4) result |= 0x0400;
  if (pressed(14) || (pad.axes[0] || 0) < -0.4) result |= 0x0200;
  if (pressed(15) || (pad.axes[0] || 0) > 0.4) result |= 0x0100;
  if (pressed(2)) result |= 0x4000;
  if (pressed(0)) result |= 0x8000;
  if (pressed(1)) result |= 0x0080;
  if (pressed(3)) result |= 0x0040;
  if (pressed(4)) result |= 0x0010;
  if (pressed(5)) result |= 0x0020;
  if (pressed(9)) result |= 0x1000;
  if (pressed(8)) result |= 0x2000;
  return result;
}

function readKeys(player) {
  const result = latchedPads[player] | keyboardPad(player);
  latchedPads[player] = 0;
  return result;
}

class BrowserAudio {
  constructor() {
    this.context = null;
    this.gain = null;
    this.nextTime = 0;
    this.sources = new Set();
    this.timer = 0;
    this.active = false;
    this.available = true;
    this.suspending = null;
    try { this.muted = localStorage.getItem("big-lub-sound") === "off"; }
    catch { this.muted = false; }
  }

  async unlock() {
    if (!this.available || !ready || failed) return;
    try {
      if (!this.context || this.context.state === "closed") {
        const AudioContext = window.AudioContext || window.webkitAudioContext;
        if (!AudioContext) throw new Error("Web Audio is unavailable.");
        this.context = new AudioContext({ latencyHint: "interactive" });
        this.gain = this.context.createGain();
        this.gain.gain.value = this.muted ? 0 : 1;
        this.gain.connect(this.context.destination);
        game._web_audio_rate(this.context.sampleRate);
      }
      if (this.suspending) await this.suspending;
      if (this.context.state !== "running") await this.context.resume();
    } catch (error) {
      console.warn("Big Lub audio:", error);
      this.available = false;
    }
  }

  start() {
    if (!this.available || this.context?.state !== "running") return;
    this.active = true;
    if (!this.timer) this.timer = window.setInterval(() => this.pump(), 20);
    this.pump();
  }

  pump() {
    if (!this.active || !playing || paused || failed || document.hidden || this.context?.state !== "running") return;
    const now = this.context.currentTime;
    if (this.nextTime < now) this.nextTime = now + 0.012;
    const count = 1024;
    let added = 0;
    while (this.nextTime < now + 0.085 && this.sources.size < 6 && added < 6) {
      const pointer = game._web_audio(count);
      const pcm = game.HEAP16.subarray(pointer >>> 1, (pointer >>> 1) + count);
      const buffer = this.context.createBuffer(1, count, this.context.sampleRate);
      const output = buffer.getChannelData(0);
      for (let i = 0; i < count; i++) output[i] = pcm[i] / 32768;
      const source = this.context.createBufferSource();
      source.buffer = buffer;
      source.connect(this.gain);
      source.onended = () => { this.sources.delete(source); source.disconnect(); };
      this.sources.add(source);
      source.start(this.nextTime);
      this.nextTime += count / this.context.sampleRate;
      added++;
    }
  }

  pause() {
    this.active = false;
    clearInterval(this.timer);
    this.timer = 0;
    for (const source of this.sources) {
      try { source.stop(); } catch { /* An ended source can race a visibility event. */ }
      source.disconnect();
    }
    this.sources.clear();
    this.nextTime = 0;
    if (this.context?.state === "running") {
      this.suspending = this.context.suspend().catch(() => {}).finally(() => { this.suspending = null; });
    }
  }

  async toggle() {
    this.muted = !this.muted;
    if (!paused) await this.unlock();
    if (this.gain) this.gain.gain.setValueAtTime(this.muted ? 0 : 1, this.context.currentTime);
    try { localStorage.setItem("big-lub-sound", this.muted ? "off" : "on"); } catch { /* Storage is optional. */ }
    if (playing && !paused && !failed && !document.hidden) this.start();
  }
}

const audio = new BrowserAudio();

function render() {
  if (!game || !ready || failed) return;
  const title = game._web_game_title();
  if (title !== titlePointer) {
    titlePointer = title;
    document.title = game.UTF8ToString(title);
    canvas.setAttribute("aria-label", document.title + " game");
  }
  const pointer = game._web_render();
  if (imageBuffer !== game.HEAPU8.buffer || imagePointer !== pointer) {
    imageBuffer = game.HEAPU8.buffer;
    imagePointer = pointer;
    frameImage = new ImageData(new Uint8ClampedArray(imageBuffer, pointer, WIDTH * HEIGHT * 4), WIDTH, HEIGHT);
  }
  context.putImageData(frameImage, 0, 0);
}

function keepRing() {
  if (!debugControl) return;
  const ring = game._web_ring(0);
  if (ring === keptRing) return;
  keptRing = ring;
  try { localStorage.setItem(RING_KEY, String(ring)); } catch { /* Storage is optional. */ }
}

function startDebugControl() {
  debugControl = game._web_debug(1) === 1;
  let saved = 0;
  try { saved = Number(localStorage.getItem(RING_KEY)) || 0; } catch { /* Storage is optional. */ }
  keptRing = game._web_ring(saved > 0 ? saved : 0);
}

function animationFrame(time) {
  if (failed) return;
  try {
    if (playing && !paused && !document.hidden) {
      accumulator += Math.min(time - (lastTime || time), 250);
      while (accumulator >= STEP) {
        sendPointer();
        // Enter and a controller's Start button have different title actions.
        if (focusLost) game._web_tick(0, 0, 0, 0);
        else game._web_tick(readKeys(1), readKeys(2), gamepadPad(0), gamepadPad(1));
        accumulator -= STEP;
      }
      keepRing();
    }
    lastTime = time;
    if (!document.hidden) render();
    audio.pump();
  } catch (error) {
    console.error("Big Lub frame:", error);
    fail("The game stopped unexpectedly. Reload the page to start again.");
    return;
  }
  requestAnimationFrame(animationFrame);
}

function fail(message) {
  if (failed) return;
  failed = true;
  playing = false;
  clearInputs();
  audio.pause();
  setState("error");
  console.error("Big Lub:", message);
}

function unlockAudio() {
  if (!ready || !playing || paused || failed || document.hidden) return;
  // Do not delay the input that granted audio permission while resume() resolves.
  void audio.unlock().then(() => {
    if (playing && !paused && !failed && !document.hidden) audio.start();
  });
}

function resume() {
  if (!playing || failed) return;
  focusLost = false;
  applyPause(false);
  unlockAudio();
  canvas.focus({ preventScroll: true });
}

function applyPause(value) {
  paused = value;
  accumulator = 0;
  lastTime = 0;
  clearInputs();
  if (value) audio.pause();
  setState(value ? "paused" : "playing");
  render();
}

function requestPause() {
  if (!playing || failed || paused) return;
  applyPause(true);
}

async function toggleFullscreen() {
  const surface = $("arcade");
  const fullscreen = surface.requestFullscreen || surface.webkitRequestFullscreen;
  try {
    if (document.fullscreenElement || document.webkitFullscreenElement) {
      const exit = document.exitFullscreen || document.webkitExitFullscreen;
      await exit?.call(document);
    } else if (fullscreen) await fullscreen.call(surface);
    canvas.focus({ preventScroll: true });
  } catch (error) { console.warn("Big Lub fullscreen:", error); }
}

// Touch mode is played with the pointer; a press that resumes a paused game is not passed on.
canvas.addEventListener("pointerdown", event => {
  if (paused || failed || (pointer.id !== null && pointer.id !== event.pointerId)) return;
  if (event.pointerType === "mouse" && event.button !== 0) return;
  [pointer.x, pointer.y] = canvasPoint(event);
  pointer.id = event.pointerId;
  pointer.down = pointer.pressed = true;
  try { canvas.setPointerCapture(event.pointerId); } catch { /* Capture is optional. */ }
});
canvas.addEventListener("pointermove", event => {
  if (event.pointerId === pointer.id) [pointer.x, pointer.y] = canvasPoint(event);
});
for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
  canvas.addEventListener(type, event => {
    if (event.pointerId !== pointer.id) return;
    if (type === "pointerup") [pointer.x, pointer.y] = canvasPoint(event);
    pointer.down = false;
    pointer.id = null;
  });
}
// In Touch mode a long press is a drag, not a request for the page's menu.
canvas.addEventListener("contextmenu", event => { if (ready && game._web_touch_mode()) event.preventDefault(); });
canvas.addEventListener("pointerdown", () => {
  canvas.focus({ preventScroll: true });
  if (paused) resume();
  else unlockAudio();
});
// In Touch mode a quick second tap is play, not a request for fullscreen.
canvas.addEventListener("dblclick", () => { if (!(ready && game._web_touch_mode())) void toggleFullscreen(); });

document.addEventListener("keydown", event => {
  if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
  if (event.altKey && event.code === "Enter") {
    event.preventDefault();
    if (!event.repeat) { void toggleFullscreen(); unlockAudio(); }
    return;
  }
  if (!playing || failed) return;
  if (event.code === "Escape") {
    if (!document.fullscreenElement && !document.webkitFullscreenElement) {
      event.preventDefault();
      // Escape leaves a level, or any screen but the title, for the title; there it pauses.
      if (!event.repeat && !(ready && !paused && game._web_escape())) requestPause();
    }
    return;
  }
  if (event.code === "KeyM") {
    event.preventDefault();
    if (!event.repeat) void audio.toggle();
    return;
  }
  // F4 shows Touch mode's hit boxes over its picture, to check them, and hides them again.
  if (event.code === "F4") {
    event.preventDefault();
    if (!event.repeat && ready) game._web_hitboxes(-1);
    return;
  }
  // F2 shows Touch mode's debug control for the selector's size, and hides it again.
  if (event.code === "F2") {
    event.preventDefault();
    if (!event.repeat && ready) {
      if (debugControl) debugControl = game._web_debug(0) === 1;
      else startDebugControl();
    }
    return;
  }
  if (paused) {
    if (event.code === "Enter" && !event.repeat) { event.preventDefault(); resume(); }
    return;
  }
  if (keyMaps[1].has(event.code) || keyMaps[2].has(event.code)) {
    event.preventDefault();
    // Held keys are already tracked. A consumed resume/fullscreen press must
    // stay consumed until keyup, even after the operating system repeats it.
    if (event.repeat) return;
    heldKeys.add(event.code);
    latchedPads[1] |= keyMaps[1].get(event.code) || 0;
    latchedPads[2] |= keyMaps[2].get(event.code) || 0;
    unlockAudio();
  }
});
document.addEventListener("keyup", event => {
  heldKeys.delete(event.code);
  if (playing && (keyMaps[1].has(event.code) || keyMaps[2].has(event.code))) event.preventDefault();
});
window.addEventListener("blur", () => { focusLost = true; requestPause(); clearInputs(); });
window.addEventListener("focus", () => { focusLost = false; });
document.addEventListener("visibilitychange", () => { if (document.hidden) { requestPause(); clearInputs(); } });
window.addEventListener("pagehide", () => { requestPause(); audio.pause(); });
window.addEventListener("gamepaddisconnected", clearInputs);

async function boot() {
  if (!context || typeof WebAssembly === "undefined") {
    fail("This browser cannot run the game. Try a current browser with WebAssembly and Canvas support."); return;
  }
  try {
    const { default: createBigLub } = await import("./big-lub.mjs");
    game = await createBigLub({
      locateFile: name => new URL(name, import.meta.url).href,
      printErr: text => console.error("Big Lub:", text),
      onAbort: () => fail(playing ? "The game stopped unexpectedly. Reload the page to start again." : "The game stopped while loading. Reload the page to try again."),
    });
    if (failed) return;
    if (game._web_init(44100) !== 0) {
      console.error(game.UTF8ToString(game._web_error()));
      throw new Error("Some game files are missing or damaged. Reload the page to download them again.");
    }
    ready = true;
    const address = new URLSearchParams(location.search);
    if (address.has("debug") || location.hash === "#debug") startDebugControl();
    playing = true;
    lastTime = 0;
    accumulator = 0;
    focusLost = !document.hasFocus();
    if (document.hidden || focusLost) applyPause(true);
    else { setState("playing"); render(); }
    canvas.focus({ preventScroll: true });
    requestAnimationFrame(animationFrame);
  } catch (error) {
    console.error("Big Lub boot:", error);
    fail(error.message?.includes("game files") ? error.message : "The game files could not be loaded. Check your connection and reload the page.");
  }
}

void boot();
