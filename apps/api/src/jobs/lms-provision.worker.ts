import { enrolmentAcademy, enrolmentCrm, NO_COMMISSION_CRMS, type Academy, type EnrolmentCrm } from "@delta/shared";
import { logger } from "../lib/logger";
import { dubaiStudentField } from "../lib/dubai-student";
import {
  lmsConfigured, provisionEnrolment, updateEnrolmentAccess, setEnrolmentCancellation, LmsPermanentError, type LmsPaymentStatus, type EnrolmentFeeSummary,
} from "../lib/lms-client";
import {
  commissionConfigured, sendStudentToCommission, CommissionPermanentError, CommissionNotReadyError, logCommissionConfig,
} from "../lib/commission-client";
import { LmsProvision, extraCourseKey, FOREX_PROGRAMME } from "../modules/integrations/lms-provision.model";
import { Invoice } from "../modules/invoice/invoice.model";
import { Customer } from "../modules/customer/customer.model";
import { queueFeeUpdate } from "../modules/integrations/commission-fee-update.service";

/**
 * Delivers approved enrolments to the LMS.
 *
 * A plain timer rather than a queue server. The volume is a handful of
 * enrolments a day, the work is one HTTP call each, and the alternative —
 * requiring Redis — would mean an installation without it silently provisions
 * nobody, which is the failure the reminders already have and nobody noticed
 * for months.
 *
 * Sent straight after an approval or a payment (kickLmsProvisioning), in the
 * background, so the student is in the LMS and in CS Portal within
 * seconds; the timer is the safety net that retries whatever that could not
 * deliver.
 */

const EVERY_MS = 60_000;
const BATCH = 20;

/**
 * Whose students go on to CS Portal: the sales CRMs' — Delta's, the
 * Remote CRM's and the Banglore CRM's ("crm"; the Banglore CRM's since
 * 2026-10-10, to the Bangalore teams) and, since 2026-10-03, Draw's
 * ("draw-crm"), whose students join the same round of teams and get a CS like
 * anybody else's. "banglore-crm" in case the Banglore CRM ever names itself.
 * A row from before `source` was kept is Delta's.
 */
const COMMISSION_SOURCES = new Set(["crm", "draw-crm", "banglore-crm"]);
const sendsToCommission = (source: unknown) => COMMISSION_SOURCES.has(String(source ?? "crm"));

/**
 * Never a CRM named in NO_COMMISSION_CRMS, whatever the course — none since
 * 2026-10-10, when the Banglore CRM's students began going (2026-10-09 to then
 * they were kept out). CRMs share the "crm" source, so this goes by the CRM tag
 * the payload carries — and, for safety, the tag on the invoice again right
 * before anything is sent.
 */
const NOT_FOR_COMMISSION_REASON = "Sold through a sales CRM whose students are not sent to CS Portal";
const payloadCrm = (payload: unknown) => (payload as { crm?: string } | undefined)?.crm;
const excludedCrm = (crm: unknown) => typeof crm === "string" && NO_COMMISSION_CRMS.has(crm);

/**
 * And only Forex students: CS Portal is the trading side's. The LMS
 * names each course's programme when it takes the enrolment, and FOREX Trading
 * is `4x-trading` there. Any other programme — Digital Marketing, AI, JURA — or
 * none, and the student is not sent. An LMS too old to name it counts as none,
 * which is why the LMS goes live with this before finance does.
 */
const isForex = (program: unknown) => program === FOREX_PROGRAMME;
const notForex = (program: string | null | undefined) =>
  program === undefined ? "The LMS did not say which programme the course is in" : `Not a Forex course (${program || "no programme set"})`;

/**
 * Backs off to roughly a quarter of an hour, then stays there — and keeps
 * trying. An outage is waited out however long it lasts: giving up after a
 * few minutes left students who were never created unless somebody re-queued
 * them by hand. Only a refusal that cannot come right (a 4xx) stops.
 */
