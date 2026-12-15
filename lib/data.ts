import "server-only";
import mongoose from "mongoose";
import { cache } from "react";
import { listMyActivity, type ActivityRow } from "./activity";
import { requireAuth, requireOwner, requireRole, type Session } from "./auth";
import { mismatchKey, nameMatches } from "./compare";
import { courseFee, courseNames, courseTeacher, courseTeachers, sameCourse, sheetCourseIs, teacherCourses } from "./courses";
import { connectDB } from "./db";
import { eskizConfigured } from "./eskiz";
import { changesAfter, type FeeChange } from "./fees";
import {
  currentStudentQuery,
  endIsoOf,
  feeHistoryOf,
  isCurrent,
  LIVE,
  loadStudents,
  monthRows,
  sortDebtors,
  statusOf,
  studentFee,
  listFee,
  discountHistoryOf,
  withDiscounts,
  todayAway,
  inactiveIsoOf,
  type AwayStatus,
  toRow,
  type PayStatus,
  type StudentLean,
  type StudentRow,
} from "./ledger";
import { Attendance, Payment, Salary, SheetArchive, SmsLog, Staff, Student, SyncIgnore, SyncRun, Task, type MismatchKind, type PaymentMethod } from "./models";
import { suggestedArchiveMonth } from "./sheet-archive";
import { lastBilledMonth, owesFor, studentStatus, type StudentStatus } from "./enrollment";
import { discountAt, netFee, type DiscountChange, type DiscountType } from "./discounts";
import { parentSmsPreview } from "./parent-sms";
import { attendanceDay, pendingAttendance, pendingFollowUps, type FollowUp, type PendingAttendance } from "./attendance";
import { attendanceSmsToday } from "./attendance-sms";
import { isAttendanceStatus, type AttendanceStatus } from "./attendance-rules";
import { monthCollections, monthSalaries, staffPay, toSalaryRow, type SalaryRow, type StaffPay } from "./pay";
import { normalizeText } from "./normalize";
import { daysLeftInMonth, monthEndReminderActive } from "./reminders";
import {
  filterWeekday,
  lessonOn,
  matchesDayFilter,
  matchesLessonFilter,
  normalizeLessons,
  popularSchedules,
  tashkentClock,
  todaySlots,
  toMinutes,
  type DayFilter,
  type Lesson,
  type LessonFilter,
} from "./schedule";
import { getSettings, standardFee } from "./settings";
import { photoUrl } from "./photo-rules";
import type { Role } from "./session";
import { activeStaffRoles, getStaffById, listStaff, listTeachers, salaryHistoryOf, shareHistoryOf, teacherNames, toStaffView, type StaffLean, type StaffView } from "./staff";
import { payHistoryMonths, payPlanOf, trimEmptyPayMonths, type PayPlan, type StaffStatus } from "./staff-rules";
import { latestTasksByMonth, tasksFor, type TaskRow } from "./tasks";
import { compareMonths, currentMonth, isoToDate, monthOfDate, nowMs, shiftMonth, todayISO } from "./time";

export type { PayStatus, StudentRow } from "./ledger";

// ---------- Turlar (client komponentlarga uzatiladigan oddiy obyektlar) ----------

export type StudentDetail = {
  id: string;
  seq: number | null;
  fullName: string;
  /** Rasm manzili (yuklanmagan — null) */
  photoUrl: string | null;
  phone: string;
  parentPhone: string;
  group: string;
  /** Asosiy (birinchi) narx; keyingi o'zgarishlar feeHistory da */
  monthlyFee: number;
  feeHistory: FeeChange[];
  /** Chegirma tarixi (chegirmalar o'chiq bo'lsa — bo'sh) */
  discountHistory: DiscountChange[];
  /** Joriy oy uchun to'lanadigan narx (chegirma bilan) */
  currentFee: number;
  /** Chegirmalar funksiyasi yoqilganmi */
  discounts: boolean;
  /** Bugun davomatda «Kelmadi» / «Sababli» */
  away: AwayStatus | null;
  startDate: string; // ISO
  /** O'qishni tugatgan sana ("YYYY-MM-DD"; yo'q — null) va hozirgi holat (Faol / Nofaol / Arxiv) */
  endDate: string | null;
  status: StudentStatus;
  /** «Faol / Nofaol» belgisi (tahrirlash formasi uchun; arxiv holati — `status`) */
  active: boolean;
  /** «Nofaol» qilingan sana ("YYYY-MM-DD"; faol yoki sana yozilmagan — null) */
  inactiveDate: string | null;
  note: string;
  /** Dars jadvali (kunlar va vaqt) */
  lessons: Lesson[];
  /** O'qituvchisi */
  teacherId: string | null;
  teacherName: string;
};

export type PaymentRow = {
  id: string;
  studentId: string;
  studentName: string;
  studentGroup: string;
  month: string;
  amount: number;
  paidAt: string; // ISO
  method: PaymentMethod;
  note: string;
  source: "site" | "sheets";
  createdBy: "owner" | "admin" | "system";
  /** Qachon kiritilgan (yangilari tepada) */
  createdAt: string;
  archivedAt: string | null;
  archivedBy: "owner" | "admin" | null;
  /** Summa tahrirlangan bo'lsa — oxirgi tahrir vaqti, kim tahrirlagani va asl (birinchi kiritilgan) summa */
  editedAt: string | null;
  editedBy: "owner" | "admin" | null;
  originalAmount: number | null;
};

export type StudentOption = {
  id: string;
  name: string;
  /** Kursi (to'lov formasida avval kurs tanlanadi) */
  group: string;
  monthlyFee: number;
  feeHistory: FeeChange[];
  /** oy -> shu oy uchun to'langan summa (tanlangan oy atrofidagi oylar) */
  paid: Record<string, number>;
  /** Chegirma tarixi (formada to'lanadigan summa chegirma bilan) */
  discountHistory: DiscountChange[];
  /** O'qishni tugatgan sana — keyingi oylar uchun to'lov kutilmaydi; arxivdagi (faqat qarzi bor bo'lsa ro'yxatda) */
  endDate: string | null;
  archived: boolean;
  /** O'qishni boshlagan oy (ortiqcha to'lov undan oldingi oylarga yozilmaydi) */
  startMonth: string;
};

export type UnpaidStudent = {
  id: string;
  name: string;
  phone: string;
  fee: number;
  paid: number;
  debt: number;
  status: PayStatus;
  /** Dars jadvali — to'lovni o'quvchi kelgan vaqtda yig'ish uchun */
  lessons: Lesson[];
  /** Bugun davomatda «Kelmadi» / «Sababli» */
  away: AwayStatus | null;
};

export type Reminder = {
  month: string;
  /** Joriy oy bo'lsa — oy tugashiga necha kun qolgani; o'tgan oy uchun null */
  daysLeft: number | null;
  total: number;
  students: UnpaidStudent[];
};

export type MismatchRow = {
  id: string;
  kind: MismatchKind;
  studentId: string | null;
  studentName: string;
  phone: string;
  group: string;
  fee: number;
  parts: { row: number; date: string; amount: number; cash: number; card: number }[];
  month: string;
  siteAmount: number;
  sheetAmount: number;
  sheetRows: number[];
  sheetDate: string;
  note: string;
  resolved: boolean;
  /** Rahbar e'tiborsiz qoldirgan (ro'yxatda ko'rinmaydi) */
  ignored: boolean;
  /** «Saytda yo'q o'quvchi»: saytda ismi (yoki Sheets'dagi bog'langan ismi) aynan mos o'quvchilar */
  siteMatches?: StudentPick[];
  /** «Saytda yo'q o'quvchi»: ismi o'xshash yozilgan o'quvchilar (taklif) */
  similar?: StudentPick[];
};

/** Sheets yozuvini biriktirish uchun o'quvchi tanlovi. */
export type StudentPick = { id: string; seq: number | null; name: string; group: string; active: boolean };

export type SyncRunView = {
  id: string;
  trigger: "auto" | "cron" | "manual";
  startedAt: string;
  finishedAt: string | null;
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
  /** Kurslar bo'yicha statistika (eski tekshiruvlarda — bo'sh) */
  courseStats: { course: string; rows: number; matched: number; ignored: number }[];
  skipped: { row: number; reason: string }[];
  mismatches: MismatchRow[];
  /** Sheets'dan avtomatik qo'shilgan to'lov qatorlari */
  autoImported: number;
};

export type SyncState = "ok" | "warn" | "error" | "off";

export type NavCounts = {
  role: Role;
  students?: number;
  /** Shu oy uchun umuman to'lov qilmaganlar («Qarzdorlar» bo'limi) */
  debtors?: number;
  payments: number;
  sync?: SyncState;
  staff?: number;
  /** Administrator: ochiq topshiriqlar */
  tasks?: number;
  /** Bugun davomati ochilgan, lekin qilinmagan guruhlar */
  attendance?: number;
};

// ---------- Yordamchilar ----------

