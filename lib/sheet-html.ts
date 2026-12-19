// Google Sheets'ning HTML ko'rinishini (…/htmlview) o'qish: sof funksiyalar (server va testlarda).
//
// Egasi jadvalda «Ko'ruvchilar yuklab olishi, chop etishi va nusxalashi»ni o'chirib qo'ysa, CSV eksport (…/export)
// havolaga ega har kim uchun ham 401 qaytaradi, lekin jadvalni ko'rish (…/htmlview) ochiq qoladi. Shunda qiymatlar
// shu sahifadan — ekranda qanday ko'rinsa, xuddi shunday (CSV eksportdagidek formatlangan) — olinadi.

const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function decodeHtmlEntities(s: string): string {
  return s.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e: string) => {
    if (e[0] === "#") {
      const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return NAMED_ENTITIES[e.toLowerCase()] ?? m;
  });
}

function cellText(inner: string): string {
  return decodeHtmlEntities(inner.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, ""))
    .replace(/[\u200b\u200c\u200d\ufeff]/g, "") // bo'sh ochiladigan ro'yxat katakchasi «​» bilan chiziladi
    .replace(/\u00a0/g, " ");
}

function intAttr(attrs: string, name: string): number {
  const m = new RegExp(`\\b${name}\\s*=\\s*["']?(\\d+)`, "i").exec(attrs);
  const n = m ? Number(m[1]) : 1;
  return n >= 1 && n <= 1000 ? n : 1;
}

/**
 * Varaq HTML'idan qatorlar. Qator raqami Google'ning `<th id="<gid>R<n>">` belgisidan olinadi (n — 0 dan, butun
 * varaq bo'yicha), shuning uchun bir nechta bo'lak (…&range=A1001:ZZ2000) birlashtirilsa ham qatorlar joyida qoladi.
 * Birlashtirilgan katakchaning qiymati chap-yuqori katakda, qolganlari bo'sh (CSV eksportdagidek).
 */
export function parseSheetHtmlRows(html: string, into: Map<number, string[]> = new Map()): Map<number, string[]> {
  const covered = new Set<string>(); // rowspan/colspan egallagan joylar: "qator:ustun"
  const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let tr: RegExpExecArray | null;
  while ((tr = trRe.exec(html))) {
    const body = tr[1];
    const id = /<th\b[^>]*\bid="\d+R(\d+)"/i.exec(body);
    if (!id) continue; // ustun sarlavhalari (A, B, …) qatori
    const r = Number(id[1]);
    const row: string[] = [];
    let c = 0;
    const tdRe = /<td\b([^>]*)>([\s\S]*?)<\/td>/gi;
    let td: RegExpExecArray | null;
    while ((td = tdRe.exec(body))) {
      const attrs = td[1];
      if (/class="[^"]*freezebar/i.test(attrs)) continue;
      while (covered.has(`${r}:${c}`)) row[c++] = "";
      const rs = intAttr(attrs, "rowspan");
      const cs = intAttr(attrs, "colspan");
      row[c] = cellText(td[2]);
      for (let i = 0; i < rs; i++) {
        for (let j = 0; j < cs; j++) {
          if (i === 0 && j === 0) continue;
          covered.add(`${r + i}:${c + j}`);
          if (i === 0) row[c + j] = "";
        }
      }
      c += cs;
    }
    while (covered.has(`${r}:${c}`)) row[c++] = ""; // qator oxiridagi yuqoridan birlashtirilgan katakchalar
    for (let k = 0; k < row.length; k++) row[k] ??= "";
    into.set(r, row);
  }
  return into;
}

/** Qatorlar xaritasidan jadval (yo'q qatorlar — bo'sh), oxiridagi bo'sh qatorlarsiz. */
export function sheetRowsFromMap(map: Map<number, string[]>): string[][] {
  let last = -1;
  for (const [r, row] of map) if (r > last && row.some((v) => v.trim())) last = r;
  const out: string[][] = [];
  for (let r = 0; r <= last; r++) out.push(map.get(r) ?? []);
  return out;
}

/** Sahifada varaq jadvali bormi (kirish sahifasi yoki xato sahifasi emas). */
export function isSheetHtml(html: string): boolean {
  return /<table\b[^>]*class="[^"]*waffle/i.test(html);
}

function decodeJsString(s: string): string {
  try {
    return JSON.parse(`"${s.replace(/\\x([0-9a-fA-F]{2})/g, "\\u00$1").replace(/\\'/g, "'")}"`) as string;
  } catch {
    return s;
  }
}

/** …/htmlview sahifasidan jadval nomi va varaqlar ro'yxati (tartibi bilan). */
export function parseSheetTabs(html: string): { title: string; tabs: { name: string; gid: string }[] } {
  const tabs: { name: string; gid: string }[] = [];
  const re = /\{name:\s*"((?:[^"\\]|\\.)*)",\s*pageUrl:\s*"(?:[^"\\]|\\.)*",\s*gid:\s*"(\d+)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    if (!tabs.some((t) => t.gid === m![2])) tabs.push({ name: decodeJsString(m[1]), gid: m[2] });
  }
  const rawTitle = /<title>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "";
  const title = decodeHtmlEntities(rawTitle).replace(/\s+-\s+Google (?:Drive|Sheets|Таблицы|Диск)\s*$/i, "").trim();
  return { title, tabs };
}
