/**
 * Category icons in the «Деньги ОК» style: one flat coloured glyph per category, no background;
 * a folder is a coloured folder shape with a white glyph inside.
 * Glyphs: Font Awesome Free (CC BY 4.0, https://fontawesome.com/license/free).
 */
import {
  faAppleWhole, faBaby, faBell, faBicycle, faBookOpen, faBriefcase, faBuilding, faBuildingUser, faBus, faCalendarDays, faCar, faCarSide,
  faChartPie, faChild, faClipboardCheck, faCoins, faDog, faFileLines, faGasPump, faGift, faHammer, faHandHoldingDollar, faHeart, faHeartPulse,
  faHelmetSafety, faHourglassHalf, faHouse, faHouseChimney, faIndustry, faLandmarkDome, faLifeRing, faMosque, faMugSaucer, faOilWell,
  faPaintRoller, faPenToSquare, faPeopleGroup, faPerson, faPiggyBank, faPlug, faPumpSoap, faRadiation, faSackDollar,
  faScrewdriverWrench, faScroll, faSeedling, faShirt, faSpa, faSquareParking, faSuitcase, faTrowel, faTruck, faTv, faUmbrellaBeach, faWarehouse,
  faStar, faUtensils, faWineGlass,
} from '@fortawesome/free-solid-svg-icons';
import type { IconDefinition } from '@fortawesome/free-solid-svg-icons';
import { useEffect, useState } from 'react';

// the colours of «Деньги ОК»
const OLIVE = '#b8bd4b', ORANGE = '#c27d3e', BLUE = '#4a72b8', MAGENTA = '#a3437f', GREEN = '#6fb04b', PURPLE = '#8e45b5', TEAL = '#3f93b5', RED = '#b8475e';
type Ic = [IconDefinition, string];
/** A girl with pigtails like «Анжелика» in «Деньги ОК» (Юрій, 06.12) — drawn here, Font Awesome has none. */
const faGirlPigtails = { prefix: 'fas', iconName: 'girl-pigtails', icon: [100, 100, [], '', 'M50 6a10 10 0 1 1 0 20a10 10 0 1 1 0-20z M32 16a5.5 5.5 0 1 1 11 0a5.5 5.5 0 1 1-11 0z M57 16a5.5 5.5 0 1 1 11 0a5.5 5.5 0 1 1-11 0z M43 29H57Q60 29 61 32L70 66H30L39 32Q40 29 43 29z M38.5 31.5L42 35L28 54.5L24.5 52z M61.5 31.5L75.5 52L72 54.5L58 35z M41 65h6.5v24a3.25 3.25 0 0 1-6.5 0z M52.5 65h6.5v24a3.25 3.25 0 0 1-6.5 0z'] } as unknown as IconDefinition;

