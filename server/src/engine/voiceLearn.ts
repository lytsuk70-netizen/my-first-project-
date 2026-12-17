/**
 * Voice input that learns (Юрій 17.12: «щоб не збивався, постійно вчився і запам'ятав»).
 *
 * When a dictated entry is saved with an account or category the phrase did not give (or gave wrongly),
 * the words of the phrase that nothing else explains are remembered for what was chosen:
 *   «300 mon Bank гараж Доставка матеріалу» + chosen Г-4/1 → «гараж» = Г-4/1.
 * Next time those words mean that account/category at once, even over what the parser guessed.
 *
 * Words that stayed in the comment are a weaker hint: they only fill an empty field and only after
 * the same choice was made twice («доставка матеріалу» twice on Г-4/1). Any new correction wins.
 */
import { interpret, type Command } from './commands.js';
import type { Draft, ParseAccount, ParseCategory } from './parser.js';

export interface LearnedItem { kind: 'acc' | 'cat'; id: string; n: number; strong: boolean; at: number }
/** key = kind + ':' + fragment (normalized words joined by one space) */
export type Learned = Record<string, LearnedItem>;

type Opts = { lang?: 'uk' | 'en'; defaultType?: 'income' | 'expense' };

export const toks = (s: string) => s.toLowerCase().replace(/[’'ʼ`]/g, '').replace(/ё/g, 'е').split(/[^\p{L}\p{N}]+/u).filter(Boolean);

const STOP = new Set(['з', 'із', 'зі', 'на', 'в', 'у', 'до', 'за', 'від', 'по', 'і', 'й', 'та', 'а', 'це', 'ще', 'для',
  'стаття', 'статтю', 'статті', 'статья', 'статью', 'рахунок', 'рахунку', 'рахунка', 'каса', 'касу', 'каси', 'категорія', 'категорію', 'категорії',
  'витрата', 'витрату', 'витрати', 'дохід', 'доход', 'запиши', 'запишіть', 'записати', 'додай', 'додати', 'коментар', 'комент',
  'грн', 'гривень', 'гривні', 'гривня', 'гривен', 'гривны', 'uah', 'доларів', 'долари', 'долар', 'євро', 'евро', 'usd', 'eur', 'from', 'to', 'on']);
const NUMWORD = /^(нуль|один|одна|одну|одне|два|дві|три|чотир|пят|шіст|сім|вісім|девят|десят|одинадц|дванадц|тринадц|двадц|тридц|сорок|пятдесят|шістдесят|сімдесят|вісімдесят|девяност|сто|двісті|триста|тисяч|мільйон|пів|копій)/;

const has = (hay: string[], needle: string[]) => {
  outer: for (let i = 0; i + needle.length <= hay.length; i++) { for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer; return i; }
  return -1;
};
const draftOf = (c: Command): Draft | null => (c.intent === 'transaction' ? c.draft : null);

/** The parser's own guess for a few words: which account / category they name. */
function says(words: string, accounts: ParseAccount[], categories: ParseCategory[], o: Opts) {
  const d = draftOf(interpret('1 ' + words, accounts, categories, o));
  return { acc: d?.accountId ?? null, cat: d?.categoryId ?? null };
}

/** Remembered fragments first: they are put into the phrase as the real names, then the phrase is understood as usual. */
export function interpretLearned(text: string, accounts: ParseAccount[], categories: ParseCategory[], learned: Learned, o: Opts = {}): Command {
  const t = toks(text);
  const hit = (kind: 'acc' | 'cat', strong: boolean) => Object.entries(learned)
    .filter(([k, v]) => v.kind === kind && v.strong === strong && (strong || v.n >= 2) && (kind === 'acc' ? accounts : categories).some((x) => x.id === v.id) && has(t, k.slice(4).split(' ')) >= 0)
    .sort(([a, x], [b, y]) => b.length - a.length || y.n - x.n || y.at - x.at)[0];
  // weak hints fill an empty field only when every matching hint agrees
  const weak = (kind: 'acc' | 'cat') => {
    const m = Object.entries(learned).filter(([k, v]) => v.kind === kind && !v.strong && has(t, k.slice(4).split(' ')) >= 0).map(([, v]) => v);
    const ids = new Set(m.map((v) => v.id));
    const [id] = [...ids];
    return ids.size === 1 && m.some((v) => v.n >= 2) && (kind === 'acc' ? accounts : categories).some((x) => x.id === id) ? id : null;
  };
  let rewritten = text;
  const force: { acc?: string; cat?: string } = {};
  for (const kind of ['acc', 'cat'] as const) {
    const h = hit(kind, true);
    if (!h) continue;
    const name = (kind === 'acc' ? accounts : categories).find((x) => x.id === h[1].id)!.name;
    const re = new RegExp('(?<![\\p{L}\\p{N}])' + h[0].slice(4).split(' ').map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').split('').join("[’'ʼ`]?")).join('[^\\p{L}\\p{N}]+') + '(?![\\p{L}\\p{N}])', 'iu');
    rewritten = rewritten.replace(re, ' ' + name + ' ');
    force[kind] = h[1].id;
  }
  const c = interpret(rewritten, accounts, categories, o);
  const d = draftOf(c);
  if (!d) return Object.keys(force).length ? c : interpret(text, accounts, categories, o);
  if (force.acc) d.accountId = force.acc;
  if (force.cat) d.categoryId = force.cat;
  if (!d.accountId) { const w = weak('acc'); if (w) d.accountId = w; }
  if (!d.categoryId) { const w = weak('cat'); if (w) d.categoryId = w; }
  const acc = accounts.find((a) => a.id === d.accountId);
  if (acc && !d.currency) d.currency = acc.currency;
  d.missing = d.missing.filter((m) => !(m === 'account' && d.accountId) && !(m === 'category' && d.categoryId) && !(m === 'currency' && d.currency));
  return c;
}

/**
 * What the person finally saved after dictating: learn the words that point to a corrected account/category.
 * Returns a new object (the old one is not changed).
 */
export function learn(learned: Learned, x: { phrase: string; parsed: { accountId?: string | null; categoryId?: string | null; amount?: string | null }; final: { accountId: string; categoryId: string; comment: string } },
  accounts: ParseAccount[], categories: ParseCategory[], o: Opts = {}): Learned {
  const fixAcc = !!x.final.accountId && x.parsed.accountId !== x.final.accountId;
  const fixCat = !!x.final.categoryId && x.parsed.categoryId !== x.final.categoryId;
  if (!fixAcc && !fixCat) return learned;
  const t = toks(x.phrase);
  const comment = new Set(toks(x.final.comment));
  const amountInt = (x.parsed.amount ?? '').split(/[.,]/)[0];
  const digitsSaid = !!amountInt && t.includes(amountInt);
  // 'x' = explained by something else, 'c' = kept in the comment, 'f' = free words that must have meant the choice
  const lab: Array<'x' | 'c' | 'f'> = t.map((w) => (STOP.has(w) || (amountInt && w === amountInt) || (!digitsSaid && NUMWORD.test(w)) ? 'x' : comment.has(w) ? 'c' : 'f'));
  // words the parser already understands as the (right) account/category are not new knowledge (keeps «mon bank» out of Г-4/1);
  // single words first, then pairs that only together name something («mon bank»)
  const knows = (i: number, len: number) => { const s = says(t.slice(i, i + len).join(' '), accounts, categories, o); return !!((s.acc && !fixAcc) || (s.cat && !fixCat)); };
  const single = t.map((_, i) => lab[i] !== 'x' && knows(i, 1));
  single.forEach((k, i) => { if (k) lab[i] = 'x'; });
  for (let i = 0; i + 1 < t.length; i++) if (lab[i] !== 'x' && lab[i + 1] !== 'x' && knows(i, 2)) lab[i] = lab[i + 1] = 'x';
  const runs = (want: 'c' | 'f') => {
    const out: string[] = [];
    let cur: string[] = [];
    for (let i = 0; i <= t.length; i++) { if (i < t.length && lab[i] === want) cur.push(t[i]); else { if (cur.length && cur.length <= 5) out.push(cur.join(' ')); cur = []; } }
    return out;
  };
  const kind: 'acc' | 'cat' | null = fixAcc && fixCat ? null : fixAcc ? 'acc' : 'cat';
  const strong = runs('f');
  const next: Learned = { ...learned };
  const put = (k: 'acc' | 'cat', frag: string, isStrong: boolean) => {
    const key = k + ':' + frag;
    const id = k === 'acc' ? x.final.accountId : x.final.categoryId;
    const old = next[key];
    next[key] = old && old.id === id ? { ...old, n: old.n + 1, strong: old.strong || isStrong, at: Date.now() } : { kind: k, id, n: 1, strong: isStrong, at: Date.now() };
  };
  if (kind && strong.length) for (const f of strong) { put(kind, f, true); if (f.includes(' ')) for (const w of f.split(' ')) if (!/^\d+$/.test(w)) put(kind, w, false); }
  else if (fixAcc && fixCat && strong.length === 2) {
    // two separate word groups and both fields corrected: each group goes to whichever name it resembles more
    const [a, b] = strong;
    const accName = toks(accounts.find((q) => q.id === x.final.accountId)?.name ?? '');
    const near = (f: string) => toks(f).filter((w) => accName.some((n) => n.startsWith(w.slice(0, 3)))).length;
    const [fa, fc] = near(a) >= near(b) ? [a, b] : [b, a];
    put('acc', fa, true); put('cat', fc, true);
  } else if (kind && !strong.length) {
    // words kept in the comment: each word and pair of words is a weak hint
    const grams = new Set<string>();
    for (const r of runs('c')) { const w = r.split(' '); w.forEach((_, i) => { grams.add(w[i]); if (w[i + 1]) grams.add(w[i] + ' ' + w[i + 1]); }); }
    for (const g of grams) if (!/^\d+$/.test(g)) put(kind, g, false);
  }
  // a corrected fragment that pointed elsewhere is forgotten
  for (const [k, v] of Object.entries(next)) {
    const frag = k.slice(4).split(' ');
    if (v.kind === 'cat' && fixCat && v.id !== x.final.categoryId && has(t, frag) >= 0 && v.id === x.parsed.categoryId) delete next[k];
    if (v.kind === 'acc' && fixAcc && v.id !== x.final.accountId && has(t, frag) >= 0 && v.id === x.parsed.accountId) delete next[k];
  }
  return next;
}

/** Remembered fragments, to help speech recognition pick the right alternative. */
export const learnedWords = (l: Learned) => Object.entries(l).filter(([, v]) => v.strong).map(([k]) => k.slice(4));
