"use server";

import { storePhoto } from "@/lib/photo";
import { parsePhotoField } from "@/lib/photo-rules";
import { redirect } from "next/navigation";
import { logActivity } from "@/lib/activity";
import { dataChanged } from "@/lib/after-change";
import { requireOwner, requireRole } from "@/lib/auth";
import { courseTeacherResolver } from "@/lib/course-teacher";
import { cleanCourseName, courseTeacher, courseTeachers, sameCourse, teacherCourses, teacherOnCourseChange } from "@/lib/courses";
import { isId } from "@/lib/ids";
import { connectDB } from "@/lib/db";
import { discountEdit, discountLabel, type DiscountChange } from "@/lib/discounts";
import { endDateError, lastBilledMonth } from "@/lib/enrollment";
import { applyFeeFrom, changesAfter } from "@/lib/fees";
import { currentStudentQuery, discountHistoryOf, feeHistoryOf, listFee, type StudentLean } from "@/lib/ledger";
import { Payment, Photo, Staff, Student } from "@/lib/models";
import { parseAmount } from "@/lib/normalize";
import { formatUzPhone, normalizeUzPhone } from "@/lib/phone";
import { parseLessons } from "@/lib/schedule";
import { nextStudentSeq } from "@/lib/seq";
import { getSettings, standardFee, type AppSettings } from "@/lib/settings";
import { TEACHING_FILTER } from "@/lib/staff-rules";
import { currentMonth, dateToISO, formatDate, formatMoney, isoToDate, isValidMonth, monthLabel, monthOfDate, todayISO } from "@/lib/time";
import type { FormState } from "./types";

function str(formData: FormData, key: string): string {
  return String(formData.get(key) ?? "").trim();
}

/** O'zbekiston raqami bo'lsa — bir xil ko'rinishda ("+998 90 123 45 67"), aks holda yozilganicha. */
function cleanPhone(raw: string): string {
  const uz = normalizeUzPhone(raw);
  return uz ? formatUzPhone(uz) : raw.slice(0, 40);
}

/**
 * Yangi o'quvchi: formada tanlangan chegirma turi — o'qishni boshlagan oydan. Tanlanmagan — chegirmasiz;
 * chegirmalar o'chiq yoki tur topilmasa — xato.
 */
function newStudentDiscount(raw: string, settings: AppSettings, startMonth: string): { history: DiscountChange[]; label: string } | { error: string } {
  if (!raw) return { history: [], label: "" };
  const t = settings.discounts.enabled ? settings.discounts.types.find((x) => x.id === raw) : undefined;
  if (!t) return { error: settings.discounts.enabled ? "Chegirma turi topilmadi" : "Chegirmalar o‘chirilgan (Sozlamalar → Chegirmalar)" };
  return { history: [{ from: startMonth, typeId: t.id, name: t.name, kind: t.kind, value: t.value }], label: `${t.name} ${discountLabel(t)}` };
}