function backoffMs(attempts: number): number {
  return Math.min(2 ** attempts * 1000, 15 * 60_000);
}

/*
 * A course the LMS doesn't know (2026-11-26): "No course with slug …" is a 4xx, but not always for good — on 24–25 Nov
 * the Market Breakout course was renamed in the LMS and put back, and the 13 closes of those two days were given up on
 * at once. It is tried again every quarter of an hour for two days before it stops, so a rename put right heals itself.
 */
const MISSING_COURSE = /no course with slug/i;
const MISSING_COURSE_WAIT_MS = 2 * 24 * 60 * 60_000;

/** Whether a failure stops the row for good: a permanent refusal — a missing course only once it has been missing two days. */
export function stopsForGood(err: unknown, since: Date | null | undefined, now = Date.now()): boolean {
  if (!(err instanceof LmsPermanentError)) return false;
  if (MISSING_COURSE.test(err.message) && since && now - new Date(since).getTime() < MISSING_COURSE_WAIT_MS) return false;
  return true;
}

export async function drainLmsProvisions(): Promise<number> {
  if (!lmsConfigured()) return 0;

  const due = await LmsProvision.find({ status: "pending", nextAttemptAt: { $lte: new Date() } })
    .sort({ nextAttemptAt: 1 })
    .limit(BATCH);

  let sent = 0;
  for (const row of due) {
    try {
      // DUBAI-STUD (2026-11-20): read when sent, so the tag as it is now decides — the LMS puts a new one in Dubai.
      const result = await provisionEnrolment({ ...(row.payload as object), ...(await dubaiStudentField(row.invoiceId)) } as never);
      const sentStatus = (row.payload as { paymentStatus?: LmsPaymentStatus } | undefined)?.paymentStatus;
      row.set({
        status: "sent",
        lmsUserId: result.userId,
        lmsCourseSlug: result.courseSlug,
        lmsCourseTitle: result.courseTitle,
        ...(result.courseProgram ? { lmsCourseProgram: result.courseProgram } : {}),
        studentCreated: result.created,
        sentAt: new Date(),
        lastError: undefined,
        ...(sentStatus ? { "access.sent": sentStatus } : {}),
        // On to CS Portal, if it is switched on now and the course is
        // Forex. New students only: one the LMS took before this, or while it
        // was off, is never sent. One on another programme is marked, with why.
        ...(commissionConfigured() && !row.commission?.state && sendsToCommission(row.source)
          ? excludedCrm(payloadCrm(row.payload))
            ? { "commission.state": "skipped", "commission.reason": NOT_FOR_COMMISSION_REASON }
            : isForex(result.courseProgram)
            ? { "commission.state": "pending", "commission.attempts": 0, "commission.nextAttemptAt": new Date() }
            : { "commission.state": "skipped", "commission.reason": notForex(result.courseProgram) }
          : {}),
      });
      await row.save();
      sent++;

      // A payment recorded while this was on its way raised the status after
      // it was read: send that too, rather than leave the LMS a step behind.
      const fresh = await LmsProvision.findById(row._id).select("payload").lean();
      const latest = (fresh?.payload as { paymentStatus?: LmsPaymentStatus } | undefined)?.paymentStatus;
      if (sentStatus && latest && RANK[latest] > RANK[sentStatus]) {
        await LmsProvision.updateOne({ _id: row._id }, { $set: { "access.pending": latest, "access.attempts": 0, "access.nextAttemptAt": new Date() } });
      }
      logger.info(
        { invoice: row.invoiceNumber, lmsUserId: result.userId, course: result.courseSlug, repeat: result.alreadyProcessed },
        "Enrolment provisioned in the LMS",
      );
    } catch (err) {
      const permanent = stopsForGood(err, (row as { createdAt?: Date }).createdAt);
      const attempts = (row.attempts ?? 0) + 1;
      row.set({
        attempts,
        lastError: (err as Error).message?.slice(0, 500),
        // A malformed payload fails identically forever, and so does a course
        // that stays unknown: somebody has to map it — after two days of
        // retries (stopsForGood). Anything else is waited out.
        status: permanent ? "failed" : "pending",
        nextAttemptAt: new Date(Date.now() + backoffMs(attempts)),
      });
      await row.save();
      logger.warn(
        { invoice: row.invoiceNumber, attempts, permanent, err: (err as Error).message },
        "Could not provision an enrolment in the LMS",
      );
    }
  }
  return sent;
}

