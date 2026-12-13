// Makes the app's sounds as small WAV files (web/public/snd). iOS plays <audio> files even in silent mode
// and without Web Audio quirks, so the sounds are files, not live synthesis. Run: node web/scripts/gen-sounds.mjs
import { writeFileSync } from 'node:fs';
const SR = 22050;
const out = new URL('../public/snd/', import.meta.url);
function buf(sec) { return new Float32Array(Math.ceil(SR * sec)); }
function env(t, dur, a = 0.008) { if (t < 0 || t > dur) return 0; const up = Math.min(1, t / a); return up * Math.exp(-5 * t / dur); }
function tone(b, t0, f0, f1, dur, type, vol) {
  let ph = 0;
  for (let i = Math.floor(t0 * SR); i < Math.min(b.length, (t0 + dur) * SR); i++) {
    const t = i / SR - t0; const f = f0 * Math.pow(f1 / f0, t / dur); ph += 2 * Math.PI * f / SR;
    const w = type === 'sine' ? Math.sin(ph) : type === 'triangle' ? (2 / Math.PI) * Math.asin(Math.sin(ph)) : Math.sign(Math.sin(ph)) * 0.6;
    b[i] += w * vol * env(t, dur);
  }
}
function noise(b, t0, dur, f0, f1, vol) {
  let y1 = 0, y2 = 0, x1 = 0, x2 = 0;
  for (let i = Math.floor(t0 * SR); i < Math.min(b.length, (t0 + dur) * SR); i++) {
    const t = i / SR - t0; const f = f0 * Math.pow(f1 / f0, t / dur);
    const w0 = 2 * Math.PI * f / SR, alpha = Math.sin(w0) / (2 * 1.2), a0 = 1 + alpha;
    const x = Math.random() * 2 - 1;
    const y = ((alpha) * x - alpha * x2 - (-2 * Math.cos(w0)) * y1 - (1 - alpha) * y2) / a0;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
    const e = Math.min(1, t / (dur * 0.4)) * Math.exp(-4 * Math.max(0, t - dur * 0.4) / dur);
    b[i] += y * vol * 2.5 * e;
  }
}
const S = {
  coin: [0.5, (b) => { tone(b, 0, 1318, 1318, 0.09, 'sine', 0.5); tone(b, 0.08, 1976, 1976, 0.4, 'sine', 0.45); }],
  register: [0.6, (b) => { noise(b, 0, 0.05, 3000, 2500, 0.4); tone(b, 0.05, 2093, 2093, 0.5, 'triangle', 0.35); tone(b, 0.05, 2637, 2637, 0.4, 'sine', 0.18); }],
  arpeggio: [0.55, (b) => { [523, 659, 784, 1046].forEach((f, i) => tone(b, i * 0.07, f, f, 0.25, 'triangle', 0.4)); }],
  click: [0.15, (b) => { tone(b, 0, 520, 360, 0.1, 'triangle', 0.6); }],
  drop: [0.35, (b) => { tone(b, 0, 784, 392, 0.3, 'sine', 0.5); }],
  wood: [0.25, (b) => { tone(b, 0, 300, 240, 0.08, 'sine', 0.6); tone(b, 0.11, 230, 190, 0.1, 'sine', 0.6); }],
  swoosh: [0.4, (b) => { noise(b, 0, 0.35, 400, 3500, 0.5); }],
  pingpong: [0.45, (b) => { tone(b, 0, 659, 659, 0.1, 'sine', 0.45); tone(b, 0.11, 988, 988, 0.1, 'sine', 0.45); tone(b, 0.22, 659, 659, 0.18, 'sine', 0.4); }],
  // calculator keys: very short, so fast typing stays clean
  tap: [0.05, (b) => { noise(b, 0, 0.03, 3200, 2600, 0.5); tone(b, 0, 1800, 1500, 0.025, 'sine', 0.15); }],
  tick: [0.04, (b) => { tone(b, 0, 2600, 2200, 0.018, 'sine', 0.5); }],
  key: [0.08, (b) => { noise(b, 0, 0.02, 2200, 1800, 0.5); noise(b, 0.035, 0.025, 1500, 1200, 0.35); tone(b, 0, 180, 140, 0.04, 'sine', 0.3); }],
  // calculator ⌫ and comma: own sounds, unlike the digit click
  erase: [0.07, (b) => { noise(b, 0, 0.055, 1400, 500, 0.55); }],
  dot: [0.06, (b) => { tone(b, 0, 1200, 1200, 0.035, 'sine', 0.55); }],
  // deleting an entry
  trash: [0.35, (b) => { tone(b, 0, 660, 330, 0.12, 'triangle', 0.45); noise(b, 0.1, 0.15, 900, 400, 0.45); }],
  crumple: [0.3, (b) => { for (let i = 0; i < 7; i++) noise(b, i * 0.035, 0.03, 2500 - i * 200, 1800 - i * 150, 0.45); }],
  pop: [0.2, (b) => { tone(b, 0, 900, 200, 0.12, 'sine', 0.6); noise(b, 0, 0.04, 1500, 600, 0.25); }],
  bubble: [0.3, (b) => { tone(b, 0, 500, 1100, 0.12, 'sine', 0.55); tone(b, 0.1, 700, 1400, 0.12, 'sine', 0.3); }],
};
for (const [name, [sec, fn]] of Object.entries(S)) {
  const b = buf(sec); fn(b);
  let peak = 0; for (const v of b) peak = Math.max(peak, Math.abs(v));
  const k = peak > 0 ? 0.9 / peak : 1;
  const pcm = Buffer.alloc(44 + b.length * 2);
  pcm.write('RIFF', 0); pcm.writeUInt32LE(36 + b.length * 2, 4); pcm.write('WAVE', 8); pcm.write('fmt ', 12);
  pcm.writeUInt32LE(16, 16); pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(1, 22); pcm.writeUInt32LE(SR, 24); pcm.writeUInt32LE(SR * 2, 28);
  pcm.writeUInt16LE(2, 32); pcm.writeUInt16LE(16, 34); pcm.write('data', 36); pcm.writeUInt32LE(b.length * 2, 40);
  b.forEach((v, i) => pcm.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(v * k * 32767))), 44 + i * 2));
  writeFileSync(new URL(name + '.wav', out), pcm);
}
console.log('ok', Object.keys(S).length);