/** Aynan shu ism-familiya (katta-kichik harf farqisiz) — bir xil ismli faol o'quvchini topish uchun. */
function exactName(fullName: string): RegExp {
  return new RegExp(`^${fullName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i");
}

export async function saveStudent(
  id: string | null,
  _prev: FormState,
  formData: FormData,
): Promise<FormState> {
  const session = await requireOwner({ fresh: true });
  if (id !== null && !isId(id)) return { error: "O‘quvchi topilmadi" };

  const fullName = str(formData, "fullName").replace(/\s+/g, " ");
  const phone = cleanPhone(str(formData, "phone"));
  const parentPhone = cleanPhone(str(formData, "parentPhone"));
  const group = cleanCourseName(str(formData, "group"));
  const feeRaw = str(formData, "monthlyFee");
  const feeFromRaw = str(formData, "feeFrom");
  const startRaw = str(formData, "startDate");
  // O'qishni tugatgan sana (faqat tahrirlashda; bo'sh — hali o'qiyapti)
  const hasEnd = id !== null && formData.has("endDate");
  const endRaw = str(formData, "endDate");
  const note = str(formData, "note").slice(0, 1000);
  const active = str(formData, "active") !== "false";
  // Jadval maydoni yo'q bo'lsa (masalan, eski ochiq sahifadan yuborilgan forma) — mavjud jadvalga tegilmaydi
  const hasSchedule = formData.has("schedule");
  // O'qituvchi: forma maydoni bo'lsa o'qiladi ("" — biriktirilmagan)
  const hasTeacher = formData.has("teacher");
  const teacherRaw = str(formData, "teacher");
  const schedule = parseLessons(str(formData, "schedule"));
  // Tahrirlashda chegirma faqat formada o'zgartirilgan bo'lsa yoziladi (narx bilan bir xil oydan)
  const discountTouched = id !== null && formData.get("discountTouched") === "1";

  const fieldErrors: Record<string, string> = {};
  if (fullName.length < 3) fieldErrors.fullName = "Ism-familiyani to‘liq kiriting";
  if (fullName.length > 120) fieldErrors.fullName = "Juda uzun";
  for (const [key, value] of [["phone", phone], ["parentPhone", parentPhone]] as const) {
    if (value && value.replace(/\D/g, "").length < 9) fieldErrors[key] = "Telefon raqam noto‘g‘ri";
  }
  const monthlyFee = parseAmount(feeRaw);
  if (monthlyFee === null || monthlyFee < 0) fieldErrors.monthlyFee = "Oylik to‘lov summasini kiriting";
  else if (monthlyFee > 100_000_000) fieldErrors.monthlyFee = "Summa juda katta — tekshirib ko‘ring";
  const startDate = isoToDate(startRaw);
  if (!startDate) fieldErrors.startDate = "Boshlagan sanani tanlang";
  const feeFrom = isValidMonth(feeFromRaw) ? feeFromRaw : currentMonth();
  if (hasEnd && endRaw && startDate) {
    const e = endDateError(endRaw, startRaw, todayISO());
    if (e) fieldErrors.endDate = e;
  }
  if ("error" in schedule) fieldErrors.schedule = schedule.error;
  const photo = parsePhotoField(str(formData, "photo"));
  if (photo.kind === "error") fieldErrors.photo = photo.error;
  if (Object.keys(fieldErrors).length) return { fieldErrors };
  const lessons = "lessons" in schedule ? schedule.lessons : [];

  await connectDB();
  let teacher: string | null = null;
  if (hasTeacher && teacherRaw) {
    if (!isId(teacherRaw) || !(await Staff.exists({ _id: teacherRaw, ...TEACHING_FILTER }))) return { fieldErrors: { teacher: "O‘qituvchi topilmadi" } };
    teacher = teacherRaw;
  }
  // O'qituvchi tanlanmagan bo'lsa — kurs o'qituvchisi (Sozlamalar → Kurslar) biriktiriladi
  const setTeacher = hasTeacher || !id;
  if (setTeacher && !teacher && group) teacher = (await courseTeacherResolver())(group);
  const base = {
    fullName,
    phone,
    parentPhone,
    group,
    startDate: startDate!,
    note,
    active,
    ...(hasSchedule ? { lessons } : {}),
    ...(setTeacher ? { teacher } : {}),
    ...(hasEnd ? { endDate: endRaw ? isoToDate(endRaw) : null } : {}),
  };

  let savedId: string;
  if (id) {
    const existing = await Student.findById(id, { monthlyFee: 1, feeHistory: 1, endDate: 1, discountHistory: 1, active: 1, inactiveAt: 1 }).lean<StudentLean>();
    if (!existing) return { error: "O‘quvchi topilmadi" };
    // Chegirma (tanlangan oydan; o'tgan oylar hisobi o'zgarmaydi)
    let discount: { history: DiscountChange[]; text: string } | null = null;
    if (discountTouched) {
      const { discounts } = await getSettings({ fresh: true });
      if (!discounts.enabled) return { fieldErrors: { discountType: "Chegirmalar o‘chirilgan (Sozlamalar → Chegirmalar)" } };
      const r = discountEdit(discountHistoryOf(existing), feeFrom, str(formData, "discountType"), discounts.types);
      if (r && "error" in r) return { fieldErrors: { discountType: r.error } };
      discount = r;
    }
    // Narx o'zgargan bo'lsa — tanlangan oydan boshlab (o'tgan oylar hisobi o'zgarmaydi). Narx — chegirmasiz (ro'yxat) narxi.
    let fees = { monthlyFee: existing.monthlyFee, feeHistory: feeHistoryOf(existing) };
    if (monthlyFee !== listFee(existing, feeFrom)) {
      fees = applyFeeFrom({ ...fees, startMonth: monthOfDate(startDate!) }, feeFrom, monthlyFee!);
    }
    await Student.updateOne(
      { _id: id },
      {
        $set: {
          ...base,
          ...fees,
          ...(discount ? { discountHistory: discount.history } : {}),
          // «Nofaol» qilingan kun yoziladi (shu oydan keyin qarz o'smaydi); allaqachon nofaol bo'lsa — sana o'zgarmaydi
          inactiveAt: active ? null : existing.active === false ? (existing.inactiveAt ?? null) : isoToDate(todayISO()),
        },
      },
      { runValidators: true },
    );
    savedId = id;
    await storePhoto("student", id, photo);
    await logActivity(session, "student.edit", `O‘quvchi ma’lumotlari o‘zgartirildi: ${fullName}`);
    if (discount) await logActivity(session, "student.discount", `${fullName}: ${discount.text} — ${monthLabel(feeFrom)} dan`);
    const before = existing.endDate ? dateToISO(existing.endDate) : "";
    if (hasEnd && before !== endRaw) {
      await logActivity(session, endRaw ? "student.finish" : "student.restore", `${fullName}: ${endRaw ? finishText(endRaw) : "tugatish sanasi o‘chirildi (arxivdan qaytarildi)"}`);
    }
  } else {
    // Standart narx bilan qo'shilsa — rejalashtirilgan o'zgarishlar (masalan, "dekabrdan 350 000") unga ham qo'llanadi
    const settings = await getSettings({ fresh: true });
    const startMonth = monthOfDate(startDate!);
    const discount = newStudentDiscount(str(formData, "discountType"), settings, startMonth);
    if ("error" in discount) return { fieldErrors: { discountType: discount.error } };
    const feeHistory = standardFee(settings, startMonth) === monthlyFee ? changesAfter(settings.feeSchedule, startMonth) : [];
    const created = await Student.create({
      ...base,
      inactiveAt: active ? null : isoToDate(todayISO()),
      monthlyFee: monthlyFee!,
      feeHistory,
      discountHistory: discount.history,
      seq: await nextStudentSeq(),
    });
    savedId = String(created._id);
    await storePhoto("student", savedId, photo);
    await logActivity(
      session,
      "student.add",
      `Yangi o‘quvchi: ${fullName}${group ? ` (${group})` : ""}, oylik ${formatMoney(monthlyFee!)}${discount.label ? `, chegirma: ${discount.label}` : ""}`,
    );
  }
  // Narx/holat o'zgargani boshqa sahifalarda ham darhol ko'rinsin (redirect brauzer keshini o'zi tozalamaydi)
  await dataChanged();
  redirect(`/students/${savedId}`);
}

/**
 * O'qituvchi o'z o'quvchisining ma'lumotlarini tahrirlaydi: ism-familiya, telefonlar, izoh va dars jadvali.
 * Kurs, oylik to'lov, boshlagan sana, o'qituvchi va holat (qarz va oylik hisobiga ta'sir qiladi) — faqat rahbarda.
 */
export async function saveStudentByTeacher(id: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const session = await requireRole(["teacher"], { fresh: true });
  if (!isId(id) || !session.staffId) return { error: "O‘quvchi topilmadi" };

  const fullName = str(formData, "fullName").replace(/\s+/g, " ");
  const phone = cleanPhone(str(formData, "phone"));
  const parentPhone = cleanPhone(str(formData, "parentPhone"));
  const note = str(formData, "note").slice(0, 1000);
  const hasSchedule = formData.has("schedule");
  const schedule = parseLessons(str(formData, "schedule"));

  const fieldErrors: Record<string, string> = {};
  if (fullName.length < 3) fieldErrors.fullName = "Ism-familiyani to‘liq kiriting";
  if (fullName.length > 120) fieldErrors.fullName = "Juda uzun";
  for (const [key, value] of [["phone", phone], ["parentPhone", parentPhone]] as const) {
    if (value && value.replace(/\D/g, "").length < 9) fieldErrors[key] = "Telefon raqam noto‘g‘ri";
  }
  if ("error" in schedule) fieldErrors.schedule = schedule.error;
  const photo = parsePhotoField(str(formData, "photo"));
  if (photo.kind === "error") fieldErrors.photo = photo.error;
  if (Object.keys(fieldErrors).length) return { fieldErrors };

  await connectDB();
  // Faqat o'ziga biriktirilgan o'quvchi
  const res = await Student.updateOne(
    { _id: id, teacher: session.staffId },
    { $set: { fullName, phone, parentPhone, note, ...(hasSchedule && "lessons" in schedule ? { lessons: schedule.lessons } : {}) } },
    { runValidators: true },
  );
  if (!res.matchedCount) return { error: "Bu o‘quvchi sizga biriktirilmagan" };
  await storePhoto("student", id, photo);
  await logActivity(session, "student.edit", `O‘quvchi ma’lumotlari o‘zgartirildi: ${fullName}`);
  await dataChanged();
  redirect(`/students/${id}`);
}

/** Kim qaysi o'quvchini boshqaradi: rahbar — hammasini, o'qituvchi — faqat o'ziga biriktirilganini (tugatish, arxivdan qaytarish). */
async function managerScope() {
  const session = await requireRole(["owner", "teacher"], { fresh: true });
  const own = session.role === "teacher" ? { teacher: session.staffId } : {};
  return { session, own };
}

/** «Tugatgan sana: …, oxirgi to'lov oyi: …» */
function finishText(endIso: string): string {
  return `o‘qishni tugatgan sana ${formatDate(endIso)} (oxirgi to‘lov oyi: ${monthLabel(lastBilledMonth(endIso))})`;
}

/**
 * O'qishni tugatish: sana kiritiladi — shu kundan davomat, keyingi oydan to'lov hisoblanmaydi, sana kelgach o'quvchi
 * «Arxiv» holatiga o'tadi. Undan oldingi to'lanmagan oylar qarz bo'lib qoladi. Sanani o'zgartirish ham shu bilan.
 */
export async function finishStudent(studentId: string, endIso: string): Promise<{ error?: string; message?: string }> {
  const { session, own } = await managerScope();
  if (!isId(studentId)) return { error: "O‘quvchi topilmadi" };
  await connectDB();
  const s = await Student.findOne({ _id: studentId, ...own }, { fullName: 1, startDate: 1, endDate: 1 }).lean();
  if (!s) return { error: "O‘quvchi topilmadi" };
  const err = endDateError(String(endIso ?? ""), dateToISO(s.startDate), todayISO());
  if (err) return { error: err };
  await Student.updateOne({ _id: studentId }, { $set: { endDate: isoToDate(endIso)! } });
  await logActivity(session, "student.finish", `${s.fullName}: ${finishText(endIso)}${s.endDate ? ` (avval: ${formatDate(s.endDate)})` : ""}`);
  await dataChanged();
  return { message: `${s.fullName}: ${finishText(endIso)}` };
}

/** Arxivdan qaytarish: tugatish sanasi o'chiriladi va o'quvchi yana faol (to'lov va davomat avvalgidek hisoblanadi). */
export async function restoreStudent(studentId: string): Promise<void> {
  const { session, own } = await managerScope();
  if (!isId(studentId)) return;
  await connectDB();
  const s = await Student.findOneAndUpdate({ _id: studentId, ...own }, { $set: { endDate: null, active: true, inactiveAt: null } }, { projection: { fullName: 1, endDate: 1 } }).lean();
  if (s) await logActivity(session, "student.restore", `${s.fullName}: arxivdan qaytarildi${s.endDate ? ` (tugatish sanasi ${formatDate(s.endDate)} bekor qilindi)` : ""}`);
  await dataChanged();
}

/** Tanlangan o'quvchilar o'qishni tugatdi (masalan, butun guruh): sana boshlagan kunidan oldin bo'lganlari o'tkazib yuboriladi. */
export async function finishStudentsBulk(ids: string[], endIso: string): Promise<{ error?: string; count?: number; skipped?: number }> {
  const session = await requireOwner({ fresh: true });
  if (!Array.isArray(ids) || typeof endIso !== "string") return { error: "Noto‘g‘ri so‘rov" };
  const valid = ids.filter(isId).slice(0, 1000);
  if (!valid.length) return { error: "O‘quvchi tanlanmagan" };
  await connectDB();
  const today = todayISO();
  const docs = await Student.find({ _id: { $in: valid } }, { startDate: 1 }).lean();
  // Sana noto'g'ri bo'lsa (masalan, juda uzoq) — hammasiga bir xil xato
  const first = docs.map((d) => endDateError(endIso, dateToISO(d.startDate), today)).find((e) => e && !e.startsWith("O‘qishni boshlagan"));
  if (first) return { error: first };
  const ok = docs.filter((d) => !endDateError(endIso, dateToISO(d.startDate), today)).map((d) => d._id);
  if (ok.length) await Student.updateMany({ _id: { $in: ok } }, { $set: { endDate: isoToDate(endIso)! } });
  await logActivity(session, "student.finish", `${ok.length} ta o‘quvchi: ${finishText(endIso)}`);
  await dataChanged();
  return { count: ok.length, skipped: docs.length - ok.length };
}

/** O'quvchini va uning barcha to'lovlarini (arxivdagilari bilan) o'chiradi. Faqat rahbar: to'lovlar tushum va oyliklarga kiradi. */
export async function deleteStudent(id: string, redirectTo: string | null): Promise<void> {
  const session = await requireOwner({ fresh: true });
  if (!isId(id)) return;
  await connectDB();
  const removed = await Student.findOneAndDelete({ _id: id }).lean();
  if (!removed) return;
  const payments = await Payment.deleteMany({ student: id });
  await Photo.deleteOne({ owner: "student", ref: id });
  await logActivity(session, "student.delete", `O‘chirildi: ${removed.fullName} (${payments.deletedCount} ta to‘lovi bilan)`);
  // redirect() xato tashlab chiqadi — kesh undan oldin tozalanadi
  await dataChanged();
  // Faqat o'quvchilar ro'yxatiga qaytariladi (boshqa manzilga yo'naltirib bo'lmaydi)
  if (redirectTo === "/students") redirect("/students");
}

/** Tanlangan o'quvchilar ustida amal: faol/nofaol qilish yoki o'chirish (to'lovlari bilan). */
export async function bulkStudents(action: "activate" | "deactivate" | "delete", ids: string[]): Promise<void> {
  const session = await requireOwner({ fresh: true });
  if (!["activate", "deactivate", "delete"].includes(action) || !Array.isArray(ids)) return;
  const valid = ids.filter(isId).slice(0, 1000);
  if (!valid.length) return;
  await connectDB();
  if (action === "delete") {
    await Payment.deleteMany({ student: { $in: valid } });
    await Student.deleteMany({ _id: { $in: valid } });
    await Photo.deleteMany({ owner: "student", ref: { $in: valid } });
  } else {
    if (action === "activate") await Student.updateMany({ _id: { $in: valid } }, { $set: { active: true, inactiveAt: null } });
    // Faqat hozir faol bo'lganlariga nofaol qilingan kun yoziladi (allaqachon nofaollarning sanasi o'zgarmaydi)
    else await Student.updateMany({ _id: { $in: valid }, active: { $ne: false } }, { $set: { active: false, inactiveAt: isoToDate(todayISO()) } });
  }
  const verb = action === "delete" ? "o‘chirildi (to‘lovlari bilan)" : action === "activate" ? "faol qilindi" : "nofaol qilindi";
  await logActivity(session, "student.bulk", `${valid.length} ta o‘quvchi ${verb}`);
  await dataChanged();
}

/** Tanlangan o'quvchilarga bir xil dars jadvali qo'yish (bo'sh jadval — tozalash). */
export async function setLessonsBulk(ids: string[], schedule: string): Promise<{ error?: string; count?: number }> {
  const session = await requireOwner({ fresh: true });
  if (!Array.isArray(ids) || typeof schedule !== "string") return { error: "Noto‘g‘ri so‘rov" };
  const valid = ids.filter(isId).slice(0, 1000);
  if (!valid.length) return { error: "O‘quvchi tanlanmagan" };
  const parsed = parseLessons(schedule);
  if ("error" in parsed) return { error: parsed.error };
  await connectDB();
  const res = await Student.updateMany({ _id: { $in: valid } }, { $set: { lessons: parsed.lessons } }, { runValidators: true });
  await logActivity(session, "student.lessons", `${res.matchedCount} ta o‘quvchiga dars jadvali ${parsed.lessons.length ? "qo‘yildi" : "tozalandi"}`);
  await dataChanged();
  return { count: res.matchedCount };
}

/** Tanlangan o'quvchilarga o'qituvchi biriktirish ("" — biriktirilmagan holatga qaytarish). */
export async function setTeacherBulk(ids: string[], teacherId: string): Promise<{ error?: string; count?: number }> {
  const session = await requireOwner({ fresh: true });
  if (!Array.isArray(ids) || typeof teacherId !== "string") return { error: "Noto‘g‘ri so‘rov" };
  const valid = ids.filter(isId).slice(0, 1000);
  if (!valid.length) return { error: "O‘quvchi tanlanmagan" };
  await connectDB();
  if (teacherId && (!isId(teacherId) || !(await Staff.exists({ _id: teacherId, ...TEACHING_FILTER })))) return { error: "O‘qituvchi topilmadi" };
  const res = await Student.updateMany({ _id: { $in: valid } }, { $set: { teacher: teacherId || null } });
  const teacher = teacherId ? await Staff.findById(teacherId, { name: 1 }).lean() : null;
  await logActivity(session, "student.teacher", `${res.matchedCount} ta o‘quvchi ${teacher ? `${teacher.name}ga biriktirildi` : "o‘qituvchisiz qoldirildi"}`);
  await dataChanged();
  return { count: res.matchedCount };
}

/**
 * Tanlangan o'quvchilarga kurs belgilash ("" — kurssiz). Kursning o'qituvchisi bo'lsa, o'qituvchisi yo'q (yoki avvalgi
 * kursining o'qituvchisidagi) o'quvchilar unga biriktiriladi; boshqa o'qituvchiga biriktirilganlar o'zgarmaydi.
 */
export async function setCourseBulk(ids: string[], course: string): Promise<{ error?: string; count?: number; assigned?: number }> {
  const session = await requireOwner({ fresh: true });
  if (!Array.isArray(ids) || typeof course !== "string") return { error: "Noto‘g‘ri so‘rov" };
  const valid = ids.filter(isId).slice(0, 1000);
  if (!valid.length) return { error: "O‘quvchi tanlanmagan" };
  await connectDB();
  const settings = await getSettings({ fresh: true });
  // Faqat ro'yxatdagi kurslar: yangi kurs Sozlamalar → Kurslar bo'limida qo'shiladi
  const listed = course ? settings.courses.find((c) => sameCourse(c.name, course)) : undefined;
  if (course && !listed) return { error: "Kurs topilmadi — Sozlamalar → Kurslar bo‘limida qo‘shing" };
  const group = listed?.name ?? "";
  const newTeacher = (await courseTeacherResolver())(group);

  const students = await Student.find({ _id: { $in: valid } }, { group: 1, teacher: 1 }).lean<{ _id: unknown; group?: string | null; teacher?: unknown }[]>();
  let assigned = 0;
  const ops = students.map((s) => {
    const current = s.teacher ? String(s.teacher) : null;
    const teacher = teacherOnCourseChange(current, courseTeacher(settings.courses, s.group), newTeacher, courseTeachers(settings.courses, group));
    if (teacher && teacher !== current) assigned++;
    return { updateOne: { filter: { _id: s._id }, update: { $set: { group, teacher } } } };
  });
  if (ops.length) await Student.bulkWrite(ops as Parameters<typeof Student.bulkWrite>[0]);
  const teacherName = newTeacher && assigned ? ((await Staff.findById(newTeacher, { name: 1 }).lean())?.name ?? "") : "";
  await logActivity(
    session,
    "student.course",
    `${ops.length} ta o‘quvchi ${group ? `«${group}» kursiga o‘tkazildi` : "kurssiz qoldirildi"}${assigned ? `, ${assigned} tasi ${teacherName || "kurs o‘qituvchisi"}ga biriktirildi` : ""}`,
  );
  await dataChanged();
  return { count: ops.length, assigned };
}

/**
 * Tezkor qo'shish oynasi (administrator va rahbar, «To'lovlar» sahifasida): ism, telefon, kurs, oylik to'lov,
 * boshlagan sana, kerak bo'lsa o'qituvchi va dars jadvali. Saqlangach oyna yopiladi (sahifadan chiqilmaydi).
 */
export async function addStudentQuick(_prev: FormState, formData: FormData): Promise<FormState> {
  const session = await requireRole(["owner", "admin"], { fresh: true });
  const fullName = str(formData, "fullName").replace(/\s+/g, " ");
  const phone = cleanPhone(str(formData, "phone"));
  const group = cleanCourseName(str(formData, "group"));
  const monthlyFee = parseAmount(str(formData, "monthlyFee"));
  const startDate = isoToDate(str(formData, "startDate"));
  const teacherRaw = str(formData, "teacher");
  const schedule = parseLessons(str(formData, "schedule"));

  const fieldErrors: Record<string, string> = {};
  if (fullName.length < 3) fieldErrors.fullName = "Ism-familiyani to‘liq kiriting";
  else if (fullName.length > 120) fieldErrors.fullName = "Juda uzun";
  if (phone && phone.replace(/\D/g, "").length < 9) fieldErrors.phone = "Telefon raqam noto‘g‘ri";
  if (!group) fieldErrors.group = "Kursni tanlang";
  if (monthlyFee === null || monthlyFee <= 0) fieldErrors.monthlyFee = "Oylik to‘lov summasini kiriting";
  else if (monthlyFee > 100_000_000) fieldErrors.monthlyFee = "Summa juda katta — tekshirib ko‘ring";
  if (!startDate) fieldErrors.startDate = "Boshlagan sanani tanlang";
  if ("error" in schedule) fieldErrors.schedule = schedule.error;
  const photo = parsePhotoField(str(formData, "photo"));
  if (photo.kind === "error") fieldErrors.photo = photo.error;
  if (Object.keys(fieldErrors).length) return { fieldErrors };

  await connectDB();
  let teacher: string | null = null;
  if (teacherRaw) {
    if (!isId(teacherRaw) || !(await Staff.exists({ _id: teacherRaw, ...TEACHING_FILTER, status: { $ne: "disabled" } }))) {
      return { fieldErrors: { teacher: "O‘qituvchi topilmadi" } };
    }
    teacher = teacherRaw;
  }
  // O'qituvchi tanlanmagan bo'lsa — kurs o'qituvchisi biriktiriladi
  if (!teacher) teacher = (await courseTeacherResolver())(group);
  // Bir xil ismli faol o'quvchi bo'lsa — ogohlantirish (ikki marta qo'shilmasin)
  const dup = await Student.exists({ fullName: exactName(fullName), ...currentStudentQuery() });
  if (dup && str(formData, "confirmDuplicate") !== "1") {
    return { error: `«${fullName}» ismli faol o‘quvchi allaqachon bor. Baribir qo‘shish uchun yana bir marta «Saqlash»ni bosing.`, fieldErrors: { confirmDuplicate: "1" } };
  }
  const settings = await getSettings({ fresh: true });
  const startMonth = monthOfDate(startDate!);
  const discount = newStudentDiscount(str(formData, "discountType"), settings, startMonth);
  if ("error" in discount) return { fieldErrors: { discountType: discount.error } };
  const feeHistory = standardFee(settings, startMonth) === monthlyFee ? changesAfter(settings.feeSchedule, startMonth) : [];
  const createdQuick = await Student.create({
    fullName,
    phone,
    parentPhone: "",
    group,
    monthlyFee: monthlyFee!,
    feeHistory,
    discountHistory: discount.history,
    startDate: startDate!,
    active: true,
    note: "",
    lessons: "lessons" in schedule ? schedule.lessons : [],
    teacher,
    seq: await nextStudentSeq(),
  });
  await storePhoto("student", String(createdQuick._id), photo);
  await logActivity(session, "student.add", `Yangi o‘quvchi: ${fullName} (${group}), oylik ${formatMoney(monthlyFee!)}${discount.label ? `, chegirma: ${discount.label}` : ""}`);
  await dataChanged();
  return { ok: true, message: `${fullName} qo‘shildi (${group}, oylik ${formatMoney(monthlyFee!)}${discount.label ? `, chegirma: ${discount.label}` : ""})`, nonce: Date.now() };
}

/**
 * O'qituvchi o'z o'quvchisini qo'shadi («O'quvchilarim» sahifasidagi oyna). Kurs — faqat unga biriktirilganlaridan,
 * oylik to'lov — kurs narxi (rahbar belgilaydi; narx qo'yilmagan kursda — o'qituvchi kiritadi), o'qituvchisi — o'zi.
 */
export async function addStudentByTeacher(_prev: FormState, formData: FormData): Promise<FormState> {
  const session = await requireRole(["teacher"], { fresh: true });
  const staffId = session.staffId;
  if (!staffId) return { error: "Xodim profilingiz topilmadi — qaytadan kiring" };
  const fullName = str(formData, "fullName").replace(/\s+/g, " ");
  const phone = cleanPhone(str(formData, "phone"));
  const group = cleanCourseName(str(formData, "group"));
  const startDate = isoToDate(str(formData, "startDate"));
  const schedule = parseLessons(str(formData, "schedule"));

  await connectDB();
  const settings = await getSettings({ fresh: true });
  const course = teacherCourses(settings.courses, staffId).find((c) => sameCourse(c.name, group));
  // Kurs narxi belgilangan bo'lsa — o'sha (formadan kelgan summa hisobga olinmaydi)
  const monthlyFee = course?.fee ?? parseAmount(str(formData, "monthlyFee"));

  const fieldErrors: Record<string, string> = {};
  if (fullName.length < 3) fieldErrors.fullName = "Ism-familiyani to‘liq kiriting";
  else if (fullName.length > 120) fieldErrors.fullName = "Juda uzun";
  if (phone && phone.replace(/\D/g, "").length < 9) fieldErrors.phone = "Telefon raqam noto‘g‘ri";
  if (!group) fieldErrors.group = "Kursni tanlang";
  else if (!course) fieldErrors.group = "Bu kurs sizga biriktirilmagan";
  else if (monthlyFee === null || monthlyFee <= 0) fieldErrors.monthlyFee = "Oylik to‘lov summasini kiriting";
  else if (monthlyFee > 100_000_000) fieldErrors.monthlyFee = "Summa juda katta — tekshirib ko‘ring";
  if (!startDate) fieldErrors.startDate = "Boshlagan sanani tanlang";
  if ("error" in schedule) fieldErrors.schedule = schedule.error;
  const photo = parsePhotoField(str(formData, "photo"));
  if (photo.kind === "error") fieldErrors.photo = photo.error;
  if (Object.keys(fieldErrors).length || !course || monthlyFee === null || !startDate) return { fieldErrors };

  // Bir xil ismli faol o'quvchi bo'lsa — ogohlantirish (ikki marta qo'shilmasin)
  const dup = await Student.findOne({ fullName: exactName(fullName), ...currentStudentQuery() }, { teacher: 1 }).lean();
  if (dup && str(formData, "confirmDuplicate") !== "1") {
    const mine = String(dup.teacher ?? "") === staffId;
    return {
      error: mine
        ? `Sizda «${fullName}» ismli o‘quvchi allaqachon bor. Baribir qo‘shish uchun yana bir marta «O‘quvchini qo‘shish»ni bosing.`
        : `Markazda «${fullName}» ismli faol o‘quvchi allaqachon bor (sizga biriktirilmagan) — ikki marta qo‘shilmasligi uchun avval rahbardan so‘rang. Baribir qo‘shish uchun yana bir marta «O‘quvchini qo‘shish»ni bosing.`,
      fieldErrors: { confirmDuplicate: "1" },
    };
  }
  const startMonth = monthOfDate(startDate);
  const feeHistory = standardFee(settings, startMonth) === monthlyFee ? changesAfter(settings.feeSchedule, startMonth) : [];
  const createdByTeacher = await Student.create({
    fullName,
    phone,
    parentPhone: "",
    group: course.name,
    monthlyFee,
    feeHistory,
    startDate,
    active: true,
    note: "",
    lessons: "lessons" in schedule ? schedule.lessons : [],
    teacher: staffId,
    seq: await nextStudentSeq(),
  });
  await storePhoto("student", String(createdByTeacher._id), photo);
  await logActivity(session, "student.add", `Yangi o‘quvchi: ${fullName} (${course.name}), oylik ${formatMoney(monthlyFee)}`);
  await dataChanged();
  return { ok: true, message: `${fullName} qo‘shildi (${course.name}, oylik ${formatMoney(monthlyFee)})`, nonce: Date.now() };
}