const RANK: Record<LmsPaymentStatus, number> = { unpaid: 0, partial: 1, paid: 2 };

/**
 * The invoice's other courses — a bundle's second, or a second course sold on
 * the same invoice — once the first has made the student. Each goes under its
 * own key, as much of it open as the fee now pays for, and is retried or
 * stopped on its own, exactly as the first is.
 */
export async function drainLmsExtraCourses(): Promise<number> {
  if (!lmsConfigured()) return 0;
  const now = new Date();
  const due = await LmsProvision.find({
    status: "sent",
    extraCourses: { $elemMatch: { status: "pending", nextAttemptAt: { $lte: now } } },
  }).limit(BATCH);

  let sent = 0;
  for (const row of due) {
    const payload = (row.payload ?? {}) as Record<string, unknown> & { paymentStatus?: LmsPaymentStatus };
    // As paid as the first course was last told, or is about to be.
    const known = [row.access?.pending, row.access?.sent, payload.paymentStatus].filter(Boolean) as LmsPaymentStatus[];
    const paymentStatus = known.sort((a, b) => RANK[b] - RANK[a])[0];
    for (const extra of (row.extraCourses ?? []).filter((e) => e.status === "pending" && (!e.nextAttemptAt || e.nextAttemptAt <= now))) {
      const at = { arrayFilters: [{ "e.slug": extra.slug }] };
      try {
        // The invoice's money is the first course's: its order and its fee
        // summary. Repeated on every course it would be revenue twice, and a
        // bundle's second course would show a fee nobody owes again.
        const { feeSummary: _summary, amountMinor: _minor, ...first } = payload as Record<string, unknown>;
        const result = await provisionEnrolment({
          ...(first as never as { email: string }),
          courseSlug: extra.slug,
          invoiceId: extraCourseKey(row.invoiceId, extra.slug),
          amount: 0,
          amountMinor: 0,
          ...(paymentStatus ? { paymentStatus } : {}),
          ...(await dubaiStudentField(row.invoiceId)),
        } as never);
        await LmsProvision.updateOne({ _id: row._id }, {
          $set: {
            "extraCourses.$[e].status": "sent",
            "extraCourses.$[e].sentAt": new Date(),
            "extraCourses.$[e].lmsCourseTitle": result.courseTitle,
            ...(paymentStatus ? { "extraCourses.$[e].accessSent": paymentStatus } : {}),
          },
          $unset: { "extraCourses.$[e].lastError": 1 },
        }, at);
        // A Forex course after a first that was not: a Forex student after all,
        // sent under this course. Only one passed over for its programme —
        // never one from before CS Portal was switched on.
        if (commissionConfigured() && isForex(result.courseProgram) && !excludedCrm(payloadCrm(row.payload))) {
          await LmsProvision.updateOne(
            { _id: row._id, "commission.state": "skipped", "payload.crm": { $nin: [...NO_COMMISSION_CRMS] } },
            {
              $set: { "commission.state": "pending", "commission.course": result.courseTitle, "commission.attempts": 0, "commission.nextAttemptAt": new Date() },
              $unset: { "commission.reason": 1 },
            },
          );
        }
        sent++;
        logger.info({ invoice: row.invoiceNumber, course: result.courseSlug, repeat: result.alreadyProcessed }, "Further course of an enrolment provisioned in the LMS");
      } catch (err) {
        // A further course the LMS doesn't know: two days of retries from when it was queued (the enrolment's send).
        const permanent = stopsForGood(err, (row as { sentAt?: Date }).sentAt ?? (row as { createdAt?: Date }).createdAt);
        const attempts = (extra.attempts ?? 0) + 1;
        await LmsProvision.updateOne({ _id: row._id }, {
          $set: {
            "extraCourses.$[e].status": permanent ? "failed" : "pending",
            "extraCourses.$[e].attempts": attempts,
            "extraCourses.$[e].lastError": (err as Error).message?.slice(0, 500),
            "extraCourses.$[e].nextAttemptAt": new Date(Date.now() + backoffMs(attempts)),
          },
        }, at);
        logger.warn({ invoice: row.invoiceNumber, course: extra.slug, attempts, permanent, err: (err as Error).message }, "Could not provision a further course in the LMS");
      }
    }
  }
  return sent;
}

