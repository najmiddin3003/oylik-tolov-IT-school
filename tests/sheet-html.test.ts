import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_COLUMNS, findHeader } from "../lib/compare";
import { isSheetHtml, parseSheetHtmlRows, parseSheetTabs, sheetRowsFromMap } from "../lib/sheet-html";

const th = (gid: string, r: number) => `<th id="${gid}R${r}" class="row-headers-background"><div>${r + 1}</div></th>`;

test("sheets HTML ko'rinishi: qatorlar, belgilar, birlashtirilgan katakchalar", () => {
  const html =
    `<table class="waffle grid-minimized"><thead><tr><th class="row-header"></th><th id="0C0">A</th></tr></thead><tbody>` +
    `<tr>${th("0", 0)}<td class="s0">Qaysi <br>oy</td><td class="s1" colspan="2">Dekabr 2026</td><td></td></tr>` +
    `<tr>${th("0", 1)}<td>№</td><td>Ism Familiya</td><td><div class="softmerge-inner">O&#39;qituvchi</div></td><td rowspan="2">Naqd</td></tr>` +
    `<tr>${th("0", 2)}<td>1</td><td>Ro&#39;ziyev &amp; Co</td><td><span class="s10">Najmiddin</span></td></tr>` +
    `<tr>${th("0", 3)}<td>2</td><td>Ali&nbsp;Vali</td><td><span class="s10">\u200b</span></td><td>300,000</td></tr>` +
    `<tr>${th("0", 5)}<td></td><td></td><td></td><td></td></tr>` +
    `</tbody></table>`;
  assert.ok(isSheetHtml(html));
  assert.ok(!isSheetHtml("<html><title>Sign in</title></html>"));
  const rows = sheetRowsFromMap(parseSheetHtmlRows(html));
  assert.deepEqual(rows, [
    ["Qaysi \noy", "Dekabr 2026", "", ""],
    ["№", "Ism Familiya", "O'qituvchi", "Naqd"],
    ["1", "Ro'ziyev & Co", "Najmiddin", ""],
    ["2", "Ali Vali", "", "300,000"],
  ]);
  // Ikki qatorli sarlavha: haqiqiy sarlavha ikkinchi qatorda topiladi
  assert.equal(findHeader(rows, DEFAULT_COLUMNS)?.row, 1);
});

test("sheets HTML ko'rinishi: bo'laklar birlashtiriladi, qator raqami joyida qoladi", () => {
  const page1 = `<table class="waffle"><tbody><tr>${th("7", 0)}<td>Ism</td></tr><tr>${th("7", 1)}<td>A</td></tr></tbody></table>`;
  const page2 = `<table class="waffle"><tbody><tr>${th("7", 1000)}<td>B</td></tr></tbody></table>`;
  const map = parseSheetHtmlRows(page1);
  parseSheetHtmlRows(page2, map);
  const rows = sheetRowsFromMap(map);
  assert.equal(rows.length, 1001);
  assert.deepEqual(rows[1000], ["B"]);
  assert.deepEqual(rows[500], []);
});

test("sheets HTML ko'rinishi: jadval nomi va varaqlar ro'yxati", () => {
  const html =
    `<title>Chortoq &quot;IT SCHOOL&quot; o&#39;quv markazi dekabr - Google Drive</title><script>` +
    `items.push({name: "Asosiy", pageUrl: "https:\\/\\/docs.google.com\\/x\\/htmlview\\/sheet?headers\\x3dtrue&gid=18", gid: "18",initialSheet: true});` +
    `items.push({name: "O\\u0027quvchilar \\x26 to\\u2018lov", pageUrl: "https:\\/\\/x?gid=0", gid: "0"});` +
    `</script>`;
  assert.deepEqual(parseSheetTabs(html), {
    title: `Chortoq "IT SCHOOL" o'quv markazi dekabr`,
    tabs: [
      { name: "Asosiy", gid: "18" },
      { name: "O'quvchilar & to‘lov", gid: "0" },
    ],
  });
  // Hisobot varag'ida ism/summa ustunlari yo'q — bunday varaq tanlanmaydi
  assert.equal(findHeader([["HISOBOT Guruhlar soni", "Oyni tanlang", "Jami o'quvchi soni"]], DEFAULT_COLUMNS), null);
});
