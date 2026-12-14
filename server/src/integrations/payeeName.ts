/**
 * Short payee name for comments (Юрій, 14.12): a long bank payee is cut to the place's own name and, where the bank
 * says it, the kind of business — like «PLAY ресторан». Fixed comments (FIXED_NOTE) still win over this.
 */
const LEGAL = /^(тов|тзов|пп|фоп|прат|пат|ат|кп|дп|комунальне підприємство|приватне підприємство|товариство з обмеженою відповідальністю|llc|tov|fop|pp|ltd|inc|sp|ooo|ооо|ип)$/i;
const NOISE = /^(ua|ukr|ukraine|україна|украина|kyiv|kiev|київ|киев|lviv|львів|odesa|одеса|dnipro|дніпро|kharkiv|харків|ivano-frankivsk|lutsk|луцьк|rivne|рівне|vinnytsia|вінниця|ternopil|тернопіль|zhytomyr|житомир|pos|terminal|shop|store|filial|філія|магазин|відділення)$/i;
const KIND: Array<[RegExp, string]> = [
  [/кафе|ресторан|restaurant|cafe|кав'ярн|кофейн|піцер|pizz|бар\b|паб\b/i, 'кафе'],
  [/аптек|pharm/i, 'аптека'],
  [/медиц|клінік|лаборатор|lab\b|діагност|стоматол|dental/i, 'медицина'],
  [/азс|пальн|fuel|wog|okko|socar|upg\b/i, 'АЗС'],
  [/супермаркет|продукт|grocery|market/i, 'магазин'],
  [/таксі|taxi|uber|bolt|uklon/i, 'таксі'],
];

export function kindOf(bankCategory: string, name: string): string | null {
  for (const [re, k] of KIND) if (re.test(bankCategory || '')) {
    return re.test(name) || new RegExp(k.slice(0, 4), 'i').test(name) ? null : k;
  }
  return null;
}

export function shortPayee(raw: string, bankCategory = ''): string {
  const s0 = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (s0.length <= 24) return s0;
  // what sits in quotes is usually the brand: ТОВ «ОКСФОРД МЕДІКАЛ» → ОКСФОРД МЕДІКАЛ
  const q = s0.match(/[«"“„']([^»"”']{2,40})[»"”']/);
  let s = q ? q[1] : s0.split(/[,;(|]/)[0];
  s = s.replace(/https?:\/\/|www\./gi, '').replace(/\.(com|net|org)?\.?(ua|com)\b/gi, '')
    .replace(/[#№]\s*\d+/g, ' ').replace(/\b\d+[\d/-]*\b/g, ' ').replace(/[*_]+/g, ' ');
  const words = s.split(/\s+/).filter((w) => w && !LEGAL.test(w.replace(/\.$/, '')) && !NOISE.test(w.replace(/\.$/, '')));
  let out = '';
  for (const w of words) { if ((out + ' ' + w).trim().length > 24 || out.split(' ').length >= 3) break; out = (out + ' ' + w).trim(); }
  if (!out) out = s0.slice(0, 24).trim();
  const kind = kindOf(bankCategory, out);
  return kind ? `${out} ${kind}` : out;
}