/**
 * Sends the follow-ups: an enrolment already in the LMS whose fee is now more
 * paid. The LMS opens more of the course; this only records that it was told.
 * Cleared only when nothing newer arrived while the call was on its way.
 */
export async function drainLmsAccessUpdates(): Promise<number> {
  if (!lmsConfigured()) return 0;

  const due = await LmsProvision.find({
    status: "sent",
    "access.pending": { $in: ["unpaid", "partial", "paid"] },
    $or: [{ "access.nextAttemptAt": { $lte: new Date() } }, { "access.nextAttemptAt": null }],
  }).limit(BATCH);

  let sent = 0;
  for (const row of due) {
    const status = row.access!.pending as LmsPaymentStatus;
    try {
      const result = await updateEnrolmentAccess({ invoiceId: String(row.invoiceId), paymentStatus: status });
      /*
       * Then the invoice's other courses already in the LMS. The LMS only ever
       * opens, so telling the first course again on a retry changes nothing —
       * which is what lets one that could not be reached keep the whole row
       * waiting rather than need a queue of its own. One the LMS will never
       * take the news for is noted on the course and let go.
       */
      for (const extra of (row.extraCourses ?? []).filter((e) => e.status === "sent" && (!e.accessSent || RANK[e.accessSent as LmsPaymentStatus] < RANK[status]))) {
        try {
          await updateEnrolmentAccess({ invoiceId: extraCourseKey(row.invoiceId, extra.slug), paymentStatus: status });
          await LmsProvision.updateOne({ _id: row._id }, { $set: { "extraCourses.$[e].accessSent": status }, $unset: { "extraCourses.$[e].lastError": 1 } }, { arrayFilters: [{ "e.slug": extra.slug }] });
        } catch (err) {
          if (!(err instanceof LmsPermanentError)) throw err;
          await LmsProvision.updateOne({ _id: row._id }, { $set: { "extraCourses.$[e].lastError": (err as Error).message?.slice(0, 500) } }, { arrayFilters: [{ "e.slug": extra.slug }] });
        }
      }
      await LmsProvision.updateOne(
        { _id: row._id, "access.pending": status },
        { $set: { "access.sent": status, "access.attempts": 0 }, $unset: { "access.pending": 1, "access.lastError": 1, "access.nextAttemptAt": 1 } },
      );
      sent++;
      logger.info(
        { invoice: row.invoiceNumber, status, openModules: result.openModules, totalModules: result.totalModules, changed: result.changed },
        "LMS access updated after a payment",
      );
    } catch (err) {
      const permanent = err instanceof LmsPermanentError;
      const attempts = (row.access?.attempts ?? 0) + 1;
      const message = (err as Error).message?.slice(0, 500);
      await LmsProvision.updateOne(
        { _id: row._id, "access.pending": status },
        permanent
          ? { $set: { "access.lastError": message, "access.attempts": attempts }, $unset: { "access.pending": 1 } }
          : { $set: { "access.lastError": message, "access.attempts": attempts, "access.nextAttemptAt": new Date(Date.now() + backoffMs(attempts)) } },
      );
      logger.warn({ invoice: row.invoiceNumber, attempts, permanent, err: message }, "Could not update LMS access after a payment");
    }
  }
  return sent;
}

