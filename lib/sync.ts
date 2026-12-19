// Google Sheets bilan saytdagi to'lovlarni solishtirish va natijani bazaga yozish.
import { compareRecords, mismatchKey, parseSheet, siteLoadRange, type MismatchResult } from "./compare";
import { isCurrentStudent } from "./enrollment";
import { hasPaymentInMonth, importFromRun } from "./importer";
import { endIsoOf, LIVE } from "./ledger";
import { Payment, Student, SyncIgnore, SyncRun } from "./models";
import { archiveIfDueLocked, trackSheetRows } from "./sheet-archive";
import { getSettings } from "./settings";
import { fetchSheetRows, SheetError, sheetSourceKey } from "./sheets";
import { acquireSyncLock, releaseSyncLock } from "./sync-lock";
import { dateToISO, isoToDate, lastScheduledTime, todayISO } from "./time";

export type SyncTrigger = "auto" | "cron" | "manual";

const KEEP_RUNS = 60;
const DAY_MS = 24 * 3600_000;

/** Saytdagi to'lovlar: jadval davri va uning atrofi (lib/compare.ts → siteLoadRange). */
async function loadSitePayments(range: ReturnType<typeof siteLoadRange>) {
  if (!range) return [];
  // Arxivlangan to'lovlar solishtirishda ham hisobga olinmaydi
  const filter =
    range.basis === "month"
      ? { ...LIVE, month: { $gte: range.monthFrom, $lte: range.monthTo } }
      : {
          ...LIVE,
          paidAt: {
            $gte: isoToDate(range.dateFrom)!,
            $lt: new Date(isoToDate(range.dateTo)!.getTime() + DAY_MS),
          },
        };
  const docs = await Payment.find(filter, { student: 1, month: 1, paidAt: 1, amount: 1 }).lean();
  return docs.map((p) => ({
    studentId: String(p.student),
    month: p.month,
    paidDate: dateToISO(p.paidAt),
    amount: p.amount,
  }));
}

export type SyncOutcome = {
  id: string;
  ok: boolean;
  error: string;
  /** Hal qilinmay qolgan farqlar (e'tiborsiz qoldirilganlarsiz) */
  mismatches: number;
  /** E'tiborsiz qoldirilgani uchun ko'rsatilmagan farqlar */
  ignored: number;
  /** Sheets'dan avtomatik qo'shilgan to'lov qatorlari */
  imported: number;
  /** Tekshiruv o'rniga jadval arxivlandi (shu oy oyligi olingan) — havola bo'shatildi: oy "YYYY-MM" */
  archived?: string;
};

/**
 * Tekshiruvni hozir ishga tushiradi. Boshqa tekshiruv ketayotgan bo'lsa — null qaytaradi.
 * Avtomatik qo'shish yoqilgan bo'lsa — «Saytda yo'q» to'lovlar (o'quvchisi saytda bor) darhol saytga yoziladi.
 */