/** Qidiruv: ism / guruh (apostrof va katta-kichik harf farqisiz), telefon raqamlari, #raqam. */
function matchesQuery(r: { fullName: string; group: string; phone: string; seq: number | null }, q: string): boolean {
  const nq = normalizeText(q);
  if (!nq) return true;
  if (normalizeText(r.fullName).includes(nq) || normalizeText(r.group).includes(nq)) return true;
  const digits = q.replace(/\D/g, "");
  if (digits.length >= 3 && r.phone.replace(/\D/g, "").includes(digits)) return true;
  const code = q.trim().replace(/^#/, "");
  return /^\d+$/.test(code) && r.seq === Number(code);
}

type PopulatedPayment = {
  _id: mongoose.Types.ObjectId;
  student: { _id: mongoose.Types.ObjectId; fullName: string; group?: string | null } | null;
  month: string;
  amount: number;
  paidAt: Date;
  method?: string | null;
  note?: string | null;
  source?: string | null;
  createdBy?: string | null;
  archivedAt?: Date | null;
  archivedBy?: string | null;
  createdAt?: Date | null;
  editedAt?: Date | null;
  editedBy?: string | null;
  originalAmount?: number | null;
};

function toPaymentRow(p: PopulatedPayment): PaymentRow {
  return {
    id: String(p._id),
    studentId: p.student ? String(p.student._id) : "",
    studentName: p.student?.fullName ?? "(o‘chirilgan o‘quvchi)",
    studentGroup: p.student?.group ?? "",
    month: p.month,
    amount: p.amount,
    paidAt: p.paidAt.toISOString(),
    method: (p.method ?? "naqd") as PaymentMethod,
    note: p.note ?? "",
    source: p.source === "sheets" ? "sheets" : "site",
    // Eski yozuvlarda maydon yo'q: Sheets'dan kelgani — tizim, qolgani — rahbar
    createdBy: p.createdBy === "admin" || p.createdBy === "system" ? p.createdBy : !p.createdBy && p.source === "sheets" ? "system" : "owner",
    createdAt: (p.createdAt ?? p.paidAt).toISOString(),
    archivedAt: p.archivedAt ? p.archivedAt.toISOString() : null,
    archivedBy: p.archivedBy === "admin" || p.archivedBy === "owner" ? p.archivedBy : null,
    editedAt: p.editedAt ? p.editedAt.toISOString() : null,
    editedBy: p.editedBy === "admin" || p.editedBy === "owner" ? p.editedBy : null,
    originalAmount: p.editedAt && typeof p.originalAmount === "number" ? p.originalAmount : null,
  };
}

function findPayments(filter: Record<string, unknown>, sort: Record<string, 1 | -1>, limit = 5000) {
  return Payment.find(filter)
    .sort(sort)
    .limit(limit)
    .populate<{ student: PopulatedPayment["student"] }>("student", "fullName group")
    .lean<PopulatedPayment[]>();
}

function toUnpaid(r: StudentRow): UnpaidStudent {
  return { id: r.id, name: r.fullName, phone: r.phone, fee: r.monthlyFee, paid: r.paid, debt: r.debt, status: r.status, lessons: r.lessons, away: r.away };
}

// ---------- Kim ko'ryapti ----------

/** Joriy foydalanuvchi: o'qituvchi bo'lsa — faqat o'z o'quvchilari ko'rinadi (teacherId). */
const viewer = cache(async () => {
  const s = await requireAuth();
  return { ...s, teacherId: s.role === "teacher" ? s.staffId : null };
});
type Viewer = Awaited<ReturnType<typeof viewer>>;

/**
 * Ko'rinadigan o'quvchilar. O'qituvchi — faqat o'ziniki. Rahbar `teacher` filtri bilan
 * bitta o'qituvchinikini ("none" — o'qituvchi biriktirilmaganlarni) ko'radi.
 */
async function visibleStudents(v: Viewer, teacher = ""): Promise<StudentLean[]> {
  const all = await loadStudents();
  const t = v.teacherId ?? teacher;
  if (!t) return all;
  if (t === "none") return all.filter((s) => !s.teacher);
  return all.filter((s) => String(s.teacher ?? "") === t);
}

// ---------- Umumiy ----------

export async function listGroups(): Promise<string[]> {
  const v = await requireRole(["owner", "teacher"]).then(() => viewer());
  await connectDB();
  const students = await visibleStudents(v);
  return [...new Set(students.map((s) => s.group ?? "").filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

/** Yon menyudagi son belgilari (rolga qarab). */
export const getNavCounts = cache(async (): Promise<NavCounts> => {
  const v = await viewer();
  const role = v.role;
  await connectDB();
  const month = currentMonth();
  // «Qarzdorlar»: shu oy uchun umuman to'lamaganlar (o'qituvchiga — o'z o'quvchilari)
  const unpaidCount = async (list?: StudentLean[]) => (await monthRows(month, list)).filter((r) => r.status === "unpaid").length;
  const attendanceCount = async () => (await pendingAttendance({ teacherId: v.teacherId }, tashkentClock(nowMs()))).length;
  if (role === "admin") {
    const [payments, tasks, debtors, attendance] = await Promise.all([
      Payment.countDocuments({ ...LIVE, month }),
      Task.countDocuments({ toRole: "admin", status: "open" }),
      unpaidCount(),
      attendanceCount(),
    ]);
    return { role, payments, tasks, debtors, attendance };
  }
  if (role === "teacher") {
    const mine = await visibleStudents(v);
    const [payments, debtors, attendance] = await Promise.all([
      Payment.countDocuments({ ...LIVE, month, student: { $in: mine.map((s) => s._id) } }),
      unpaidCount(mine),
      attendanceCount(),
    ]);
    return { role, students: mine.filter((s) => isCurrent(s)).length, payments, debtors, attendance };
  }
  const [students, payments, settings, last, staff, debtors, attendance] = await Promise.all([
    Student.countDocuments(currentStudentQuery()),
    Payment.countDocuments({ ...LIVE, month }),
    getSettings(),
    SyncRun.findOne({}).select("ok mismatches.resolved").sort({ startedAt: -1 }).lean(),
    Staff.countDocuments({ status: { $ne: "disabled" } }),
    unpaidCount(),
    attendanceCount(),
  ]);
  let sync: SyncState = "off";
  if (settings.sheetUrl && last) {
    if (!last.ok) sync = "error";
    else sync = (last.mismatches ?? []).some((m) => !m.resolved) ? "warn" : "ok";
  }
  return { role, students, payments, sync, staff, debtors, attendance };
});

// ---------- Oy bo'yicha umumiy holat (bosh sahifa va to'lovlar sahifasi) ----------

/**
 * Tanlangan oy bo'yicha faol o'quvchilarning to'lov holati va tushum. O'qituvchiga — faqat o'z o'quvchilari;
 * rahbar `teacher` bilan bitta o'qituvchi bo'yicha ko'radi.
 */
export const getMonthOverview = cache(async (month: string, group = "", teacher = "") => {
  const v = await viewer();
  await connectDB();
  const [students, agg] = await Promise.all([
    visibleStudents(v, teacher),
    Payment.aggregate<{ _id: { student: mongoose.Types.ObjectId; method: string }; total: number; count: number }>([
      { $match: { ...LIVE, month } },
      { $group: { _id: { student: "$student", method: "$method" }, total: { $sum: "$amount" }, count: { $sum: 1 } } },
    ]),
  ]);
  const inGroup = new Set(students.filter((s) => !group || (s.group ?? "") === group).map((s) => String(s._id)));
  // O'qituvchiga boshqa o'quvchilarning to'lovlari umuman berilmaydi
  const own = v.teacherId ? new Set(students.map((s) => String(s._id))) : null;
  const restricted = Boolean(group || teacher || v.teacherId);

  const paidMap = new Map<string, number>();
  let collected = 0;
  let paymentCount = 0;
  let cash = 0;
  for (const a of agg) {
    const id = String(a._id.student);
    if (own && !own.has(id)) continue;
    paidMap.set(id, (paidMap.get(id) ?? 0) + a.total);
    // Filtr bo'lmasa — hamma to'lovlar (o'quvchisi topilmaganlari ham) tushumga kiradi
    if (restricted && !inGroup.has(id)) continue;
    collected += a.total;
    paymentCount += a.count;
    if ((a._id.method ?? "naqd") === "naqd") cash += a.total;
  }

  const rows = students
    .filter((s) => inGroup.has(String(s._id)))
    .map((s) => toRow(s, paidMap, month))
    .filter((r) => r.owing);
  const debtors = sortDebtors(rows);

  return {
    rows,
    debtors,
    /** O'quvchi id -> shu oy uchun to'langan (barcha o'quvchilar, guruhdan qat'i nazar) */
    paid: Object.fromEntries(paidMap) as Record<string, number>,
    totals: {
      students: rows.length,
      groups: new Set(rows.map((r) => r.group).filter(Boolean)).size,
      paid: rows.filter((r) => r.status === "paid").length,
      partial: rows.filter((r) => r.status === "partial").length,
      unpaid: rows.filter((r) => r.status === "unpaid").length,
      expected: rows.reduce((sum, r) => sum + r.monthlyFee, 0),
      /** Chegirmalar jami va nechta o'quvchida (reja chegirmasiz hisoblanadi) */
      discount: rows.reduce((sum, r) => sum + r.discount, 0),
      discounted: rows.filter((r) => r.discount > 0).length,
      debt: rows.reduce((sum, r) => sum + r.debt, 0),
      collected,
      paymentCount,
      cash,
      nonCash: collected - cash,
    },
  };
});

// ---------- Xodimlar oyligi ----------

export type PayView = StaffPay & { name: string; role: Role; status: StaffStatus; salaries: SalaryRow[] };

/** Xodimning shu oydagi oyligi: o'zi yoki rahbar ko'radi. */
export async function getStaffPay(staffId: string, month: string): Promise<PayView | null> {
  const v = await viewer();
  if (v.role !== "owner" && v.staffId !== staffId) return null;
  const staff = await getStaffById(staffId);
  if (!staff) return null;
  const [pay, salaries] = await Promise.all([staffPay(staff, month), monthSalaries(month)]);
  return { ...pay, name: staff.name, role: staff.role, status: staff.status, salaries: salaries.get(staffId) ?? [] };
}

export type TeamMember = StaffView & {
  pay: StaffPay;
  /** O'qituvchi: shu oyda to'lashi kerak bo'lgan o'quvchilari bo'yicha */
  students: number;
  paidCount: number;
  debtors: number;
  debt: number;
  expected: number;
  /** O'quvchilariga shu oy chegirmalar jami (oylikka kirmaydi) */
  discount: number;
  /** Shu oyda o'quvchilaridan olingan tushum (oylik hisoblash o'chiq bo'lsa ham) */
  collected: number;
};

/** Rahbar paneli: har bir xodim (o'quvchilari, tushumi, oyligi) va markaz bo'yicha jami. */
export async function getTeamOverview(month: string) {
  await requireOwner();
  await connectDB();
  const [{ rows, totals }, staffDocs, collections] = await Promise.all([getMonthOverview(month), listStaff(), monthCollections(month)]);
  const byTeacher = new Map<string, StudentRow[]>();
  for (const r of rows) {
    const key = r.teacherId ?? "";
    byTeacher.set(key, [...(byTeacher.get(key) ?? []), r]);
  }
  const stats = (list: StudentRow[]) => ({
    students: list.length,
    paidCount: list.filter((r) => r.status === "paid").length,
    debtors: list.filter((r) => r.status !== "paid").length,
    debt: list.reduce((s, r) => s + r.debt, 0),
    expected: list.reduce((s, r) => s + r.monthlyFee, 0),
    discount: list.reduce((s, r) => s + r.discount, 0),
  });
  const members: TeamMember[] = [];
  for (const d of staffDocs) {
    if (d.status === "disabled") continue;
    const id = String(d._id);
    members.push({ ...toStaffView(d), pay: await staffPay(d, month), ...stats(byTeacher.get(id) ?? []), collected: collections.byTeacher.get(id) ?? 0 });
  }
  const order: Record<Role, number> = { owner: 0, teacher: 1, admin: 2 };
  members.sort((a, b) => order[a.role] - order[b.role] || a.name.localeCompare(b.name));
  const staffShare = members.reduce((s, m) => s + m.pay.share, 0);
  const unassigned = { ...stats(byTeacher.get("") ?? []), collected: collections.unassigned };
  // Shu oy hisobidan berilgan avans va oyliklar (barcha xodimlar)
  const salaries = [...(await monthSalaries(month)).values()].flat();
  const given = {
    avans: salaries.filter((x) => x.kind === "avans").reduce((s, x) => s + x.amount, 0),
    oylik: salaries.filter((x) => x.kind === "oylik").reduce((s, x) => s + x.amount, 0),
    count: salaries.length,
  };
  return {
    members,
    unassigned,
    totals,
    finance: { collected: totals.collected, staffShare, centerLeft: totals.collected - staffShare, given },
  };
}

/**
 * Oy oxiri eslatmalari: joriy oy — oy tugashiga 10 kun qolganda; o'tgan oy — to'lamaganlar qolgan bo'lsa.
 */
export const getReminders = cache(async (): Promise<Reminder[]> => {
  const v = await viewer();
  await connectDB();
  const today = todayISO();
  const current = today.slice(0, 7);
  const months = monthEndReminderActive(today) ? [current, shiftMonth(current, -1)] : [shiftMonth(current, -1)];
  const students = await visibleStudents(v);
  const lists = await Promise.all(months.map((m) => monthRows(m, students)));
  return months
    .map((month, i) => {
      const debtors = sortDebtors(lists[i]);
      return {
        month,
        daysLeft: month === current ? daysLeftInMonth(today) : null,
        total: debtors.reduce((s, r) => s + r.debt, 0),
        students: debtors.map(toUnpaid),
      };
    })
    .filter((r) => r.students.length > 0);
});

/** Bitta oy uchun to'lamaganlar ro'yxati (to'lovlar sahifasidagi «Qolgan qarz» kartasi). */
export async function listUnpaid(month: string, group = ""): Promise<UnpaidStudent[]> {
  const { debtors } = await getMonthOverview(month, group);
  return debtors.map(toUnpaid);
}

// ---------- Qarzdorlar bo'limi ----------

/** «Qarzdorlar» bo'limidagi tugmalar: to'lamaganlar (standart), qisman to'laganlar, to'liq to'laganlar */
export type DebtTab = "unpaid" | "partial" | "paid";

/** URL dagi `tab` qiymati (noma'lum — "unpaid"). */
export function parseDebtTab(v: string): DebtTab {
  return v === "partial" || v === "paid" ? v : "unpaid";
}

export type DebtorRow = StudentRow & {
  /** Hisobga olingan oxirgi to'lov sanasi (ISO) */
  lastPaidAt: string | null;
  /** O'qituvchisi ismi (rahbar va administratorga) */
  teacherName: string | null;
};

/**
 * «Qarzdorlar» bo'limi: tanlangan oy uchun to'lashi kerak bo'lgan (faol, o'qishni boshlagan) o'quvchilar holati —
 * kurs va to'lov sanasi oralig'i bo'yicha. Sana tanlansa, faqat shu kunlarda qilingan (shu oy uchun) to'lovlar
 * hisobga olinadi. Dars holati (`lesson`) — bugungi jadval va hozirgi vaqt (Toshkent) bo'yicha. O'qituvchiga — faqat o'z
 * o'quvchilari.
 */
export async function listDebtors(opts: {
  month: string;
  group: string;
  from: string;
  to: string;
  q: string;
  lesson: LessonFilter;
  tab: DebtTab;
  page: number;
  pageSize: number;
}) {
  await requireRole(["owner", "admin", "teacher"]);
  const v = await viewer();
  await connectDB();
  const start = opts.from ? isoToDate(opts.from) : null;
  const endDay = opts.to ? isoToDate(opts.to) : null;
  const paidAt = {
    ...(start ? { $gte: start } : {}),
    ...(endDay ? { $lt: new Date(endDay.getTime() + 24 * 3600_000) } : {}),
  };
  const [students, agg, names] = await Promise.all([
    visibleStudents(v),
    Payment.aggregate<{ _id: mongoose.Types.ObjectId; total: number; last: Date }>([
      { $match: { ...LIVE, month: opts.month, ...(start || endDay ? { paidAt } : {}) } },
      { $group: { _id: "$student", total: { $sum: "$amount" }, last: { $max: "$paidAt" } } },
    ]),
    v.teacherId ? Promise.resolve(new Map<string, string>()) : teacherNames(),
  ]);
  const paidMap = new Map(agg.map((a) => [String(a._id), a.total]));
  const lastMap = new Map(agg.map((a) => [String(a._id), a.last]));
  const owing = students.map((s) => toRow(s, paidMap, opts.month)).filter((r) => r.owing);
  // Kurs tanlagichi uchun — shu oy to'lashi kerak bo'lgan o'quvchilar kurslari
  const groups = [...new Set(owing.map((r) => r.group).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const base = owing.filter((r) => (!opts.group || sameCourse(r.group, opts.group)) && matchesQuery(r, opts.q));

  // Dars holati: bugungi dars vaqtlari va har bir variantda tanlangan bo'limdagi o'quvchilar soni
  const clock = tashkentClock(nowMs());
  const inTab = base.filter((r) => r.status === opts.tab);
  // «Hozir darsda» — bugun davomatda «Kelmadi» / «Sababli» belgilanganlar kirmaydi
  const lessonMatch = (r: StudentRow, f: LessonFilter) => matchesLessonFilter(r.lessons, f, clock) && !(f === "now" && r.away);
  const countFor = (f: LessonFilter) => inTab.filter((r) => lessonMatch(r, f)).length;
  const slots = todaySlots(base.map((r) => r.lessons), clock).map((slot) => ({ ...slot, count: countFor(slot.key as LessonFilter) }));
  const lessonCounts = { now: countFor("now"), today: countFor("today"), done: countFor("done"), none: countFor("none") };
  const filtered = base.filter((r) => lessonMatch(r, opts.lesson));
  // Bugungi darslar bo'yicha tanlansa — dars boshlanishi bo'yicha tartib
  const startToday = (r: StudentRow) => {
    const l = lessonOn(r.lessons, clock.weekday);
    return l ? toMinutes(l.start) : Number.POSITIVE_INFINITY;
  };
  const byTime = opts.lesson === "today" || opts.lesson === "done";

  const counts = {
    unpaid: filtered.filter((r) => r.status === "unpaid").length,
    partial: filtered.filter((r) => r.status === "partial").length,
    paid: filtered.filter((r) => r.status === "paid").length,
  };
  const tabRows = filtered
    .filter((r) => r.status === opts.tab)
    .sort((a, b) => (byTime ? startToday(a) - startToday(b) : 0) || (opts.tab === "paid" ? 0 : b.debt - a.debt) || a.fullName.localeCompare(b.fullName));
  const totals = {
    students: tabRows.length,
    debt: tabRows.reduce((s, r) => s + r.debt, 0),
    paid: tabRows.reduce((s, r) => s + r.paid, 0),
    /** Filtrdagi barcha o'quvchilar bo'yicha (tugmalardan qat'i nazar) */
    allDebt: filtered.reduce((s, r) => s + r.debt, 0),
    expected: filtered.reduce((s, r) => s + r.monthlyFee, 0),
  };

  const pages = Math.max(1, Math.ceil(tabRows.length / opts.pageSize));
  const page = Math.min(Math.max(1, opts.page), pages);
  const rows: DebtorRow[] = tabRows.slice((page - 1) * opts.pageSize, page * opts.pageSize).map((r) => ({
    ...r,
    lastPaidAt: lastMap.get(r.id)?.toISOString() ?? null,
    teacherName: r.teacherId ? (names.get(r.teacherId) ?? null) : null,
  }));
  return { rows, counts, totals, groups, page, pages, lessons: { clock, slots, counts: lessonCounts } };
}

// ---------- O'quvchilar ----------

/** O'quvchilar bo'limlari: hammasi, qarzdorlar (to'lamagan + qisman), to'laganlar, to'lamaganlar, qisman to'laganlar */
export type StudentTab = "all" | "debt" | "paid" | "unpaid" | "partial";

/** URL dagi `tab` qiymati (noma'lum — "all"). */
export function parseStudentTab(v: string): StudentTab {
  return v === "debt" || v === "paid" || v === "unpaid" || v === "partial" ? v : "all";
}
export type StudentSort = "name" | "-name" | "debt";

export async function listStudents(opts: {
  q: string;
  group: string;
  /** Dars kuni: bugun / hafta kuni / jadvalsiz */
  day: DayFilter;
  status: "active" | "inactive" | "archived" | "all";
  month: string;
  tab: StudentTab;
  sort: StudentSort;
  page: number;
  pageSize: number;
  /** Rahbar uchun: o'qituvchi bo'yicha ("none" — biriktirilmaganlar) */
  teacher?: string;
}) {
  await requireRole(["owner", "teacher"]);
  const v = await viewer();
  await connectDB();
  const teacher = v.teacherId ? "" : (opts.teacher ?? "");
  const [{ debtors, rows: current, paid }, students] = await Promise.all([getMonthOverview(opts.month, "", teacher), visibleStudents(v, teacher)]);
  const paidMap = new Map(Object.entries(paid));
  const all = students.map((s) => toRow(s, paidMap, opts.month));

  const today = tashkentClock(nowMs()).weekday;
  // Yuqoridagi kartalar: filtrlardan qat'i nazar (pul summalarisiz)
  const activeRows = all.filter((r) => r.active);
  const stats = {
    total: all.length,
    activeThisMonth: current.length,
    courses: new Set(activeRows.map((r) => r.group.trim().toLowerCase()).filter(Boolean)).size,
    today: activeRows.filter((r) => lessonOn(r.lessons, today)).length,
    debtors: debtors.length,
  };

  const filtered = all.filter(
    (r) =>
      (opts.status === "all" || (opts.status === "active" ? r.active : opts.status === "archived" ? r.archived : !r.active && !r.archived)) &&
      (!opts.group || r.group === opts.group) &&
      matchesDayFilter(r.lessons, opts.day, today) &&
      matchesQuery(r, opts.q),
  );
  // Kun tanlansa — o'sha kungi dars vaqti bo'yicha (ism bo'yicha saralashda)
  const weekday = filterWeekday(opts.day, today);
  const startOf = (r: StudentRow) => {
    const l = weekday ? lessonOn(r.lessons, weekday) : undefined;
    return l ? toMinutes(l.start) : Number.POSITIVE_INFINITY;
  };
  const owing = (r: StudentRow) => r.owing;
  const tabTest: Record<StudentTab, (r: StudentRow) => boolean> = {
    all: () => true,
    debt: (r) => owing(r) && r.status !== "paid",
    paid: (r) => owing(r) && r.status === "paid",
    unpaid: (r) => owing(r) && r.status === "unpaid",
    partial: (r) => owing(r) && r.status === "partial",
  };
  const counts = {
    all: filtered.length,
    debt: filtered.filter(tabTest.debt).length,
    paid: filtered.filter(tabTest.paid).length,
    unpaid: filtered.filter(tabTest.unpaid).length,
    partial: filtered.filter(tabTest.partial).length,
  };

  const tabRows = filtered.filter(tabTest[opts.tab] ?? tabTest.all);
  const sorted = [...tabRows].sort((a, b) => {
    if (opts.sort === "debt") return b.debt - a.debt || a.fullName.localeCompare(b.fullName);
    if (weekday && opts.sort === "name") return startOf(a) - startOf(b) || a.fullName.localeCompare(b.fullName);
    const cmp = a.fullName.localeCompare(b.fullName);
    return opts.sort === "-name" ? -cmp : cmp;
  });

  const pages = Math.max(1, Math.ceil(sorted.length / opts.pageSize));
  const page = Math.min(Math.max(1, opts.page), pages);
  return {
    rows: sorted.slice((page - 1) * opts.pageSize, page * opts.pageSize),
    shown: sorted.length,
    counts,
    stats,
    page,
    pages,
  };
}

/** Yuqoridagi tezkor qidiruv uchun (rahbar — hammasi, o'qituvchi — o'z o'quvchilari). */
export async function searchStudents(q: string, limit = 8) {
  await requireRole(["owner", "teacher"]);
  const v = await viewer();
  if (!q.trim()) return [];
  await connectDB();
  const students = await visibleStudents(v);
  const today = todayISO();
  return students
    .map((s) => ({
      id: String(s._id),
      fullName: s.fullName,
      phone: s.phone ?? "",
      group: s.group ?? "",
      seq: s.seq ?? null,
      status: studentStatus(s.active, endIsoOf(s), today),
      active: isCurrent(s, today),
    }))
    .filter((s) => matchesQuery(s, q))
    .sort((a, b) => Number(b.active) - Number(a.active) || a.fullName.localeCompare(b.fullName))
    .slice(0, limit);
}

export async function getStudent(id: string): Promise<StudentDetail | null> {
  const v = await viewer();
  if (v.role === "admin" || !mongoose.isValidObjectId(id)) return null;
  await connectDB();
  const raw = await Student.findById(id).lean<StudentLean & { parentPhone?: string | null; note?: string | null }>();
  if (!raw) return null;
  const [s] = await withDiscounts([raw]);
  // O'qituvchi — faqat o'z o'quvchisini
  if (v.teacherId && String(s.teacher ?? "") !== v.teacherId) return null;
  const teacherId = s.teacher ? String(s.teacher) : null;
  return {
    teacherId,
    teacherName: teacherId ? ((await teacherNames()).get(teacherId) ?? "") : "",
    id: String(s._id),
    seq: s.seq ?? null,
    fullName: s.fullName,
    photoUrl: photoUrl("student", String(s._id), (raw as { photoAt?: Date | null }).photoAt),
    phone: s.phone ?? "",
    parentPhone: s.parentPhone ?? "",
    group: s.group ?? "",
    monthlyFee: s.monthlyFee,
    feeHistory: feeHistoryOf(s),
    discountHistory: discountHistoryOf(s),
    currentFee: studentFee(s, currentMonth()),
    discounts: (await getSettings()).discounts.enabled,
    startDate: s.startDate.toISOString(),
    endDate: endIsoOf(s),
    status: studentStatus(s.active, endIsoOf(s), todayISO()),
    active: s.active ?? true,
    inactiveDate: inactiveIsoOf(s),
    note: s.note ?? "",
    lessons: normalizeLessons(s.lessons),
    away: (await todayAway()).get(String(s._id)) ?? null,
  };
}

/** Faol o'quvchilarda ko'p uchraydigan dars jadvallari (formada bir bosishda qo'yish uchun). */
export async function listScheduleTemplates(): Promise<Lesson[][]> {
  await requireRole(["owner", "admin", "teacher"]);
  await connectDB();
  // O'qituvchiga — faqat o'z o'quvchilarining jadvallaridan
  const students = await visibleStudents(await viewer());
  return popularSchedules(students.filter((s) => isCurrent(s)).map((s) => normalizeLessons(s.lessons))).map((t) => t.lessons);
}

/** O'quvchining barcha to'lovlari va boshlagan oyidan joriy oygacha har oy holati. */
export async function getStudentPayments(student: StudentDetail) {
  await requireRole(["owner", "teacher"]);
  const v = await viewer();
  if (v.teacherId && student.teacherId !== v.teacherId) return { payments: [], months: [], totalDebt: 0, totalPaid: 0 };
  await connectDB();
  const payments = await findPayments({ ...LIVE, student: student.id }, { paidAt: -1, month: -1 });
  const rows = payments.map(toPaymentRow);

  const byMonth = new Map<string, number>();
  for (const p of rows) byMonth.set(p.month, (byMonth.get(p.month) ?? 0) + p.amount);

  const start = monthOfDate(new Date(student.startDate));
  const now = currentMonth();
  // O'qishni tugatgan bo'lsa — oxirgi to'lanadigan oygacha (keyingi oylar narxi 0)
  const lastBilled = student.endDate ? lastBilledMonth(student.endDate) : null;
  const last = lastBilled && compareMonths(lastBilled, now) < 0 ? lastBilled : now;
  const feeOf = (m: string) => netFee(student, m);
  // Qarz ro'yxatlari bilan bir xil qoida: «Nofaol» bo'lsa — nofaol qilingan oydan keyin qarz o'smaydi
  const owes = (m: string) => owesFor(m, { startMonth: start, active: student.active, endIso: student.endDate, inactiveIso: student.inactiveDate });
  // boshlanish oyidan oxirgi oygacha (ko'pi bilan 36 oy) + oldindan to'langan oylar
  const all = new Set(byMonth.keys());
  for (let i = 0, m = last; i < 36 && compareMonths(m, start) >= 0; i++, m = shiftMonth(m, -1)) if (owes(m)) all.add(m);
  const months = [...all]
    .sort((a, b) => compareMonths(b, a))
    .map((month) => {
      const paid = byMonth.get(month) ?? 0;
      const fee = feeOf(month);
      return { month, fee, paid, status: statusOf(fee, paid) };
    });

  const totalDebt = months
    .filter((x) => compareMonths(x.month, last) <= 0 && compareMonths(x.month, start) >= 0 && owes(x.month))
    .reduce((sum, x) => sum + Math.max(0, x.fee - x.paid), 0);
  const totalPaid = rows.reduce((s, r) => s + r.amount, 0);
  // Tugatgandan keyingi oylarga to'langan (oldindan to'lov) — ortiqcha, qaytarish yoki qarzga o'tkazish kerak
  const paidAfterEnd = lastBilled ? months.filter((x) => compareMonths(x.month, lastBilled) > 0).reduce((s, x) => s + x.paid, 0) : 0;

  return { payments: rows, months, totalDebt, totalPaid, paidAfterEnd };
}

// ---------- To'lovlar ----------

export type PaymentFilter = {
  q: string;
  method: string;
  day: string;
  /** true — barcha oylar to'lovlari (tanlangan oy emas) */
  all?: boolean;
};

/**
 * To'lovlar tarixi: tanlangan oy uchun to'lovlar. Kun tanlansa — o'sha kuni qabul qilingan
 * barcha to'lovlar (qaysi oy uchunligidan qat'i nazar).
 */
export async function listPayments(month: string, f: PaymentFilter) {
  const v = await viewer();
  await connectDB();
  const dayStart = f.day ? isoToDate(f.day) : null;
  // O'qituvchiga — faqat o'z o'quvchilarining to'lovlari
  const own = v.teacherId ? { student: { $in: (await visibleStudents(v)).map((s) => s._id) } } : {};
  const filter = dayStart
    ? { ...LIVE, ...own, paidAt: { $gte: dayStart, $lt: new Date(dayStart.getTime() + 24 * 3600_000) } }
    : f.all
      ? { ...LIVE, ...own }
      : { ...LIVE, ...own, month };
  const payments = await findPayments(filter, { paidAt: -1, createdAt: -1 });
  const nq = normalizeText(f.q);
  const rows = payments
    .map(toPaymentRow)
    .filter(
      (r) =>
        (!f.method || r.method === f.method) &&
        (!nq || normalizeText(`${r.studentName} ${r.note} ${r.studentGroup}`).includes(nq)),
    );
  return { rows, total: rows.reduce((s, r) => s + r.amount, 0) };
}

export async function listArchivedPayments(): Promise<PaymentRow[]> {
  await requireOwner();
  await connectDB();
  const payments = await findPayments({ archivedAt: { $ne: null } }, { archivedAt: -1 }, 500);
  return payments.map(toPaymentRow);
}

export async function countArchivedPayments(): Promise<number> {
  await requireOwner();
  await connectDB();
  return Payment.countDocuments({ archivedAt: { $ne: null } });
}

/** To'lov formasi uchun (rahbar va administrator): faol o'quvchilar va tanlangan oy atrofidagi to'lovlari. */
export async function listStudentOptions(month: string): Promise<StudentOption[]> {
  await requireRole(["owner", "admin"]);
  await connectDB();
  const today = todayISO();
  const [students, agg] = await Promise.all([
    // Hozir o'qiyotganlar va tugatish sanasi borlar (arxivdagilardan — faqat qarzi borlari, pastda)
    Student.find({ $or: [currentStudentQuery(today), { endDate: { $ne: null } }] }, { fullName: 1, monthlyFee: 1, feeHistory: 1, discountHistory: 1, group: 1, active: 1, startDate: 1, endDate: 1 })
      .sort({ fullName: 1 })
      .lean<StudentLean[]>()
      .then(withDiscounts),
    Payment.aggregate<{ _id: { student: mongoose.Types.ObjectId; month: string }; total: number }>([
      { $match: { ...LIVE, month: { $gte: shiftMonth(month, -12), $lte: shiftMonth(month, 12) } } },
      { $group: { _id: { student: "$student", month: "$month" }, total: { $sum: "$amount" } } },
    ]),
  ]);
  const paid = new Map<string, Record<string, number>>();
  for (const a of agg) {
    const id = String(a._id.student);
    paid.set(id, { ...(paid.get(id) ?? {}), [a._id.month]: a.total });
  }
  const out: StudentOption[] = [];
  for (const s of students) {
    const id = String(s._id);
    const p = paid.get(id) ?? {};
    const endDate = endIsoOf(s);
    const current = isCurrent(s, today);
    if (!current) {
      // O'qishni tugatgan: to'lanmagan oyi bo'lsa (tanlangan oy atrofida) — to'lov qabul qilinadi
      const startMonth = monthOfDate(s.startDate);
      const lastM = endDate ? lastBilledMonth(endDate) : startMonth;
      const from = compareMonths(startMonth, shiftMonth(month, -12)) > 0 ? startMonth : shiftMonth(month, -12);
      let owes = false;
      for (let m = from; !owes && compareMonths(m, lastM) <= 0 && compareMonths(m, shiftMonth(month, 12)) <= 0; m = shiftMonth(m, 1)) {
        owes = (p[m] ?? 0) < studentFee(s, m);
      }
      if (!owes) continue;
    }
    out.push({
      id,
      name: s.fullName,
      group: s.group ?? "",
      monthlyFee: s.monthlyFee,
      feeHistory: feeHistoryOf(s),
      discountHistory: discountHistoryOf(s),
      paid: p,
      endDate,
      archived: !current,
      startMonth: monthOfDate(s.startDate),
    });
  }
  return out;
}

// ---------- Sozlamalar ----------

export async function getSettingsPageData(month: string) {
  const session = await requireOwner();
  await connectDB();
  const [settings, logs, parentLogs, attLogs, students, roles, syncAlert, teachers, names] = await Promise.all([
    getSettings({ fresh: true }),
    SmsLog.find({ kind: { $nin: ["parent", "attendance"] } }).sort({ createdAt: -1 }).limit(20).lean(),
    SmsLog.find({ kind: "parent" }).sort({ createdAt: -1 }).limit(15).lean(),
    SmsLog.find({ kind: "attendance" }).sort({ createdAt: -1 }).limit(15).lean(),
    Student.find({}, { monthlyFee: 1, feeHistory: 1, group: 1, active: 1, endDate: 1, teacher: 1 }).lean<StudentLean[]>(),
    activeStaffRoles(),
    syncAlertOn(session),
    listTeachers(),
    teacherNames(),
  ]);
  const active = students.filter((s) => isCurrent(s));

  // Joriy oy narxlari: qaysi narxda nechta o'quvchi
  const now = currentMonth();
  const fees = new Map<number, number>();
  for (const s of active) {
    const fee = listFee(s, now);
    fees.set(fee, (fees.get(fee) ?? 0) + 1);
  }
  const feeGroups = [...fees.entries()].map(([fee, count]) => ({ fee, count })).sort((a, b) => b.count - a.count || b.fee - a.fee);
  const courses = courseNames(settings.courses, active.map((s) => s.group ?? "")).map((name) => ({
    name,
    fee: courseFee(settings.courses, name),
    teachers: courseTeachers(settings.courses, name),
    inList: settings.courses.some((c) => sameCourse(c.name, name)),
    students: active.filter((s) => sameCourse(s.group, name)).length,
    /** Kursdagi o'qituvchisiz o'quvchilar (nofaollari bilan) — kursga yagona o'qituvchi tanlansa, ular unga o'tadi */
    unassigned: students.filter((s) => !s.teacher && sameCourse(s.group, name)).length,
  }));
  // Kurs o'qituvchisi tanlash ro'yxati: faol o'qituvchilar + kirishi o'chirilgan bo'lsa ham hozir kursga biriktirilganlar
  const teacherChoices = [
    ...teachers,
    ...[...new Set(settings.courses.flatMap((c) => c.teachers))]
      .filter((id) => !teachers.some((t) => t.id === id) && names.has(id))
      .map((id) => ({ id, name: names.get(id)!, status: "disabled" as StaffStatus })),
  ];

  return {
    centerName: settings.centerName,
    courses,
    teachers: teacherChoices,
    features: settings.features,
    autoImport: settings.autoImport,
    syncAlert,
    /** Yangi o'quvchilar uchun standart narx: hozirgi va rejalashtirilgan o'zgarishlar */
    standardNow: standardFee(settings, now),
    standardNext: changesAfter(settings.feeSchedule, now),
    feeGroups,
    feeChanges: [...settings.feeChanges].reverse().slice(0, 10),
    ownerPasswordInDb: Boolean(settings.ownerPasswordHash),
    /** Eski umumiy parollar hali ishlaydimi (shu roldagi faol xodim profili yo'q) */
    legacy: { owner: !roles.has("owner"), admin: !roles.has("admin") },
    adminEnabled: Boolean(settings.adminPasswordHash),
    sms: settings.sms,
    eskizReady: eskizConfigured(),
    smsLogs: logs.map((l) => ({
      id: String(l._id),
      day: l.day,
      trigger: l.trigger as "cron" | "auto" | "test",
      status: l.status as "sent" | "skipped" | "failed",
      count: l.count ?? 0,
      text: l.text ?? "",
      error: l.error ?? "",
      staffName: l.staffName ?? "",
      phone: l.phone ?? "",
      at: (l as { createdAt?: Date }).createdAt?.toISOString() ?? "",
    })),
    discounts: settings.discounts,
    discountUsage: await discountUsage(),
    attendanceSms: settings.attendanceSms,
    attendanceToday: await attendanceSmsToday(settings.attendanceSms.delayMinutes),
    attendanceLogs: attLogs.map((l) => ({
      id: String(l._id),
      status: l.status as "sent" | "skipped" | "failed",
      group: l.studentName ?? "",
      phone: l.phone ?? "",
      text: l.text ?? "",
      error: l.error ?? "",
      at: (l as { createdAt?: Date }).createdAt?.toISOString() ?? "",
    })),
    parentSms: settings.parentSms,
    parentPreview: await parentSmsPreview(settings),
    parentLogs: parentLogs.map((l) => ({
      id: String(l._id),
      trigger: l.trigger as "cron" | "auto" | "test",
      status: l.status as "sent" | "skipped" | "failed",
      studentName: l.studentName ?? "",
      phone: l.phone ?? "",
      text: l.text ?? "",
      error: l.error ?? "",
      at: (l as { createdAt?: Date }).createdAt?.toISOString() ?? "",
    })),
    month,
  };
}

// ---------- Google Sheets ----------

function toRunView(r: Awaited<ReturnType<typeof findRuns>>[number]): SyncRunView {
  return {
    id: String(r._id),
    trigger: r.trigger as SyncRunView["trigger"],
    startedAt: r.startedAt.toISOString(),
    finishedAt: r.finishedAt ? r.finishedAt.toISOString() : null,
    ok: r.ok ?? false,
    error: r.error ?? "",
    sheetRowCount: r.sheetRowCount ?? 0,
    matchedCount: r.matchedCount ?? 0,
    basis: r.basis === "date" ? "date" : "month",
    monthFrom: r.monthFrom ?? "",
    monthTo: r.monthTo ?? "",
    dateFrom: r.dateFrom ?? "",
    dateTo: r.dateTo ?? "",
    courseFilter: r.courseFilter ?? "",
    filteredOut: r.filteredOut ?? 0,
    courseStats: (r.courseStats ?? []).map((c) => ({ course: c.course ?? "", rows: c.rows ?? 0, matched: c.matched ?? 0, ignored: c.ignored ?? 0 })),
    skipped: (r.skipped ?? []).map((s) => ({ row: s.row ?? 0, reason: s.reason ?? "" })),
    autoImported: r.autoImported ?? 0,
    mismatches: (r.mismatches ?? []).map((m) => ({
      id: String(m._id),
      kind: m.kind as MismatchKind,
      studentId: m.studentId ? String(m.studentId) : null,
      studentName: m.studentName ?? "",
      phone: m.phone ?? "",
      group: m.group ?? "",
      fee: m.fee ?? 0,
      parts: (m.parts ?? []).map((p) => ({
        row: p.row ?? 0,
        date: p.date ?? "",
        amount: p.amount ?? 0,
        cash: p.cash ?? 0,
        card: p.card ?? 0,
      })),
      month: m.month,
      siteAmount: m.siteAmount ?? 0,
      sheetAmount: m.sheetAmount ?? 0,
      sheetRows: m.sheetRows ?? [],
      sheetDate: m.sheetDate ?? "",
      note: m.note ?? "",
      resolved: m.resolved ?? false,
      ignored: m.ignored ?? false,
    })),
  };
}

/** E'tiborsiz qoldirilgan farq («Google Sheets» sahifasidagi ro'yxat uchun). */
export type SyncIgnoreRow = {
  id: string;
  kind: MismatchKind;
  studentId: string | null;
  studentName: string;
  group: string;
  month: string;
  siteAmount: number;
  sheetAmount: number;
  sheetRows: number[];
  sheetDate: string;
  createdAt: string;
  /** Oxirgi (muvaffaqiyatli) tekshiruvda bu farq uchramadi — yozuv o'zgargan yoki to'g'rilangan, olib tashlasa bo'ladi */
  stale: boolean;
};

function findRuns(limit: number) {
  return SyncRun.find({}).sort({ startedAt: -1 }).limit(limit).lean();
}

/** Arxivdagi jadval (ro'yxat uchun — og'ir maydonlarsiz). */
export type SheetArchiveRow = {
  id: string;
  month: string;
  url: string;
  title: string;
  tab: string;
  capturedAt: string;
  trigger: "salary" | "auto" | "manual";
  capturedByName: string;
  rowCount: number;
  records: number;
  total: number;
  dateFrom: string;
  dateTo: string;
  removed: number;
  cleared: boolean;
  warnings: string[];
};

const ARCHIVE_LIST_FIELDS = {
  month: 1,
  url: 1,
  title: 1,
  tab: 1,
  capturedAt: 1,
  trigger: 1,
  capturedByName: 1,
  rowCount: 1,
  summary: 1,
  cleared: 1,
  warnings: 1,
  removedCount: { $size: { $ifNull: ["$removedRows", []] } },
} as const;

type ArchiveListDoc = {
  _id: unknown;
  month: string;
  url: string;
  title?: string | null;
  tab?: string | null;
  capturedAt: Date;
  trigger: string;
  capturedByName?: string | null;
  rowCount?: number | null;
  summary?: { records?: number | null; total?: number | null; dateFrom?: string | null; dateTo?: string | null } | null;
  cleared?: boolean | null;
  warnings?: string[] | null;
  removedCount?: number;
};

function toArchiveRow(d: ArchiveListDoc): SheetArchiveRow {
  return {
    id: String(d._id),
    month: d.month,
    url: d.url,
    title: d.title ?? "",
    tab: d.tab ?? "",
    capturedAt: d.capturedAt.toISOString(),
    trigger: d.trigger === "salary" || d.trigger === "auto" ? d.trigger : "manual",
    capturedByName: d.capturedByName ?? "",
    rowCount: d.rowCount ?? 0,
    records: d.summary?.records ?? 0,
    total: d.summary?.total ?? 0,
    dateFrom: d.summary?.dateFrom ?? "",
    dateTo: d.summary?.dateTo ?? "",
    removed: d.removedCount ?? 0,
    cleared: Boolean(d.cleared),
    warnings: d.warnings ?? [],
  };
}

/**
 * Google Sheets bo'limi kimga nima ko'rsatadi: rahbar va administrator — hamma kurslar; o'qituvchi — faqat o'z kurslari
 * (Sozlamalar → Kurslar'da biriktirilganlari va o'z o'quvchilarining kurslari) va o'z o'quvchilari.
 */
async function syncScope() {
  const v = await viewer();
  if (v.role !== "teacher" || !v.staffId) return { role: v.role, courses: null as string[] | null, allCourses: [] as string[], studentIds: null as Set<string> | null };
  const [settings, students] = await Promise.all([getSettings(), loadStudents()]);
  const mine = students.filter((s) => String(s.teacher ?? "") === v.staffId);
  const courses = [...new Set([...teacherCourses(settings.courses, v.staffId).map((c) => c.name), ...mine.map((s) => s.group ?? "").filter(Boolean)])];
  // Markazdagi kurslar (Sozlamalar → Kurslar): Sheets'dagi qisqartma ("Kompyuter S") qaysi kursligini aniqlash uchun
  const allCourses = settings.courses.map((c) => c.name);
  return { role: v.role, courses, allCourses, studentIds: new Set(mine.map((s) => String(s._id))) };
}

/** O'qituvchiga: Sheets jadvali qatorlaridan faqat o'z kurslari (sarlavha qatori — kurs ustuni nomi bo'yicha topiladi). */
function filterSheetRows(rows: string[][], courseColumn: string, courses: string[], allCourses: string[]): { keep: (row: string[]) => boolean; header: number; col: number } {
  const want = courseColumn.trim().toLowerCase();
  let header = -1;
  let col = -1;
  for (let i = 0; i < Math.min(rows.length, 15) && header < 0; i++) {
    const j = rows[i].findIndex((c) => String(c ?? "").trim().toLowerCase() === want);
    if (j >= 0) {
      header = i;
      col = j;
    }
  }
  return { keep: (row) => col >= 0 && courses.some((c) => sheetCourseIs(String(row[col] ?? ""), c, allCourses)), header, col };
}

/** Arxivdagi jadval to'liq (ko'rish sahifasi): qiymatlar, kuzatuv, varaqlar ko'rinishi. Asl .xlsx — alohida yuklab olinadi. */
export async function getSheetArchive(id: string) {
  await requireRole(["owner", "admin", "teacher"]);
  if (!mongoose.isValidObjectId(id)) return null;
  await connectDB();
  const scope = await syncScope();
  const full = await sheetArchiveFull(id);
  if (!full || !scope.courses) return full ? { ...full, limited: false } : null;
  // O'qituvchi: faqat o'z kurslari qatorlari (Google ko'rinishi, havola va fayl yuklash — yo'q)
  const { columns } = await getSettings();
  const f = filterSheetRows(full.rows, columns.course, scope.courses, scope.allCourses);
  const idx = full.rows.map((_, i) => i).filter((i) => i <= f.header || f.keep(full.rows[i]));
  const courses = full.courses.filter((c) => scope.courses!.some((x) => sheetCourseIs(c.course, x, scope.allCourses)));
  return {
    ...full,
    url: "",
    rows: idx.map((i) => full.rows[i]),
    rowSeen: idx.map((i) => full.rowSeen[i] ?? null),
    removedRows: full.removedRows.filter((r) => f.keep(r.cells)),
    courses,
    records: courses.reduce((s, c) => s + c.rows, 0),
    total: courses.reduce((s, c) => s + c.total, 0),
    tabs: [],
    css: "",
    hasXlsx: false,
    limited: true,
  };
}

async function sheetArchiveFull(id: string) {
  const [doc, hasXlsx] = await Promise.all([
    SheetArchive.findById(id, { xlsx: 0 }).lean(),
    SheetArchive.exists({ _id: id, xlsx: { $ne: null } }),
  ]);
  if (!doc) return null;
  return {
    ...toArchiveRow({ ...doc, removedCount: doc.removedRows?.length ?? 0 }),
    rows: (doc.rows ?? []) as unknown as string[][],
    rowSeen: ((doc.rowSeen ?? []) as unknown as (Date | null)[]).map((d) => (d ? new Date(d).toISOString() : null)),
    removedRows: (doc.removedRows ?? []).map((r) => ({
      row: r.row ?? 0,
      cells: r.cells ?? [],
      firstSeenAt: r.firstSeenAt ? r.firstSeenAt.toISOString() : "",
      lastSeenAt: r.lastSeenAt ? r.lastSeenAt.toISOString() : "",
    })),
    courses: (doc.summary?.courses ?? []).map((c) => ({ course: c.course ?? "", rows: c.rows ?? 0, total: c.total ?? 0 })),
    css: doc.css ?? "",
    tabs: (doc.tabs ?? []).map((t) => ({ name: t.name ?? "", html: t.html ?? "", main: Boolean(t.main) })),
    hasXlsx: Boolean(hasXlsx),
  };
}

export async function getSyncPageData() {
  await requireRole(["owner", "admin", "teacher"]);
  await connectDB();
  const scope = await syncScope();
  const [settings, runs, ignoreDocs, archiveDocs, archiveMonth] = await Promise.all([
    getSettings({ fresh: true }),
    findRuns(10),
    SyncIgnore.find({}).sort({ createdAt: -1 }).limit(500).lean(),
    SheetArchive.aggregate<ArchiveListDoc>([{ $sort: { month: -1, capturedAt: -1 } }, { $limit: 200 }, { $project: ARCHIVE_LIST_FIELDS }]),
    suggestedArchiveMonth(),
  ]);
  // O'qituvchi: faqat o'z kurslari va o'z o'quvchilari farqlari; ko'rsatkichlar ham shular bo'yicha
  const mineCourse = (g: string) => !scope.courses || scope.courses.some((c) => sheetCourseIs(g, c, scope.allCourses));
  const views = runs.map(toRunView).map((r) => {
    if (!scope.courses) return r;
    const courseStats = r.courseStats.filter((c) => mineCourse(c.course));
    return {
      ...r,
      courseStats,
      mismatches: r.mismatches.filter((m) => (m.studentId && scope.studentIds!.has(m.studentId)) || mineCourse(m.group)),
      sheetRowCount: courseStats.reduce((s, c) => s + c.rows, 0),
      matchedCount: courseStats.reduce((s, c) => s + c.matched, 0),
      courseFilter: "",
      filteredOut: 0,
      skipped: [],
    };
  });
  const lastIgnored = new Set(
    (runs[0]?.mismatches ?? []).filter((m) => m.ignored).map((m) => mismatchKey(m, runs[0]!.basis === "date" ? "date" : "month")),
  );
  const ignores: SyncIgnoreRow[] = ignoreDocs.filter((d) => !scope.courses || (d.studentId && scope.studentIds!.has(String(d.studentId))) || mineCourse(d.group ?? "")).map((d) => ({
    id: String(d._id),
    kind: d.kind as MismatchKind,
    studentId: d.studentId ? String(d.studentId) : null,
    studentName: d.studentName ?? "",
    group: d.group ?? "",
    month: d.month ?? "",
    siteAmount: d.siteAmount ?? 0,
    sheetAmount: d.sheetAmount ?? 0,
    sheetRows: d.sheetRows ?? [],
    sheetDate: d.sheetDate ?? "",
    createdAt: (d.createdAt ?? new Date()).toISOString(),
    stale: Boolean(runs[0]?.ok) && !lastIgnored.has(d.key),
  }));
  // Oxirgi tekshiruvdagi «saytda yo'q o'quvchi»lar: saytda hozir shu ismli yoki o'xshash ismli o'quvchi bormi
  // (ism tekshiruvdan keyin to'g'rilangan bo'lishi yoki Sheets'da boshqacha yozilgan bo'lishi mumkin)
  // Biriktirish tanlovi — faqat amal qila oladiganlarga (rahbar, administrator)
  const unknown = scope.courses ? [] : (views[0]?.mismatches ?? []).filter((m) => m.kind === "unknown_student" && !m.resolved);
  let students: StudentPick[] = [];
  // Shu oyda saytda to'lovi bor o'quvchilar: ularga bog'langan Sheets yozuvi qayta yozilmaydi (o'sha to'lovning o'zi)
  const paidByMonth: Record<string, string[]> = {};
  if (unknown.length) {
    for (const month of [...new Set(unknown.map((m) => m.month))]) {
      const from = isoToDate(`${month}-01`);
      const to = isoToDate(`${shiftMonth(month, 1)}-01`);
      if (!from || !to) continue;
      const ids = await Payment.distinct("student", { ...LIVE, $or: [{ month }, { paidAt: { $gte: from, $lt: to } }] });
      paidByMonth[month] = ids.map(String);
    }
    const docs = await Student.find({}, { fullName: 1, group: 1, sheetNames: 1, active: 1, endDate: 1, seq: 1 }).sort({ fullName: 1, seq: 1 }).lean();
    const candidates = docs.map((d) => ({
      id: String(d._id),
      seq: d.seq ?? null,
      fullName: d.fullName,
      group: d.group ?? "",
      aliases: d.sheetNames ?? [],
      active: isCurrent(d),
    }));
    const pick = (c: (typeof candidates)[number]): StudentPick => ({ id: c.id, seq: c.seq, name: c.fullName, group: c.group, active: c.active });
    for (const m of unknown) {
      const { exact, similar } = nameMatches(m.studentName, candidates);
      m.siteMatches = exact.map(pick);
      m.similar = similar.map(pick);
    }
    students = candidates.map(pick);
  }
  return {
    role: scope.role,
    /** O'qituvchiga ko'rinadigan kurslar (null — hammasi) */
    courses: scope.courses,
    settings: {
      sheetUrl: scope.courses ? (settings.sheetUrl ? "hidden" : "") : settings.sheetUrl,
      sheetArchived: settings.sheetArchived,
      columns: settings.columns,
      courseFilter: settings.courseFilter,
      autoImport: settings.autoImport,
      courses: settings.courses.map((c) => c.name),
    },
    runs: views,
    /** E'tiborsiz qoldirilgan farqlar (eng yangisi tepada) */
    ignores,
    /** Biriktirish tanlovi uchun (faqat «saytda yo'q o'quvchi» bo'lsa) */
    students,
    /** Oy -> shu oyda saytda to'lovi bor o'quvchilar */
    paidByMonth,
    /** Arxivdagi jadvallar (eng yangi oy tepada) */
    // O'qituvchiga — havola va butun jadval summalari ko'rsatilmaydi (faqat o'z kursi qatorlari — ko'rish sahifasida)
    archives: archiveDocs.map(toArchiveRow).map((x) => (scope.courses ? { ...x, url: "", records: 0, total: 0, removed: 0 } : x)),
    /** Arxivlash formasi uchun taklif qilinadigan oy */
    archiveMonth,
  };
}

/** Ogohlantirish uchun: oxirgi tekshiruvdagi hal qilinmagan farqlar soni yoki xato (faqat rahbar ko'radi). */
export const getSyncAlert = cache(async (): Promise<{ unresolved: number; error: string; at: string } | null> => {
  const session = await requireAuth();
  if (session.role !== "owner") return null;
  if (!(await syncAlertOn(session))) return null;
  // Havola yo'q (jadval arxivlangan) — oxirgi tekshiruv eski jadval bo'yicha, ogohlantirish kerak emas
  if (!(await getSettings()).sheetUrl) return null;
  await connectDB();
  const last = await SyncRun.findOne({})
    .select("ok error startedAt mismatches.resolved")
    .sort({ startedAt: -1 })
    .lean();
  if (!last) return null;
  const unresolved = (last.mismatches ?? []).filter((m) => !m.resolved).length;
  if (last.ok && unresolved === 0) return null;
  return { unresolved, error: last.ok ? "" : last.error ?? "", at: last.startedAt.toISOString() };
});

// ---------- Xodimlar ----------

export type StaffRowView = StaffView & {
  students: number;
  /** O'qituvchi biriktirilgan kurslar (Sozlamalar → Kurslar) */
  courses: string[];
};

/** «Xodimlar» sahifasi (rahbar): ro'yxat, o'qituvchilarning o'quvchilari soni, eski ulush yozuvlari. */
export async function getStaffPageData() {
  await requireOwner();
  await connectDB();
  const [docs, students, settings, legacySalaries] = await Promise.all([
    listStaff(),
    loadStudents(),
    getSettings({ fresh: true }),
    Salary.countDocuments({ staff: null }),
  ]);
  const counts = new Map<string, number>();
  let unassigned = 0;
  for (const st of students) {
    if (!isCurrent(st)) continue;
    if (st.teacher) counts.set(String(st.teacher), (counts.get(String(st.teacher)) ?? 0) + 1);
    else unassigned++;
  }
  const order: Record<Role, number> = { owner: 0, teacher: 1, admin: 2 };
  const staff: StaffRowView[] = docs
    .map((d) => ({
      ...toStaffView(d),
      students: counts.get(String(d._id)) ?? 0,
      courses: settings.courses.filter((c) => c.teachers.includes(String(d._id))).map((c) => c.name),
    }))
    .sort((a, b) => Number(a.status === "disabled") - Number(b.status === "disabled") || order[a.role] - order[b.role] || a.name.localeCompare(b.name));
  const nameOf = new Map(staff.map((s) => [s.id, s.name]));
  return {
    staff,
    /** Yangi o'qituvchi formasidagi «Kursi» tanlovi: kurslar va hozirgi o'qituvchilari */
    courses: settings.courses.map((c) => ({ name: c.name, teacherNames: c.teachers.flatMap((t) => (nameOf.has(t) ? [nameOf.get(t)!] : [])) })),
    unassignedStudents: unassigned,
    /** Eski (bitta o'qituvchi uchun) ulush foizi va xodimga biriktirilmagan oylik/avans yozuvlari */
    legacy:
      !settings.legacyPayStaff && (legacySalaries > 0 || settings.shareHistory.length > 0)
        ? { salaries: legacySalaries, shareHistory: settings.shareHistory }
        : null,
  };
}

export type PayMonth = StaffPay & { month: string };

/** «Oylar bo'yicha oylik»: tanlangan oy atrofidagi 12 oy (eng yangisi tepada), oylik belgilanmagan eski oylarsiz. */
async function payHistory(doc: StaffLean, month: string): Promise<PayMonth[]> {
  const rows = await Promise.all(payHistoryMonths(month, currentMonth()).map(async (m) => ({ ...(await staffPay(doc, m)), month: m })));
  return trimEmptyPayMonths(rows, month);
}

/**
 * Bu oy rejasi (foizli oylik) — oylik davri bo'yicha: shu oy oyligiga amalda qancha yig'ildi (oldingi oylik olingandan beri
 * tushgan barcha to'lovlar), o'qituvchining o'quvchilari (markaz tushumidan oladiganda — barcha o'quvchilar) shu oy uchun
 * qancha to'lamagan va hamma to'lasa oylik qancha bo'ladi. Belgilangan oylikda — null.
 */
async function staffPlan(doc: StaffLean, pay: StaffPay, month: string): Promise<PayPlan | null> {
  if (pay.kind !== "percent" || !pay.enabled) return null;
  const { rows } = await getMonthOverview(month);
  const id = String(doc._id);
  const mine = rows.filter((r) => r.teacherId === id);
  // Foiz 0 va o'z o'quvchisi yo'q (masalan, oylik olmaydigan rahbar) — reja ko'rsatilmaydi
  if (!pay.percent && !mine.length) return null;
  // Oylik davri: shu oy oyligi olinganmi va davr qachon boshlangan (oldingi oy oyligi olingan kun).
  // Oylik davridan oldingi oylar — kalendar bo'yicha (o'tgan oy yopilgan).
  const closed = pay.cycle ? pay.cycle.closedOn !== null : compareMonths(month, currentMonth()) < 0;
  const openedOn = pay.cycle ? ((await staffPay(doc, shiftMonth(month, -1))).cycle?.closedOn ?? null) : null;
  return payPlanOf(mine, pay.percent, { base: pay.base, closed, openedOn });
}

/** Bitta xodim (rahbar uchun): ma'lumotlari, shu oydagi oyligi va olgan oylik/avanslari. */
export async function getStaffDetail(id: string, month: string) {
  await requireOwner();
  if (!mongoose.isValidObjectId(id)) return null;
  await connectDB();
  const doc = await getStaffById(id);
  if (!doc) return null;
  const [pay, salaries, students, history] = await Promise.all([staffPay(doc, month), monthSalaries(month), loadStudents(), payHistory(doc, month)]);
  const mine = students.filter((st) => String(st.teacher ?? "") === id && isCurrent(st));
  return {
    staff: toStaffView(doc),
    pay,
    plan: await staffPlan(doc, pay, month),
    salaries: salaries.get(id) ?? [],
    history,
    students: mine.length,
    shareHistory: [...shareHistoryOf(doc)].sort((a, b) => compareMonths(b.from, a.from)),
    /** Belgilangan oylik tarixi (administrator) — eng yangisi tepada */
    salaryHistory: [...salaryHistoryOf(doc)].sort((a, b) => compareMonths(b.from, a.from)),
  };
}

/** «Profilim» (xodim): o'z ma'lumotlari, oyligi va olgan oylik/avanslari. */
export async function getMyProfile(month: string) {
  const v = await viewer();
  if (!v.staffId) return null;
  await connectDB();
  const doc = await getStaffById(v.staffId);
  if (!doc) return null;
  const [pay, salaries, students, history] = await Promise.all([staffPay(doc, month), monthSalaries(month), loadStudents(), payHistory(doc, month)]);
  return {
    staff: toStaffView(doc),
    pay,
    plan: await staffPlan(doc, pay, month),
    salaries: salaries.get(v.staffId) ?? [],
    history,
    students: students.filter((st) => String(st.teacher ?? "") === v.staffId && isCurrent(st)).length,
  };
}

/** Tezkor o'quvchi qo'shish oynasi uchun o'qituvchilar (rahbar va administrator). */
export async function listTeacherChoices(): Promise<{ id: string; name: string; status: StaffStatus }[]> {
  await requireRole(["owner", "admin"]);
  return listTeachers();
}

/** O'quvchi formasi va ro'yxat filtri uchun o'qituvchilar (rahbar). */
export async function listTeacherOptions(): Promise<{ id: string; name: string; status: StaffStatus }[]> {
  await requireOwner();
  return listTeachers();
}

// ---------- Shaxsiy sozlamalar ----------

/** Google Sheets ogohlantiruvi shu foydalanuvchi uchun yoqilganmi (standart — ha). */
export async function syncAlertOn(session: Session): Promise<boolean> {
  if (session.staffId) {
    const staff = await getStaffById(session.staffId);
    return staff?.prefs?.syncAlert !== false;
  }
  return (await getSettings()).legacyPrefs.syncAlert;
}

// ---------- Kurslar ----------

export type CourseOption = {
  name: string;
  fee: number | null;
  students: number;
  /** Sozlamalar → Kurslar ro'yxatida bormi (yo'q — faqat o'quvchilarda uchraydigan eski nom) */
  inList: boolean;
  /** Kursning yagona o'qituvchisi (o'quvchi formasida o'zi tanlanadi); o'qituvchi yo'q yoki bir nechta bo'lsa — null */
  teacher: string | null;
  /** Kursning barcha o'qituvchilari (rahbar va administratorga; kirishi o'chirilganlar bundan mustasno) */
  teachers: string[];
};

/** Kurslar (tanlash ro'yxatlari uchun): sozlamalardagilar + o'quvchilarda uchraydiganlar, faol o'quvchilar soni bilan. */
export async function listCourses(): Promise<CourseOption[]> {
  const session = await requireRole(["owner", "admin", "teacher"]);
  await connectDB();
  const [settings, students, teachers] = await Promise.all([getSettings(), loadStudents(), session.role === "teacher" ? [] : listTeachers()]);
  const active = students.filter((s) => isCurrent(s));
  const usable = new Set(teachers.map((t) => t.id));
  return courseNames(settings.courses, active.map((s) => s.group ?? "")).map((name) => {
    const teacher = courseTeacher(settings.courses, name);
    return {
      name,
      fee: courseFee(settings.courses, name),
      students: active.filter((s) => sameCourse(s.group, name)).length,
      inList: settings.courses.some((c) => sameCourse(c.name, name)),
      teacher: teacher && usable.has(teacher) ? teacher : null,
      teachers: courseTeachers(settings.courses, name).filter((t) => usable.has(t)),
    };
  });
}

/** O'qituvchining o'z kurslari (nomi va rahbar belgilagan narxi) — «O'quvchilarim» sahifasidagi «Yangi o'quvchi» oynasi uchun. */
export async function listMyCourses(): Promise<{ name: string; fee: number | null }[]> {
  const session = await requireRole(["teacher"]);
  const settings = await getSettings();
  return teacherCourses(settings.courses, session.staffId).map((c) => ({ name: c.name, fee: c.fee }));
}

// ---------- To'lov formasi sozlamasi ----------

/** «To'langan sana» maydoni shu rolda ko'rsatiladimi (rahbar Sozlamalar → Funksiyalar bo'limida o'zgartiradi). */
export async function canPickPaymentDate(role: Role): Promise<boolean> {
  const { features } = await getSettings();
  return role === "owner" ? features.paymentDate.owner : role === "admin" ? features.paymentDate.admin : false;
}

// ---------- Topshiriqlar ----------

/** Administrator: rahbardan kelgan topshiriqlar (ochiqlari va yaqinda bajarilganlari). */
export async function getMyTasks(): Promise<TaskRow[]> {
  const s = await requireAuth();
  if (s.role !== "admin") return [];
  return tasksFor("admin");
}

// ---------- Olingan avans/oylik (xodimning o'zi) ----------

/** «Olingan avans/oylik»: barcha olgan pullari oylar bo'yicha va har oy oyligi (o'qituvchi, administrator). */
export async function getMySalaryHistory() {
  const v = await viewer();
  if (!v.staffId || v.role === "owner") return null;
  await connectDB();
  const doc = await getStaffById(v.staffId);
  if (!doc) return null;
  const [docs, nowPay] = await Promise.all([Salary.find({ staff: v.staffId }).sort({ date: -1, createdAt: -1 }).lean(), staffPay(doc, currentMonth())]);
  const rows = docs.map(toSalaryRow);
  // Foizli oylikda: hozir to'lovlar qo'shilayotgan (hali «oylik» yozilmagan) oy; belgilangan oylikda — null
  const open = nowPay.cycle?.current ?? null;
  const months = [...new Set([currentMonth(), ...(open ? [open] : []), ...rows.map((r) => r.month)])].sort((a, b) => compareMonths(b, a)).slice(0, 24);
  const byMonth = await Promise.all(
    months.map(async (month) => ({
      month,
      pay: await staffPay(doc, month),
      salaries: rows.filter((r) => r.month === month),
    })),
  );
  return {
    staff: toStaffView(doc),
    months: byMonth,
    open,
    total: { avans: rows.filter((r) => r.kind === "avans").reduce((s, r) => s + r.amount, 0), oylik: rows.filter((r) => r.kind === "oylik").reduce((s, r) => s + r.amount, 0) },
  };
}

// ---------- Faoliyat jurnali ----------

/** Joriy foydalanuvchining amallari (faqat o'ziniki). */
export async function getMyActivity(opts: { group?: string; before?: string; limit?: number } = {}): Promise<ActivityRow[]> {
  const s = await requireAuth();
  const before = opts.before ? new Date(opts.before) : undefined;
  return listMyActivity(s, { group: opts.group, before: before && !Number.isNaN(before.getTime()) ? before : undefined, limit: opts.limit });
}

// ---------- Qo'ng'iroqcha ----------

/**
 * Qo'ng'iroqcha uchun: administratorga — ochiq topshiriqlar; rahbarga — oy oxiri eslatmalari bo'yicha
 * administratorga yuborilgan topshiriqlar holati (oy -> oxirgi topshiriq).
 */
export const getBellExtras = cache(
  async (): Promise<{ tasks: TaskRow[]; sent: Record<string, TaskRow>; attendance: PendingAttendance[]; followUps: FollowUp[] }> => {
    const v = await viewer();
    // Hammaga: bugun davomati qilinmagan guruhlar va sababi o'rganilishi kerak bo'lgan kelmaganlar (o'qituvchiga — o'ziniki)
    const clock = tashkentClock(nowMs());
    const [attendance, followUps] = await Promise.all([
      pendingAttendance({ teacherId: v.teacherId }, clock),
      pendingFollowUps(v.teacherId, clock.iso, clock.minutes),
    ]);
    const base = { attendance, followUps };
    if (v.role === "admin") return { tasks: (await tasksFor("admin")).filter((t) => t.status === "open"), sent: {}, ...base };
    if (v.role !== "owner") return { tasks: [], sent: {}, ...base };
    const reminders = await getReminders();
    return { tasks: [], sent: reminders.length ? await latestTasksByMonth(reminders.map((r) => r.month)) : {}, ...base };
  },
);

// ---------- Davomat ----------

export type StudentAttendanceRow = { date: string; start: string; status: AttendanceStatus; note: string; by: string };

/** O'quvchi profili: oxirgi davomat yozuvlari (sahifa o'quvchiga kirish huquqini o'zi tekshiradi). */
export async function getStudentAttendance(studentId: string, limit = 60): Promise<StudentAttendanceRow[]> {
  await requireAuth();
  if (!mongoose.isValidObjectId(studentId)) return [];
  await connectDB();
  const docs = await Attendance.find({ student: studentId }, { date: 1, start: 1, status: 1, note: 1, markedByName: 1 }).sort({ date: -1 }).limit(limit).lean();
  return docs.flatMap((d) =>
    isAttendanceStatus(d.status) ? [{ date: d.date, start: d.start ?? "", status: d.status, note: d.note ?? "", by: d.markedByName ?? "" }] : [],
  );
}

/** «Davomat» sahifasi: shu kun guruhlari va belgilangan holatlar (o'qituvchiga — faqat o'z guruhlari). */
export async function getAttendancePage(date: string) {
  const v = await viewer();
  const clock = tashkentClock(nowMs());
  const [groups, students, followUps] = await Promise.all([
    attendanceDay({ teacherId: v.teacherId }, date),
    visibleStudents(v),
    pendingFollowUps(v.teacherId, clock.iso, clock.minutes),
  ]);
  // Faol, lekin dars vaqti kiritilmagan o'quvchilar — davomatda ko'rinmaydi
  const unscheduled = students.filter((s) => isCurrent(s) && !(s.lessons ?? []).length).length;
  return { role: v.role, groups, unscheduled, followUps };
}

// ---------- To'lov cheki ----------

export type Receipt = {
  id: string;
  /** Chek raqami (eski to'lovlarda yo'q — null) */
  no: number | null;
  centerName: string;
  student: { id: string; name: string; seq: number | null; group: string; phone: string };
  teacherName: string;
  /** To'langan sana va saytga kiritilgan vaqt */
  paidAt: string;
  createdAt: string;
  method: PaymentMethod;
  note: string;
  receivedBy: string;
  items: { month: string; amount: number; archived: boolean }[];
  total: number;
};

/** To'lov cheki: shu kiritishdagi barcha to'lovlar (oylarga bo'lingan bo'lsa ham). O'qituvchiga — faqat o'z o'quvchisi. */
export async function getReceipt(id: string): Promise<Receipt | null> {
  const v = await viewer();
  if (!mongoose.isValidObjectId(id)) return null;
  await connectDB();
  const first = await Payment.findById(id).lean();
  if (!first) return null;
  const docs = first.receiptNo
    ? await Payment.find({ receiptNo: first.receiptNo, student: first.student }).sort({ month: 1 }).lean()
    : [first];
  const [student, settings] = await Promise.all([
    Student.findById(first.student, { fullName: 1, seq: 1, group: 1, phone: 1, teacher: 1 }).lean(),
    getSettings(),
  ]);
  if (!student) return null;
  if (v.teacherId && String(student.teacher ?? "") !== v.teacherId) return null;
  const [teacher, receiver] = await Promise.all([
    student.teacher ? Staff.findById(student.teacher, { name: 1 }).lean() : null,
    first.createdByStaff ? Staff.findById(first.createdByStaff, { name: 1 }).lean() : null,
  ]);
  const BY: Record<string, string> = { owner: "Rahbar", admin: "Administrator", system: "Google Sheets" };
  return {
    id: String(first._id),
    no: first.receiptNo ?? null,
    centerName: settings.centerName,
    student: { id: String(student._id), name: student.fullName, seq: student.seq ?? null, group: student.group ?? "", phone: student.phone ?? "" },
    teacherName: teacher?.name ?? "",
    paidAt: first.paidAt.toISOString(),
    createdAt: (first.createdAt ?? first.paidAt).toISOString(),
    method: (first.method ?? "naqd") as PaymentMethod,
    note: first.note ?? "",
    receivedBy: receiver?.name ?? BY[first.createdBy ?? "owner"] ?? "",
    items: docs.map((d) => ({ month: d.month, amount: d.amount, archived: Boolean(d.archivedAt) })),
    total: docs.filter((d) => !d.archivedAt).reduce((s, d) => s + d.amount, 0),
  };
}

// ---------- Chegirmalar ----------

export type DiscountStudentRow = {
  id: string;
  seq: number | null;
  name: string;
  group: string;
  /** Joriy oy: ro'yxat narxi va chegirma bilan */
  listFee: number;
  netFee: number;
  /** Joriy oydagi chegirma va undan keyin rejalashtirilgan o'zgarish */
  current: DiscountChange | null;
  next: DiscountChange | null;
};

/** «Chegirmalar» sahifasi (rahbar va administrator): turlar va faol o'quvchilar chegirmasi bilan. */
export async function getDiscountsPage() {
  await requireRole(["owner", "admin"]);
  await connectDB();
  const [settings, docs] = await Promise.all([
    getSettings({ fresh: true }),
    Student.find(currentStudentQuery(), { fullName: 1, seq: 1, group: 1, monthlyFee: 1, feeHistory: 1, discountHistory: 1 }).sort({ fullName: 1 }).lean<StudentLean[]>(),
  ]);
  const month = currentMonth();
  const rows: DiscountStudentRow[] = docs.map((s) => {
    const history = discountHistoryOf(s);
    return {
      id: String(s._id),
      seq: s.seq ?? null,
      name: s.fullName,
      group: s.group ?? "",
      listFee: listFee(s, month),
      netFee: netFee({ monthlyFee: s.monthlyFee, feeHistory: feeHistoryOf(s), discountHistory: history }, month),
      current: discountAt(history, month),
      next: history.find((h) => h.from > month) ?? null,
    };
  });
  return { enabled: settings.discounts.enabled, types: settings.discounts.types, students: rows, month };
}

/** Chegirma turlari (chegirmalar yoqilgan bo'lsa; aks holda bo'sh) — o'quvchi formalari va profil uchun. */
export async function getDiscountOptions(): Promise<{ enabled: boolean; types: DiscountType[] }> {
  await requireRole(["owner", "admin"]);
  const { discounts } = await getSettings();
  return { enabled: discounts.enabled, types: discounts.enabled ? discounts.types : [] };
}

/** Har bir chegirma turi joriy oyda nechta faol o'quvchida. */
async function discountUsage(): Promise<Record<string, number>> {
  const month = currentMonth();
  const docs = await Student.find({ ...currentStudentQuery(), "discountHistory.0": { $exists: true } }, { discountHistory: 1 }).lean<StudentLean[]>();
  const out: Record<string, number> = {};
  for (const s of docs) {
    const d = discountAt(discountHistoryOf(s), month);
    if (d?.typeId) out[d.typeId] = (out[d.typeId] ?? 0) + 1;
  }
  return out;
}