/**
 * Sends a cancellation of the invoice — a refund — or its undo to the LMS
 * (2026-12-25): the student's courses from it close, or the ones that closed
 * open again. Queued by customer-refund.service on the row (`cancellation.pending`:
 * true to close, false to reopen), only sent once the row is in the LMS, so a
 * cancellation that comes before the student was created follows them there.
 * Retried like `access.pending`; cleared only when nothing newer arrived while
 * the call was on its way. The LMS covers a bundle's other courses itself.
 */
type CancellationRow = {
  _id: unknown;
  invoiceId: unknown;
  invoiceNumber?: string;
  cancellation?: { pending?: boolean | null; attempts?: number | null } | null;
};

export async function drainLmsCancellations(): Promise<number> {
  if (!lmsConfigured()) return 0;

  const due = await LmsProvision.find({
    status: "sent",
    "cancellation.pending": { $in: [true, false] },
    $or: [{ "cancellation.nextAttemptAt": { $lte: new Date() } }, { "cancellation.nextAttemptAt": null }],
  })
    .select("invoiceId invoiceNumber cancellation")
    .limit(BATCH)
    .lean<CancellationRow[]>();

  let sent = 0;
  for (const row of due) {
    const cancelled = row.cancellation?.pending === true;
    try {
      const result = await setEnrolmentCancellation({ invoiceId: String(row.invoiceId), cancelled });
      await LmsProvision.updateOne(
        { _id: row._id, "cancellation.pending": cancelled },
        {
          $set: { "cancellation.sent": cancelled, "cancellation.sentAt": new Date(), "cancellation.attempts": 0 },
          $unset: { "cancellation.pending": 1, "cancellation.lastError": 1, "cancellation.nextAttemptAt": 1 },
        },
      );
      sent++;
      logger.info({ invoice: row.invoiceNumber, cancelled, changed: result.changed }, cancelled ? "LMS enrolments closed after a cancellation" : "LMS enrolments reopened after a cancellation was undone");
    } catch (err) {
      const permanent = err instanceof LmsPermanentError;
      const attempts = (row.cancellation?.attempts ?? 0) + 1;
      const message = (err as Error).message?.slice(0, 500);
      await LmsProvision.updateOne(
        { _id: row._id, "cancellation.pending": cancelled },
        permanent
          ? { $set: { "cancellation.lastError": message, "cancellation.attempts": attempts }, $unset: { "cancellation.pending": 1 } }
          : { $set: { "cancellation.lastError": message, "cancellation.attempts": attempts, "cancellation.nextAttemptAt": new Date(Date.now() + backoffMs(attempts)) } },
      );
      logger.warn({ invoice: row.invoiceNumber, cancelled, attempts, permanent, err: message }, "Could not tell the LMS about a cancellation");
    }
  }
  return sent;
}

/**
 * Sends each new Forex student the LMS took on to CS Portal, where the
 * next team in turn is given them (team 1, 2, 3, 4, then team 1 again).
 *
 * Only rows the LMS has taken, oldest first, so the teams take turns in the
 * order the students arrived. CS Portal is idempotent on the invoice
 * and leaves an email it already has alone, so a retry is always safe. Kept
 * apart from the LMS step: this failing never holds up or repeats that one.
 */