export async function runSync(trigger: SyncTrigger): Promise<SyncOutcome | null> {
  const settings = await getSettings({ fresh: true });
  // Havola yo'q (jadval arxivlangan, yangi oy jadvali hali qo'yilmagan) — tekshiruv yozilmaydi, ogohlantirish chiqmaydi
  if (!settings.sheetUrl) return { id: "", ok: false, error: "Google Sheets havolasi kiritilmagan", mismatches: 0, ignored: 0, imported: 0 };
  if (!(await acquireSyncLock())) return null;

  const startedAt = new Date();
  try {
    // Shu jadval oyining oyligi olingan bo'lsa — jadval arxivlanadi va havola bo'shatiladi (tekshiruv o'rniga)
    try {
      const archived = await archiveIfDueLocked({ trigger: "auto" });
      if (archived) return { id: "", ok: true, error: "", mismatches: 0, ignored: 0, imported: 0, archived: archived.month };
    } catch (err) {
      console.error("[sync] arxivlash:", err);
    }

    let result: {
      ok: boolean;
      error: string;
      sheetRowCount: number;
      matchedCount: number;
      basis: "month" | "date";
      monthFrom: string;
      monthTo: string;
      dateFrom: string;
      dateTo: string;
      courseFilter: string;
      filteredOut: number;
      courseStats: { course: string; rows: number; matched: number; ignored: number }[];
      skipped: { row: number; reason: string }[];
      mismatches: MismatchResult[];
    };
    const failed = (error: string): typeof result => ({
      ok: false,
      error,
      sheetRowCount: 0,
      matchedCount: 0,
      basis: "date",
      monthFrom: "",
      monthTo: "",
      dateFrom: "",
      dateTo: "",
      courseFilter: settings.courseFilter,
      filteredOut: 0,
      courseStats: [],
      skipped: [],
      mismatches: [],
    });

    try {
      if (!settings.sheetUrl) throw new SheetError("Google Sheets havolasi kiritilmagan");
      const rows = await fetchSheetRows(settings.sheetUrl, settings.columns);
      // Qatorlar kuzatuvi: qaysi qator qachon paydo bo'ldi / yo'qoldi (arxivda ko'rsatiladi)
      try {
        const source = sheetSourceKey(settings.sheetUrl);
        if (source) await trackSheetRows(source, rows, startedAt);
      } catch (err) {
        console.error("[sync] qatorlar kuzatuvi:", err);
      }
      const today = todayISO();
      const parsed = parseSheet(rows, settings.columns, {
        fallbackYear: Number(today.slice(0, 4)),
        today,
        courseFilter: settings.courseFilter,
      });
      if (parsed.missingColumns.length) {
        throw new SheetError(
          `Jadvalda kerakli ustun topilmadi: ${parsed.missingColumns.join(", ")}. «Google Sheets» sahifasida ustun nomlarini tekshiring.`,
        );
      }

      const [students, payments] = await Promise.all([
        Student.find({}, { fullName: 1, phone: 1, parentPhone: 1, group: 1, sheetNames: 1, active: 1, endDate: 1 }).lean(),
        loadSitePayments(siteLoadRange(parsed.records, parsed.window, today)),
      ]);

      const cmp = compareRecords(
        parsed.records,
        students.map((s) => ({
          id: String(s._id),
          fullName: s.fullName,
          phone: s.phone ?? "",
          parentPhone: s.parentPhone ?? "",
          group: s.group ?? "",
          aliases: s.sheetNames ?? [],
          current: isCurrentStudent(s, endIsoOf(s), today),
        })),
        payments,
        { window: parsed.window, courseFilter: settings.courseFilter },
      );

      const w = parsed.window;
      result = {
        ok: true,
        error: "",
        sheetRowCount: parsed.records.length,
        matchedCount: cmp.matchedCount,
        basis: parsed.basis,
        monthFrom: w?.monthFrom ?? "",
        monthTo: w?.monthTo ?? "",
        dateFrom: w?.dateFrom ?? "",
        dateTo: w?.dateTo ?? "",
        courseFilter: settings.courseFilter,
        filteredOut: parsed.filteredOut,
        courseStats: [...new Set([...Object.keys(parsed.rowsByCourse), ...Object.keys(parsed.filteredByCourse)])]
          .map((course) => ({
            course,
            rows: parsed.rowsByCourse[course] ?? 0,
            matched: cmp.matchedByCourse[course] ?? 0,
            ignored: parsed.filteredByCourse[course] ?? 0,
          }))
          .sort((a, b) => b.rows - a.rows || b.ignored - a.ignored),
        skipped: parsed.skipped.slice(0, 100),
        mismatches: cmp.mismatches,
      };
    } catch (err) {
      if (!(err instanceof SheetError)) console.error("[sync]", err);
      result = failed(err instanceof SheetError ? err.message : `Kutilmagan xato: ${(err as Error).message}`);
    }

    // Rahbar «e'tiborsiz qoldirgan» farqlar (kaliti bir xil) — ro'yxatda va hisoblagichlarda ko'rinmaydi, avtomatik qo'shilmaydi
    const ignoredKeys = new Set<string>();
    if (result.ok && result.mismatches.length) {
      for (const d of await SyncIgnore.find({}, { key: 1 }).lean()) ignoredKeys.add(d.key);
    }
    const isIgnored = (m: MismatchResult) => ignoredKeys.has(mismatchKey(m, result.basis));
    const mismatches = result.mismatches.map((m) => (isIgnored(m) ? { ...m, ignored: true, resolved: true } : m));
    const ignored = result.mismatches.filter(isIgnored).length;

    const run = await SyncRun.create({ trigger, startedAt, finishedAt: new Date(), ...result, mismatches });

    // Sheets'da bor, saytda yo'q to'lovlar — avtomatik saytga. Yangi o'quvchilar va summa farqlari — qo'lda tasdiqlanadi.
    let imported = 0;
    let resolved = 0;
    if (result.ok && settings.autoImport) {
      const ids: string[] = [];
      for (const m of run.mismatches) {
        if (m.resolved || m.kind !== "missing_on_site" || !m.studentId) continue;
        // Ehtiyot: saytda shu o'quvchining shu oyga tegishli to'lovi jadval oralig'idan tashqarida bo'lsa
        // (masalan, saytga boshqa kuni kiritilgan) — ikki marta yozilmasligi uchun avtomatik qo'shilmaydi.
        if (await hasPaymentInMonth(String(m.studentId), m.month)) {
          const extra = m.note ? "avtomatik qo‘shilmadi" : "Saytda shu oy uchun boshqa sanada to‘lov bor — avtomatik qo‘shilmadi, tekshirib ko‘ring";
          await SyncRun.updateOne(
            { _id: run._id, "mismatches._id": m._id },
            { $set: { "mismatches.$.note": m.note ? `${m.note}. ${extra}` : extra } },
          );
          continue;
        }
        ids.push(String(m._id));
      }
      if (ids.length) {
        try {
          const res = await importFromRun(String(run._id), ids);
          imported = res?.rows ?? 0;
          resolved = res?.resolved ?? 0;
          if (imported) await SyncRun.updateOne({ _id: run._id }, { $set: { autoImported: imported } });
        } catch (err) {
          console.error("[sync] avtomatik qo'shish:", err);
        }
      }
    }

    // Eski natijalarni tozalash
    const old = await SyncRun.find({}, { _id: 1 }).sort({ startedAt: -1 }).skip(KEEP_RUNS).lean();
    if (old.length) await SyncRun.deleteMany({ _id: { $in: old.map((o) => o._id) } });

    return { id: String(run._id), ok: result.ok, error: result.error, mismatches: result.mismatches.length - ignored - resolved, imported, ignored };
  } finally {
    await releaseSyncLock();
  }
}

/** Kunlik avtomatik tekshiruv vaqti (Toshkent bo'yicha soat). Standart: 06:00. */
export function syncHour(): number {
  const h = Number(process.env.SYNC_HOUR ?? 6);
  return Number.isInteger(h) && h >= 0 && h <= 23 ? h : 6;
}

/**
 * Agar bugungi rejalashtirilgan vaqtdan keyin hali muvaffaqiyatli tekshiruv bo'lmagan bo'lsa — ishga tushiradi.
 * Xato bo'lsa, 1 soatdan keyin qayta urinadi.
 */
export async function runSyncIfDue(): Promise<boolean> {
  const settings = await getSettings();
  if (!settings.sheetUrl) return false;
  const due = lastScheduledTime(syncHour());
  const [lastOk, lastAny] = await Promise.all([
    SyncRun.findOne({ ok: true }, { startedAt: 1 }).sort({ startedAt: -1 }).lean(),
    SyncRun.findOne({}, { startedAt: 1 }).sort({ startedAt: -1 }).lean(),
  ]);
  if (lastOk && lastOk.startedAt >= due) return false;
  if (lastAny && Date.now() - lastAny.startedAt.getTime() < 60 * 60_000) return false;
  const res = await runSync("auto");
  return res !== null;
}