const ICONS: Record<string, Ic> = {
  // витрати
  "здоров'я": [faHeartPulse, OLIVE], 'продукти': [faAppleWhole, OLIVE], 'харчі': [faAppleWhole, OLIVE], 'кафе-ресторан': [faMugSaucer, ORANGE], 'кафе': [faMugSaucer, BLUE], 'обіди': [faUtensils, OLIVE], 'ресторани': [faWineGlass, MAGENTA], 'миючі': [faPumpSoap, TEAL], 'г-4/1': [faHouse, BLUE],
  'г-2/1а озеро': [faLifeRing, MAGENTA], 'відпочинок': [faUmbrellaBeach, OLIVE], 'хобі': [faBicycle, PURPLE], 'вулиця': [faTrowel, TEAL],
  'одяг': [faShirt, TEAL], 'тварини': [faDog, PURPLE], 'освіта': [faBookOpen, OLIVE], 'англійська': [faCalendarDays, ORANGE],
  'подарунки': [faGift, MAGENTA], 'благо': [faHeart, ORANGE], 'комерція 4': [faIndustry, OLIVE], 'з/к/з': [faIndustry, ORANGE],
  'податки': [faScroll, OLIVE], 'боржники': [faBell, GREEN], 'саєнтологія': [faClipboardCheck, TEAL], 'паркінг 12': [faSquareParking, BLUE],
  'ліф': [faCarSide, TEAL], 'транспорт': [faBus, GREEN], 'zeekr': [faCarSide, OLIVE], 'фоп працівники': [faHelmetSafety, OLIVE],
  'витрати пв-3': [faBuilding, OLIVE], 'витрати пв-5': [faLandmarkDome, GREEN], 'гараж 4/1': [faWarehouse, BLUE], 'контент-завод': [faIndustry, GREEN],
  'відрядження': [faSuitcase, TEAL],
  // Дім
  'дім': [faHouse, MAGENTA], 'обслуговування': [faHouseChimney, OLIVE], 'мебтех': [faTv, TEAL], 'комунальні': [faPlug, BLUE],
  'документи': [faFileLines, BLUE], 'ландшафт': [faSpa, GREEN], 'побутова хімія': [faPumpSoap, ORANGE], 'ремонт': [faHammer, ORANGE],
  // Сім'я
  "сім'я": [faGirlPigtails, MAGENTA], 'анжеліка': [faGirlPigtails, RED], 'макс': [faPerson, GREEN], 'нік': [faBaby, OLIVE], 'родичі': [faPeopleGroup, ORANGE],
  // Авто
  'авто': [faCar, MAGENTA], 'сервіс': [faScrewdriverWrench, GREEN], 'документ': [faScroll, ORANGE], 'паливо': [faGasPump, OLIVE],
  // Інвестиції
  'інвестиції': [faBuilding, MAGENTA], 'кр. камінь': [faBuilding, RED], 'благодатний': [faMosque, ORANGE], 'мп': [faBuildingUser, OLIVE],
  'пв': [faBuilding, ORANGE], 'кран-1 убпр': [faOilWell, GREEN], 'кран-2 мп': [faOilWell, BLUE], 'фура': [faTruck, OLIVE],
  'інвестиції інші': [faHandHoldingDollar, OLIVE], 'житомир': [faBuilding, GREEN], 'дп хмельницький': [faChartPie, OLIVE],
  'теплиці': [faSeedling, OLIVE], 'злагода': [faBuilding, BLUE],
};
// доходи (same names as some expenses can have their own look)
const INCOME: Record<string, Ic> = {
  'зарплата': [faSackDollar, ORANGE], 'бізнес': [faBriefcase, MAGENTA], 'дивіденди': [faPiggyBank, GREEN], 'підробіток': [faPaintRoller, OLIVE],
  'пв': [faBuilding, ORANGE], 'комерція 4': [faIndustry, OLIVE], 'пв-5': [faLandmarkDome, GREEN], 'мп': [faIndustry, GREEN],
  'пв-3 дніпро': [faBuilding, OLIVE], 'бу': [faCoins, ORANGE], 'кран мп': [faOilWell, BLUE], 'фоп': [faHelmetSafety, OLIVE],
  'кв макс': [faHouse, GREEN], 'убпр': [faPenToSquare, ORANGE], 'благодатний': [faMosque, ORANGE], 'оф': [faHandHoldingDollar, ORANGE],
  'житомир': [faBuilding, GREEN], 'ювілейний': [faRadiation, ORANGE], 'злагода': [faBuilding, BLUE], 'кредит абанк': [faHourglassHalf, PURPLE],
  'паркінг 12': [faSquareParking, OLIVE], 'подарунки': [faGift, PURPLE], 'ліф ніссан': [faCar, OLIVE], 'кран убпр': [faOilWell, OLIVE],
  'дп хмельницький': [faChartPie, OLIVE], 'червоний камінь': [faBuilding, MAGENTA], 'вулиця': [faTrowel, OLIVE],
};