export async function drainCommissionStudents(): Promise<number> {
  if (!commissionConfigured()) return 0;

  const due = await LmsProvision.find({
    status: "sent",
    "commission.state": "pending",
    "payload.crm": { $nin: [...NO_COMMISSION_CRMS] },
    $or: [{ "commission.nextAttemptAt": { $lte: new Date() } }, { "commission.nextAttemptAt": null }],
  })
    .sort({ sentAt: 1 })
    .limit(BATCH);

  let sent = 0;
  for (const row of due) {
    const payload = (row.payload ?? {}) as {
      email?: string; name?: string; phone?: string; courseSlug?: string; feeSummary?: EnrolmentFeeSummary;
    };
    try {
      const language = await enrolmentLanguage(row.invoiceId);
      const mt5Login = await enrolmentMt5(row.invoiceId);
      const { crm, academy } = await enrolmentSaleCrmAndAcademy(row.invoiceId);
      if (excludedCrm(crm)) {
        // Tagged with such a CRM on the invoice since it was queued: never sent.
        await LmsProvision.updateOne(
          { _id: row._id, "commission.state": "pending" },
          { $set: { "commission.state": "skipped", "commission.reason": NOT_FOR_COMMISSION_REASON }, $unset: { "commission.nextAttemptAt": 1 } },
        );
        continue;
      }
      const closedBy = await enrolmentCloser(row.invoiceId, crm);
      const result = await sendStudentToCommission({
        invoiceId: String(row.invoiceId),
        invoiceNumber: row.invoiceNumber ?? "",
        email: payload.email ?? "",
        name: payload.name,
        phone: payload.phone,
        country: await customerCountry(row.invoiceId),
        course: row.commission?.course || row.lmsCourseTitle || row.lmsCourseSlug || payload.courseSlug,
        ...(language ? { language } : {}),
        // The MT5 login given at the close, if any — CS Portal keeps it as one of the student's MT5 accounts.
        ...(mt5Login ? { mt5Login } : {}),
        // Which sales CRM sold it — shown as a tag on the student there.
        ...(crm ? { crm } : {}),
        // Which academy it was sold for — only that academy's teams are given them…
        academy,
        // …unless it is a DUBAI-STUD (2026-11-20): sold for Bangalore, given to a Dubai team, its money Bangalore's.
        ...(await dubaiStudentField(row.invoiceId)),
        // Who closed it: shown on the student there, and their Sales account sees the students they closed.
        ...(closedBy ? { closedBy } : {}),
        lmsUserId: row.lmsUserId ?? undefined,
        // The same summary the LMS was given; absent on rows queued before it existed.
        ...(payload.feeSummary ? { feeSummary: payload.feeSummary } : {}),
      });
      await LmsProvision.updateOne(
        { _id: row._id, "commission.state": "pending" },
        {
          $set: {
            "commission.state": "sent",
            "commission.studentId": result.studentId,
            "commission.studentCode": result.studentCode,
            "commission.alreadyThere": result.existing === "email",
            // Kept from the first answer: a later re-send finds the student and names no team.
            ...(result.teamName ? { "commission.team": result.teamName } : {}),
            "commission.mentorName": result.mentorName,
            "commission.sentAt": new Date(),
          },
          $unset: { "commission.lastError": 1, "commission.nextAttemptAt": 1 },
        },
      );
      sent++;
      // What is owed and when the next instalment is due, as it is now — the
      // student carried the fee as it was at approval (2026-10-11).
      void queueFeeUpdate(row.invoiceId, "sent to CS Portal");
      logger.info(
        { invoice: row.invoiceNumber, student: result.studentCode, mentor: result.mentorName, existing: result.existing },
        result.existing === "email" ? "Student already in CS Portal — left as they are" : "Student sent to CS Portal",
      );
    } catch (err) {
      const permanent = err instanceof CommissionPermanentError;
      const notReady = err instanceof CommissionNotReadyError;
      const attempts = (row.commission?.attempts ?? 0) + 1;
      const message = (err as Error).message?.slice(0, 500);
      // Down, not deployed, or not configured there yet: waited out, however
      // long that takes. Only a refusal that cannot come right stops.
      const giveUp = permanent;
      await LmsProvision.updateOne(
        { _id: row._id, "commission.state": "pending" },
        {
          $set: {
            "commission.state": giveUp ? "failed" : "pending",
            "commission.attempts": attempts,
            "commission.lastError": message,
            "commission.nextAttemptAt": new Date(Date.now() + backoffMs(attempts)),
          },
        },
      );
      logger.warn({ invoice: row.invoiceNumber, attempts, permanent, notReady, err: message }, "Could not send a student to CS Portal");
    }
  }
  return sent;
}

/** The student's country, as accounts have it on the customer — read when sent, so it is current. */
async function customerCountry(invoiceId: unknown): Promise<string> {
  const invoice = await Invoice.findById(invoiceId).select("customerId").lean<{ customerId?: unknown } | null>();
  if (!invoice?.customerId) return "";
  const customer = await Customer.findById(invoice.customerId).select("country").lean<{ country?: string } | null>();
  return customer?.country?.trim() ?? "";
}

/** The four languages the sales CRMs ask at a close. */
const CLOSE_LANGUAGES = ["English", "Malayalam", "Hindi/Urdu", "Tamil"];

/**
 * The language the student studies in, from the enrolment on the invoice — one of the CRMs' four, or "" for none.
 * Older enrolments were typed by hand ("MALAYALAM", "hindi", "Hindi / Urdu") and are matched to the four; "Not
 * specified" (a close from before the CRMs asked) and anything else is none.
 */
function closeLanguage(raw: unknown): string {
  const key = String(raw ?? "").toLowerCase().replace(/\s+/g, "");
  if (!key) return "";
  if (key === "hindi" || key === "urdu" || key === "urdu/hindi") return "Hindi/Urdu";
  return CLOSE_LANGUAGES.find((l) => l.toLowerCase().replace(/\s+/g, "") === key) ?? "";
}

/** The student's MT5 login from the close, read when sent like the language — "" for none. */
async function enrolmentMt5(invoiceId: unknown): Promise<string> {
  const invoice = await Invoice.findById(invoiceId).select("enrolment.mt5Login").lean<{ enrolment?: { mt5Login?: string } } | null>();
  return String(invoice?.enrolment?.mt5Login ?? "").trim();
}

async function enrolmentLanguage(invoiceId: unknown): Promise<string> {
  const invoice = await Invoice.findById(invoiceId).select("enrolment.language").lean<{ enrolment?: { language?: string } } | null>();
  return closeLanguage(invoice?.enrolment?.language);
}

/**
 * The sales CRM that sold the enrolment on the invoice, and the academy it was
 * sold for (as recorded, else from the CRM: the Banglore CRM's are Bangalore) —
 * read when sent, like the language.
 */
async function enrolmentSaleCrmAndAcademy(invoiceId: unknown): Promise<{ crm: EnrolmentCrm | null; academy: Academy }> {
  const invoice = await Invoice.findById(invoiceId)
    .select("enrolment.crm enrolment.academy external.source")
    .lean<{ enrolment?: { crm?: string; academy?: string }; external?: { source?: string } } | null>();
  const crm = enrolmentCrm(invoice?.enrolment?.crm, invoice?.external?.source);
  return { crm, academy: enrolmentAcademy(invoice?.enrolment?.academy, crm) };
}

/**
 * Who closed the enrolment on the invoice: the sales CRM's rep, by their email there, as kept at the close. Read when
 * sent, like the language; none for an enrolment from before the rep's email was kept.
 */
async function enrolmentCloser(invoiceId: unknown, crm: EnrolmentCrm | null): Promise<{ email: string; name: string; crm: string } | null> {
  const invoice = await Invoice.findById(invoiceId)
    .select("enrolment.meetingByEmail enrolment.meetingBy")
    .lean<{ enrolment?: { meetingByEmail?: string; meetingBy?: string } } | null>();
  const email = invoice?.enrolment?.meetingByEmail?.trim().toLowerCase() ?? "";
  return email ? { email, name: invoice?.enrolment?.meetingBy?.trim() ?? "", crm: crm ?? "" } : null;
}

/*
 * One pass at a time in this process, whether the timer or a kick started it:
 * a slow LMS or CS Portal must not let a second pass start on the same
 * rows while one is still sending them. A kick that lands mid-pass asks for
 * one more, so what it was kicked for goes out now, not on the next tick.
 */
let started = false;
let running = false;
let again = false;