const norm = (n: string) => n.toLowerCase().replace(/[’ʼ`]/g, "'").trim();
function pick(name: string, type?: 'income' | 'expense'): Ic {
  const n = norm(name);
  return (type === 'income' && INCOME[n]) || ICONS[n] || INCOME[n] || [faStar, MAGENTA];
}

/**
 * Many Font Awesome figures stick out of their own box (a person's head above it, Юрій's «Анжеліка» 06.12):
 * the real outline is measured once and the picture is fitted to it, centred in a square.
 */
const boxCache = new Map<string, string>();
let probe: SVGPathElement | null = null;
export function viewBoxOf(w: number, h: number, d: string): string {
  const hit = boxCache.get(d);
  if (hit) return hit;
  let vb = `0 0 ${w} ${h}`;
  try {
    if (!probe) {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('style', 'position:absolute;width:0;height:0;overflow:hidden;visibility:hidden');
      probe = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      svg.appendChild(probe); document.body.appendChild(svg);
    }
    probe.setAttribute('d', d);
    const b = probe.getBBox();
    if (b.width > 0 && b.height > 0) {
      // tight square around the figure (a little margin): every icon fills its place the same way
      const x0 = b.x, y0 = b.y, x1 = b.x + b.width, y1 = b.y + b.height;
      const side = Math.max(x1 - x0, y1 - y0) * 1.04;
      vb = `${(x0 + x1 - side) / 2} ${(y0 + y1 - side) / 2} ${side} ${side}`;
    }
  } catch { /* keep the plain box */ }
  boxCache.set(d, vb);
  return vb;
}

function Glyph({ icon, color, size }: { icon: IconDefinition; color: string; size: number | string }) {
  const [w, h, , , path] = icon.icon;
  return (
    <svg viewBox={viewBoxOf(w, h, Array.isArray(path) ? path.join(' ') : path)} width={size} height={size} fill={color} aria-hidden="true" style={{ display: 'block' }}>
      {(Array.isArray(path) ? path : [path]).map((d, i) => <path key={i} d={d} />)}
    </svg>
  );
}

/** Category icon; `folder` draws it inside a coloured folder like the groups of «Деньги ОК». */
/** Picture icons the owner supplied (public/cat/*.png). */
const IMAGES: Record<string, string> = { zeekr: '/cat/zeekr.png', 'авто': '/cat/audi.png', 'ауді': '/cat/audi.png', 'ауди': '/cat/audi.png', 'тварини': '/cat/tvaryny.png', 'продукти': '/cat/produkty.svg', 'харчі': '/cat/produkty.svg', 'витрати пв-3': '/cat/pv3.png', 'пв-3': '/cat/pv3.png', 'пв-3 дніпро': '/cat/pv3.png', 'кафе-ресторан': '/cat/kafe.png', 'г-4/1': '/cat/g41.png',
  // the icons of «Деньги ОК», cut from Юрій's screenshots with crisp edges (06.12)
  "здоров'я": '/cat/do-zdorovya.png', "дім": '/cat/do-dim.png', "сім'я": '/cat/do-simya.png', "г-2/1а озеро": '/cat/do-g21a.png', "відпочинок": '/cat/do-vidpochynok.png', "хобі": '/cat/do-hobi.png', "інвестиції": '/cat/do-investytsii.png', "вулиця": '/cat/do-vulytsia.png', "одяг": '/cat/do-odyag.png', "освіта": '/cat/do-osvita.png', "англійська": '/cat/do-angliyska.png', "подарунки": '/cat/do-podarunky.png', "благо": '/cat/do-blago.png', "комерція 4": '/cat/do-komertsiya4.png', "з/к/з": '/cat/do-zkz.png', "податки": '/cat/do-podatky.png', "боржники": '/cat/do-borzhnyky.png', "саєнтологія": '/cat/do-saientologiya.png', "паркінг 12": '/cat/do-parking12.png', "ліф": '/cat/do-lif.png', "транспорт": '/cat/do-transport.png', "фоп працівники": '/cat/do-fop.png', "витрати пв-5": '/cat/do-pv5.png', "пв-5": '/cat/do-pv5.png', "гараж 4/1": '/cat/do-garazh41.png', "контент-завод": '/cat/do-kontent.png' };

/** Extra zoom for pictures (Юрій asked +20% for the cars, 05.12). */
const IMG_SCALE: Record<string, number> = { '/cat/zeekr.png': 1.2, '/cat/audi.png': 1.2, '/cat/pv3.png': 1.2, '/cat/kafe.png': 1.2, '/cat/g41.png': 1.5 };

/**
 * Icons and colours the owner picked on the «Статті» screen (Юрій, 06.12), kept on the phone by category name.
 * The glyph's shape is stored with it, so the icon library is not needed to draw it.
 */
export interface CatLook { w?: number; h?: number; d?: string; c?: string; img?: string }
const LOOK_KEY = 'gok.catlook';
let looks: Record<string, CatLook> = (() => { try { return JSON.parse(localStorage.getItem(LOOK_KEY) ?? '{}'); } catch { return {}; } })();
export function getLook(name: string): CatLook | undefined { return looks[norm(name)]; }
export function setLook(name: string, look: CatLook | null) {
  const n = norm(name);
  if (look) looks = { ...looks, [n]: { ...looks[n], ...look } }; else { const { [n]: _gone, ...rest } = looks; looks = rest; }
  try { localStorage.setItem(LOOK_KEY, JSON.stringify(looks)); } catch { /* full */ }
}
export function renameLook(from: string, to: string) {
  const a = norm(from), b = norm(to);
  if (a === b || !looks[a]) return;
  looks = { ...looks, [b]: looks[a] }; delete looks[a];
  try { localStorage.setItem(LOOK_KEY, JSON.stringify(looks)); } catch { /* full */ }
}
/** The colour a category is drawn in now (its own pick, else the built-in one). */
export function lookColor(name: string, type?: 'income' | 'expense') { return getLook(name)?.c ?? pick(name, type)[1]; }
export const PALETTE = [OLIVE, ORANGE, BLUE, MAGENTA, GREEN, PURPLE, TEAL, RED, '#d9b43a', '#5aa9a0', '#7a8a99', '#e07a5f', '#ffffff'];

/**
 * A «Деньги ОК» picture (/cat/do-*.png, one flat colour) redrawn in the colour Юрій picked (16.12: «Колір не змінився»).
 * Coloured pixels take the new colour, keeping their transparency; white/grey parts (a folder's inner glyph) stay.
 */
const tintCache = new Map<string, string>();
function tintKey(src: string, color: string) { return src + '|' + color.toLowerCase(); }
function tintPicture(src: string, color: string): Promise<string> {
  const key = tintKey(src, color);
  const done = tintCache.get(key);
  if (done) return Promise.resolve(done);
  return new Promise((resolve) => {
    const im = new Image();
    im.onload = () => {
      const cv = document.createElement('canvas');
      cv.width = im.naturalWidth; cv.height = im.naturalHeight;
      const g = cv.getContext('2d');
      if (!g) return resolve(src);
      g.drawImage(im, 0, 0);
      const data = g.getImageData(0, 0, cv.width, cv.height);
      const px = data.data;
      const hex = color.replace('#', '');
      const tr = parseInt(hex.slice(0, 2), 16), tg = parseInt(hex.slice(2, 4), 16), tb = parseInt(hex.slice(4, 6), 16);
      const white = tr > 235 && tg > 235 && tb > 235;
      for (let i = 0; i < px.length; i += 4) {
        if (px[i + 3] === 0) continue;
        const r = px[i], gg = px[i + 1], b = px[i + 2];
        const chroma = Math.max(r, gg, b) - Math.min(r, gg, b);
        if (chroma > 30 || (px[i + 3] < 128 && r < 150)) { px[i] = tr; px[i + 1] = tg; px[i + 2] = tb; }
        // a white glyph inside a folder would vanish in a white folder: draw it dark then
        else if (white && r > 200) { px[i] = 40; px[i + 1] = 40; px[i + 2] = 44; }
      }
      g.putImageData(data, 0, 0);
      const url = cv.toDataURL('image/png');
      tintCache.set(key, url);
      resolve(url);
    };
    im.onerror = () => resolve(src);
    im.src = src;
  });
}
function TintImg({ src, color, size, scale }: { src: string; color: string; size: number | string; scale?: number }) {
  const [url, setUrl] = useState(() => tintCache.get(tintKey(src, color)) ?? '');
  useEffect(() => { let live = true; tintPicture(src, color).then((u) => { if (live) setUrl(u); }); return () => { live = false; }; }, [src, color]);
  return url
    ? <img src={url} alt="" width={size} height={size} style={{ display: 'block', objectFit: 'contain', width: size, height: size, transform: scale ? `scale(${scale})` : undefined }} />
    : <span style={{ display: 'block', width: size, height: size }} />;
}

function PathGlyph({ w, h, d, color, size }: { w: number; h: number; d: string; color: string; size: number | string }) {
  return <svg viewBox={viewBoxOf(w, h, d)} width={size} height={size} fill={color} aria-hidden="true" style={{ display: 'block' }}><path d={d} /></svg>;
}

export function CatIcon({ name, type, folder, size = 40, color: colorOver }: { name: string; type?: 'income' | 'expense'; folder?: boolean; size?: number | string; color?: string }) {
  const look0 = getLook(name);
  const look = colorOver ? { ...look0, c: colorOver } : look0;
  if (look?.img) return <img src={look.img} alt="" width={size} height={size} style={{ display: 'block', objectFit: 'contain', width: size, height: size }} />;
  if (look?.d && look.w && look.h) {
    const color = look.c ?? TEAL;
    if (!folder) return <PathGlyph w={look.w} h={look.h} d={look.d} color={color} size={size} />;
    return (
      <span style={{ position: 'relative', width: size, height: size, display: 'block' }}>
        <svg viewBox="0 0 40 40" width={size} height={size} aria-hidden="true" style={{ display: 'block' }}>
          <path d="M3 8a3 3 0 0 1 3-3h10l3 3.5h15a3 3 0 0 1 3 3V34a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3z" fill={color} />
        </svg>
        <span style={{ position: 'absolute', left: '50%', top: '58%', transform: 'translate(-50%,-50%)' }}>
          <PathGlyph w={look.w} h={look.h} d={look.d} color="#fff" size={typeof size === 'number' ? Math.round(size * 0.56) : '0.56em'} />
        </span>
      </span>
    );
  }
  const img0 = IMAGES[norm(name)];
  const img = img0 && !(type === 'income' && img0.startsWith('/cat/do-')) ? img0 : undefined;
  if (img && img.startsWith('/cat/do-') && look?.c) return <TintImg src={img} color={look.c} size={size} scale={IMG_SCALE[img]} />;
  if (img) return <img src={img} alt="" width={size} height={size} style={{ display: 'block', objectFit: 'contain', width: size, height: size, transform: IMG_SCALE[img] ? `scale(${IMG_SCALE[img]})` : undefined }} />;
  const [icon, base] = pick(name, type);
  const color = look?.c ?? base;
  if (!folder) return <Glyph icon={icon} color={color} size={size} />;
  return (
    <span style={{ position: 'relative', width: size, height: size, display: 'block' }}>
      <svg viewBox="0 0 40 40" width={size} height={size} aria-hidden="true" style={{ display: 'block' }}>
        <path d="M3 8a3 3 0 0 1 3-3h10l3 3.5h15a3 3 0 0 1 3 3V34a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3z" fill={look?.c ?? MAGENTA} />
      </svg>
      <span style={{ position: 'absolute', left: '50%', top: '58%', transform: 'translate(-50%,-50%)' }}>
        <Glyph icon={icon} color="#fff" size={typeof size === 'number' ? Math.round(size * 0.56) : '0.56em'} />
      </span>
    </span>
  );
}

/**
 * A photo made into a category icon on the phone (Юрій, 06.12; 16.12 «фон не прибирає» on a real photo with sky and grass).
 * The background is grown from the edges inwards, step by step to similar neighbours (so a sky gradient or a lawn goes
 * as a whole, and it stops at the object's outline). A tap on the picture takes away one more patch; «Повернути» undoes.
 * The result is trimmed to what is left and squared, 160 px PNG.
 */
export interface PhotoWork { w: number; h: number; rgb: Uint8ClampedArray; soft: Float32Array; alpha: Uint8Array; history: Uint8Array[] }

export async function loadPhotoWork(file: Blob): Promise<PhotoWork> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((ok, bad) => { const i = new Image(); i.onload = () => ok(i); i.onerror = bad; i.src = url; });
    const W = 320, scale = Math.min(1, W / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.max(1, Math.round(img.naturalWidth * scale)), h = Math.max(1, Math.round(img.naturalHeight * scale));
    const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
    const cx = cv.getContext('2d', { willReadFrequently: true })!;
    cx.drawImage(img, 0, 0, w, h);
    const rgb = cx.getImageData(0, 0, w, h).data;
    // a slightly blurred copy decides what is «similar», so grass and leaves don't stop the growth with their texture
    const soft = new Float32Array(w * h * 3);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0, n = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const i = (yy * w + xx) * 4; r += rgb[i]; g += rgb[i + 1]; b += rgb[i + 2]; n++;
      }
      const o = (y * w + x) * 3; soft[o] = r / n; soft[o + 1] = g / n; soft[o + 2] = b / n;
    }
    const alpha = new Uint8Array(w * h).fill(255);
    for (let p = 0; p < w * h; p++) alpha[p] = rgb[p * 4 + 3];
    return { w, h, rgb, soft, alpha, history: [] };
  } finally { URL.revokeObjectURL(url); }
}

function grow(pw: PhotoWork, seeds: number[], step: number, spread: number) {
  const { w, h, soft, alpha } = pw;
  const d2 = (a: number, b: number) => { const x = soft[a * 3] - soft[b * 3], y = soft[a * 3 + 1] - soft[b * 3 + 1], z = soft[a * 3 + 2] - soft[b * 3 + 2]; return x * x + y * y + z * z; };
  const seen = new Uint8Array(w * h); const origin = new Int32Array(w * h); const stack: number[] = [];
  for (const s of seeds) if (!seen[s]) { seen[s] = 1; origin[s] = s; stack.push(s); }
  const S2 = step * step, P2 = spread * spread;
  while (stack.length) {
    const p = stack.pop()!; alpha[p] = 0;
    const x = p % w, y = (p - x) / w;
    const next = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1];
    for (const q of next) {
      if (q < 0 || seen[q] || alpha[q] === 0) continue;
      if (d2(p, q) < S2 && d2(origin[p], q) < P2) { seen[q] = 1; origin[q] = origin[p]; stack.push(q); }
    }
  }
}
export function autoBackground(pw: PhotoWork) {
  pw.history.push(pw.alpha.slice());
  const { w, h } = pw; const seeds: number[] = [];
  for (let x = 0; x < w; x++) seeds.push(x, (h - 1) * w + x);
  for (let y = 0; y < h; y++) seeds.push(y * w, y * w + w - 1);
  grow(pw, seeds, 11, 70);
}
/** A tap at (fx, fy) — fractions of the picture's width and height — takes away the patch there. */
export function eraseAt(pw: PhotoWork, fx: number, fy: number) {
  const x = Math.max(0, Math.min(pw.w - 1, Math.round(fx * pw.w))), y = Math.max(0, Math.min(pw.h - 1, Math.round(fy * pw.h)));
  pw.history.push(pw.alpha.slice());
  grow(pw, [y * pw.w + x], 16, 80);
}
export function undoPhoto(pw: PhotoWork) { const a = pw.history.pop(); if (a) pw.alpha.set(a); }
export function resetPhoto(pw: PhotoWork) { const a = pw.history[0]; if (a) { pw.alpha.set(a); pw.history = []; } }

function canvasOf(pw: PhotoWork) {
  const { w, h, rgb, alpha } = pw;
  const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
  const cx = cv.getContext('2d')!; const im = cx.createImageData(w, h); const px = im.data;
  for (let p = 0; p < w * h; p++) {
    px[p * 4] = rgb[p * 4]; px[p * 4 + 1] = rgb[p * 4 + 1]; px[p * 4 + 2] = rgb[p * 4 + 2];
    let a = alpha[p];
    // soften the cut edge a little
    if (a) { const x = p % w, y = (p - x) / w; if ((x > 0 && !alpha[p - 1]) || (x < w - 1 && !alpha[p + 1]) || (y > 0 && !alpha[p - w]) || (y < h - 1 && !alpha[p + w])) a = Math.min(a, 150); }
    px[p * 4 + 3] = a;
  }
  cx.putImageData(im, 0, 0);
  return cv;
}
/** The whole picture as it is now (for tapping on it). */
export function photoPreview(pw: PhotoWork) { return canvasOf(pw).toDataURL('image/png'); }
/** The finished icon: trimmed to what is left and squared, 160 px PNG. */
export function photoIcon(pw: PhotoWork) {
  const { w, h, alpha } = pw; const cv = canvasOf(pw);
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (alpha[y * w + x] > 20) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  if (x1 < 0) { x0 = 0; y0 = 0; x1 = w - 1; y1 = h - 1; }
  const bw = x1 - x0 + 1, bh = y1 - y0 + 1, side = Math.max(bw, bh);
  const out = document.createElement('canvas'); const S = 160; out.width = S; out.height = S;
  const ox = out.getContext('2d')!; ox.imageSmoothingQuality = 'high';
  const k = (S * 0.94) / side;
  ox.drawImage(cv, x0, y0, bw, bh, (S - bw * k) / 2, (S - bh * k) / 2, bw * k, bh * k);
  return out.toDataURL('image/png');
}
export async function iconFromPhoto(file: Blob, removeBg: boolean): Promise<string> {
  const pw = await loadPhotoWork(file); if (removeBg) autoBackground(pw); return photoIcon(pw);
}