/* ── The safety net: approved enrolments that were never queued (2026-12-19) ──
   Queueing happens once, in the background, at the approval — and when that one step fails (IN-00716, 15 Dec) the
   enrolment sits approved with no row here, so nothing above ever sees it. Every few minutes the approvals of the
   last two weeks are checked for one with no row, and it is queued as the approval would have. Not older ones: the
   LMS emails an invitation, and a months-old backlog is scripts/backfill-lms-provisions.ts's to do on purpose. Not
   the last few minutes either, so an approval still queueing its own is left to. */
const SWEEP_EVERY_MS = 5 * 60_000;
const SWEEP_BACK_MS = 14 * 24 * 60 * 60_000;
const SWEEP_SETTLE_MS = 3 * 60_000;
let lastSweep = 0;

export async function queueMissedProvisions(now = Date.now()): Promise<number> {
  if (!lmsConfigured()) return 0;
  const { LMS_SOURCES, queueLmsProvisionOrThrow } = await import("../modules/invoice/invoice.service");
  const approved = await Invoice.find({
    "approval.state": "approved",
    "approval.at": { $gte: new Date(now - SWEEP_BACK_MS), $lte: new Date(now - SWEEP_SETTLE_MS) },
    "external.source": { $in: [...LMS_SOURCES] },
    "enrolment.course": { $exists: true, $ne: "" },
    status: { $ne: "void" },
  }).select("_id").lean<{ _id: unknown }[]>();
  if (!approved.length) return 0;
  const have = new Set(
    (await LmsProvision.find({ invoiceId: { $in: approved.map((i) => i._id) } }).select("invoiceId").lean<{ invoiceId: unknown }[]>())
      .map((p) => String(p.invoiceId)),
  );
  let queued = 0;
  for (const { _id } of approved.filter((i) => !have.has(String(i._id))).slice(0, BATCH)) {
    const doc = await Invoice.findById(_id);
    if (!doc) continue;
    try {
      await queueLmsProvisionOrThrow(String(doc.organizationId), doc as never);
      queued++;
      logger.warn({ invoice: doc.invoiceNumber }, "An approved enrolment had never been queued for the LMS — queued now");
    } catch (err) {
      logger.error({ err, invoice: doc.invoiceNumber }, "An approved enrolment was never queued for the LMS, and still cannot be");
    }
  }
  return queued;
}

async function sweepIfDue(): Promise<void> {
  if (Date.now() - lastSweep < SWEEP_EVERY_MS) return;
  lastSweep = Date.now();
  try {
    await queueMissedProvisions();
  } catch (err) {
    logger.error({ err }, "The sweep for enrolments never queued for the LMS failed");
  }
}

async function runPass(): Promise<void> {
  if (running) {
    again = true;
    return;
  }
  running = true;
  try {
    do {
      again = false;
      await sweepIfDue();
      await drainLmsProvisions();
      await drainLmsExtraCourses();
      await drainLmsAccessUpdates();
      await drainLmsCancellations();
      await drainCommissionStudents();
    } while (again);
  } catch (err) {
    logger.error({ err }, "LMS provisioning pass failed");
  } finally {
    running = false;
  }
}

/**
 * Deliver what was just queued — an approved enrolment, or a payment that
 * opens more of a course — now, in the background, instead of on the next
 * tick. Only in the process that runs the worker (RUN_SCHEDULERS): a second
 * process sending the same rows would be caught by the far side's
 * idempotency, but there is no reason to lean on it, and the worker's own
 * timer picks the row up within the minute. Never awaited, never throws.
 */
export function kickLmsProvisioning(): void {
  if (!started) return;
  setImmediate(() => void runPass());
}

export function startLmsProvisionWorker(): void {
  if (!lmsConfigured()) {
    logger.info("LMS provisioning is not configured — approvals will not create students");
    return;
  }
  logCommissionConfig();
  started = true;
  setTimeout(() => void runPass(), 10_000);
  setInterval(() => void runPass(), EVERY_MS);
  logger.info("LMS provisioning worker started");
}
