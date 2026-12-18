import { Types } from "mongoose";
import { ACADEMY_LABELS, CRM_BONUS_CURRENCY, enrolmentAcademy, enrolmentCrm, inboundEnrolmentLanguage } from "@delta/shared";
import type { Academy, InboundEnrolmentInput, InboundEnrolmentResult, InboundEnrolmentCourse, InboundSalesNote, InboundEnrolmentTeams, StoredReceipt } from "@delta/shared";
import { AppError } from "../../lib/http";
import { logger } from "../../lib/logger";
import { Invoice } from "../invoice/invoice.model";
import { Item } from "../inventory/item.model";
import { User } from "../user/user.model";
import { ensureCrmSalesperson } from "../user/crm-salesperson";
import { Customer } from "../customer/customer.model";
import { findOrCreateCustomer } from "../customer/customer.service";
import { createInvoice, updateInvoice } from "../invoice/invoice.service";
import { notifyApprovers } from "../invoice/approval-notify.service";
import { closeIsForAnother, correctionIsForAnother, emailBelongsToAnother, phoneKnown } from "./client-identity";
import { isDubaiStudent, tagDubaiStudentQuietly, tagIfDubaiStudentQuietly } from "../../lib/dubai-student";

/**
 * Taking an enrolment from another system.
 *
 * The CRM closes a lead and the same enrolment has to exist here, because this
 * is where the money lives — the tax, the payments, the approval. Typing it
 * twice is how the two ended up disagreeing about what a student owes.
 *
 * Everything that is this system's rule stays this system's: the currency, the
 * tax, the invoice number, and whether accounts must approve it. The caller
 * says who bought what and what they paid, and nothing more.
 */

/**
 * Nothing here refuses an enrolment for being incomplete.
 *
 * A sale that cannot be recorded because somebody has not mapped a course, or
 * because a new rep has no account here yet, is a worse outcome than an invoice
 * that needs a moment of tidying. So the gaps are collected and returned, and
 * accounts sees them on the invoice.
 */
function flag(flags: string[], message: string): void {
  if (!flags.includes(message)) flags.push(message);
}

/**
 * The courses on this enrolment, however the caller sent them.
 *
 * Most send one; the schema keeps `course` as the plain, singular shape for
 * them. A caller whose sale genuinely is several at once sends `courses`
 * instead — the schema itself refuses a request carrying both or neither, so
 * by the time anything gets here exactly one of the two is present.
 */
function linesOf(input: InboundEnrolmentInput): InboundEnrolmentCourse[] {
  return input.courses ?? [input.course!];
}

/** Who to bill this against when the CRM's rep is not somebody here. */
async function resolveSalesperson(
  orgId: string,
  input: InboundEnrolmentInput,
  flags: string[],
): Promise<{ _id: Types.ObjectId; name: string }> {
  if (input.salespersonEmail) {
    const user = await User.findOne({
      email: input.salespersonEmail.trim().toLowerCase(),
      "memberships.organizationId": orgId,
      status: "active",
    }).select("name");
    if (user) return { _id: user._id as Types.ObjectId, name: user.name as string };
    // No account here (2026-11-05: a Bangalore close went on the organization's first admin): one is made for them,
    // with no access, so the invoice is theirs — its salesperson, who raised it, their commission.
    try {
      const made = await ensureCrmSalesperson(orgId, input.salespersonEmail, input.salespersonName ?? "");
      if (made) {
        if (made.created || made.joined) {
          logger.info({ organizationId: orgId, userId: String(made._id), created: made.created }, "Gave a CRM salesperson an account for their enrolment");
        }
        return { _id: made._id, name: made.name };
      }
    } catch (err) {
      // Never what stops a sale being recorded: the fallback below, flagged, as before.
      logger.error({ err, organizationId: orgId }, "Could not give a CRM salesperson an account");
    }
    flag(
      flags,
      `${input.salespersonName || input.salespersonEmail} has no account here — reassign this invoice to the right person.`,
    );
  }

  /*
   * The fallback: whoever can approve. Not an invented account — the invoice
   * has to belong to somebody real for the approval queue to reach anybody, and
   * an administrator is who will be sorting the attribution out anyway.
   */
  const { Role } = await import("../role/role.model");
  const roles = await Role.find({
    organizationId: new Types.ObjectId(orgId),
    $or: [{ permissions: "invoice:write" }, { permissions: "*" }],
  }).select("_id");
  const fallback = await User.findOne({
    status: "active",
    memberships: {
      $elemMatch: { organizationId: new Types.ObjectId(orgId), roleId: { $in: roles.map((r) => r._id) } },
    },
  })
    .select("name")
    .sort({ createdAt: 1 });

  if (!fallback) {
    throw new AppError(
      "CONFLICT",
      "This organization has nobody who can be given the invoice. Add a user who can approve invoices.",
    );
  }
  return { _id: fallback._id as Types.ObjectId, name: fallback.name as string };
}

/**
 * The LMS courses a line says it opens, in order: the list when the caller
 * sent one (a bundle), its single slug otherwise, none when it named none.
 */
function declaredLmsCourses(course: InboundEnrolmentCourse): string[] {
  const many = (course.lmsCourseSlugs ?? []).map((s) => s.trim()).filter(Boolean);
  if (many.length) return [...new Set(many)];
  const one = course.lmsCourseSlug?.trim();
  return one ? [one] : [];
}

/** Each course sold, with the LMS courses it opens — kept on the enrolment for the approval to fall back to. */
function enrolmentCourses(lines: InboundEnrolmentCourse[]) {
  return lines.map((line) => ({ name: line.name, lmsCourseSlugs: declaredLmsCourses(line) }));
}

/**
 * The catalogue item behind the course, where the caller has mapped one.
 *
 * A course that has not been mapped still enrols; the line simply carries the
 * name and the price the caller sent. The alternative — refusing until somebody
 * finishes the mapping — stops a sale for a piece of housekeeping.
 */
async function resolveItem(
  orgId: string,
  course: InboundEnrolmentCourse,
  flags: string[],
): Promise<string | undefined> {
  if (!course.itemId) {
    flag(flags, `"${course.name}" is not mapped to a catalogue item.`);
    return undefined;
  }
  const item = await Item.findOne({
    _id: new Types.ObjectId(course.itemId),
    organizationId: new Types.ObjectId(orgId),
  }).select("_id");
  if (!item) {
    flag(flags, `The catalogue item sent for "${course.name}" does not exist here.`);
    return undefined;
  }
  return String(item._id);
}

/**
 * The tax this organization charges on a sale.
 *
 * Resolved here rather than taken from the caller. The CRM has no idea what VAT
 * applies and should not: an enrolment arriving from it must be taxed exactly
 * as one typed into the enrolment form, or the same course bills two different
 * totals depending on which screen it came through.
 */
async function defaultSalesTaxes(orgId: string): Promise<{ code: string; rate: number }[]> {
  const { Organization } = await import("../organization/organization.model");
  const org = await Organization.findById(orgId).select("taxRates").lean();
  const rates = ((org as Record<string, unknown> | null)?.taxRates ?? []) as {
    code: string;
    rate: number;
    isDefault?: boolean;
    appliesTo?: string;
  }[];
  return rates
    .filter((r) => r.isDefault && r.appliesTo !== "purchases")
    .map((r) => ({ code: r.code, rate: r.rate }));
}

export async function intakeEnrolment(
  orgId: string,
  input: InboundEnrolmentInput,
): Promise<InboundEnrolmentResult> {
  /*
   * Already done?
   *
   * Checked before anything is created, because the case this exists for is a
   * caller that timed out and retried — the invoice was made, the answer was
   * lost. Billing that client again is the one outcome worth real care.
   */
  const existing = await Invoice.findOne({
    organizationId: new Types.ObjectId(orgId),
    "external.source": input.source,
    "external.externalId": input.externalId,
  }).select("invoiceNumber customerId external approval status enrolment.movedTo");
  if (existing) {
    /*
     * Moved back (2026-10-26): this organization's invoice moved to the other academy earlier and was voided, and the
     * enrolment is now corrected for this academy again. The same invoice comes back — its number, its client —
     * corrected and in front of an approver, and the other academy's sent-back one is voided in its turn.
     */
    const movedTo = existing.get("enrolment.movedTo") as { invoiceId?: Types.ObjectId; fromStatus?: string } | undefined;
    if (movedTo?.invoiceId) {
      const other = await Invoice.findById(movedTo.invoiceId).select("invoiceNumber organizationId status approval payments enrolment.academy");
      if (other && other.status !== "void") refuseUnlessMovable(other);
      await Invoice.updateOne({ _id: existing._id }, { $set: { status: movedTo.fromStatus || "draft" }, $unset: { "enrolment.movedTo": "" } });
      const result = await resubmitReturned(orgId, String(existing._id), input, String(existing.customerId));
      if (other && other.status !== "void") await moveOut(other, orgId, { id: String(existing._id), number: String(existing.invoiceNumber) }, intakeAcademy(input));
      return result;
    }
    /*
     * One exception to "already here, nothing to do": an invoice somebody sent
     * back.
     *
     * Sending it back asks the person who raised it to correct something, and
     * for a CRM enrolment that person is in the CRM — so the correction arrives
     * the only way anything arrives from there, as this same call with the same
     * externalId. Treated as a duplicate it would answer "yes, that exists"
     * and change nothing, and the CRM would have no way to tell that from
     * success. The counsellor would fix the fee, press send, be told it went,
     * and the approver would see the old figure for ever.
     *
     * So a returned invoice is updated from what has just been sent and put
     * back in front of an approver. The key still protects what it was built to
     * protect: this is the same invoice and the same number, corrected — never
     * a second one, and never a second bill.
     *
     * Any other state is left exactly alone. An approved or paid invoice is not
     * something a resend may quietly rewrite.
     */
    const state = (existing as unknown as { approval?: { state?: string } }).approval?.state;
    if (state === "returned") {
      return await resubmitReturned(orgId, String(existing._id), input, String(existing.customerId));
    }

    // A resend of an enrolment already here changes nothing — but its sales
    // note, when it carries one that differs, is kept up to date.
    if (input.salesNote !== undefined) {
      await Invoice.updateOne(
        { _id: existing._id, "enrolment.salesNote": { $ne: input.salesNote.trim() } },
        { $set: salesNoteSet(input.salesNote) },
      );
    }

    return {
      invoiceId: String(existing._id),
      invoiceNumber: existing.invoiceNumber as string,
      customerId: String(existing.customerId),
      duplicate: true,
      flags: flagsFor(existing),
    };
  }

  /*
   * Moved to the other academy while sent back (the user, 2026-10-26: "when it is sent back we can change the
   * location when correcting it"). The academy decides the organization — Dubai's books or Bangalore's — so the
   * corrected enrolment arrives here, in the other one, under the same source and id. It is made here as a new
   * enrolment with this organization's number, and the sent-back invoice in the other is voided, saying where it
   * went. Only while it is sent back: anything else in the other organization's books stays where it is.
   */
  const elsewhere = await Invoice.findOne({
    organizationId: { $ne: new Types.ObjectId(orgId) },
    "external.source": input.source,
    "external.externalId": input.externalId,
    status: { $ne: "void" },
  }).select("invoiceNumber organizationId status approval payments enrolment.academy");
  if (elsewhere) refuseUnlessMovable(elsewhere);

  const flags: string[] = [];
  const salesperson = await resolveSalesperson(orgId, input, flags);
  const lines = linesOf(input);
  const itemIds = await Promise.all(lines.map((line) => resolveItem(orgId, line, flags)));

  /*
   * Teach each mapped item its LMS course, once.
   *
   * The approval reads the mapping off the item, and somebody has to put it
   * there. A caller that already knows which course this is can save them the
   * job — but only for an item that has no mapping yet: finance's own answer
   * wins, because whoever set it there did so deliberately and a sales system
   * should not be able to move where an approved enrolment sends students.
   */
  for (let i = 0; i < lines.length; i++) {
    const itemId = itemIds[i];
    const slugs = declaredLmsCourses(lines[i]!);
    if (!itemId || !slugs.length) continue;
    const { Item } = await import("../inventory/item.model");
    await Item.updateOne(
      {
        _id: new Types.ObjectId(itemId),
        organizationId: orgId,
        $and: [
          { $or: [{ lmsCourseSlug: "" }, { lmsCourseSlug: { $exists: false } }] },
          { $or: [{ lmsCourseSlugs: { $size: 0 } }, { lmsCourseSlugs: { $exists: false } }] },
        ],
      },
      // Every course it opens — a bundle's too — with the first where a single one is read.
      { $set: { lmsCourseSlug: slugs[0], lmsCourseSlugs: slugs } },
    ).catch(() => {});
  }

  // Found or made, and never overwritten — a student enrolling on a second
  // course is the ordinary case, not a duplicate.
  const { customer, existed } = await findOrCreateCustomer(orgId, {
    name: input.customer.name,
    email: input.customer.email,
    phone: input.customer.phone,
  } as never);
  // Unless the email already belongs to somebody else: filed under them all the
  // same (the email is the client here), and flagged (client-identity).
  if (existed && closeIsForAnother(customer, input.customer)) {
    flag(flags, emailBelongsToAnother(customer, input.customer.name));
  }

  const enrolledOn = input.enrolledOn?.slice(0, 10) || new Date().toISOString().slice(0, 10);
  const taxes = await defaultSalesTaxes(orgId);

  /*
   * Created through the ordinary path, not by writing a document.
   *
   * That is what gives it the organization's tax, its numbering, its currency
   * and — because the caller is not a person who can see the whole ledger —
   * an approval state of pending. A CRM enrolment reaches accounts exactly as a
   * counsellor-typed one does.
   */
  const invoice = await createInvoice(
    orgId,
    {
      customerId: customer.id,
      salespersonId: String(salesperson._id),
      issueDate: enrolledOn,
      dueDate: enrolledOn,
      reference: `${input.source}:${input.externalId}`,
      notes: input.notes ?? "",
      /*
       * The fee the CRM sends is what the client agreed to pay, the same as
       * the figure a counsellor types into the enrolment form — so the tax
       * comes out of it rather than on top. Adding it here instead would bill
       * the same course two different totals depending on which screen the
       * enrolment came through, which is the thing `defaultSalesTaxes` exists
       * to prevent.
       */
      taxInclusive: true,
      /*
       * One line per course. A caller with a single course sends one line, the
       * same as ever; a caller whose sale is several courses bills them on one
       * invoice rather than scattering the sale across several documents an
       * approver would have to find and reconcile separately.
       */
      lineItems: lines.map((line, i) => ({
        description: line.name,
        quantity: 1,
        unitPriceMinor: line.amountMinor,
        taxes,
        ...(itemIds[i] ? { itemId: itemIds[i] } : {}),
        // The CRM's own code for the course, where it keeps one. Left off
        // when it does not, so the mapped item's code or the organization's
        // default decides instead.
        ...(line.hsnSac?.trim() ? { hsnSac: line.hsnSac.trim() } : {}),
      })),
      enrolment: {
        /*
         * The first course, not the whole list.
         *
         * This block is what a notification quotes and what a report groups
         * by — a summary, not the bill. The bill is the line items above,
         * which already carry every course in full, and `courses` below is
         * what the approval opens in the LMS: every one of them.
         */
        course: lines[0]!.name,
        modeOfStudy: input.modeOfStudy,
        /*
         * Not flagged: a flag on every single record from one caller is noise,
         * rather than something anybody can act on. The approval panel shows
         * the value, so it says plainly that nobody chose one.
         */
        language: inboundEnrolmentLanguage(input.language),
        ...(input.mt5Login ? { mt5Login: input.mt5Login } : {}),
        meetingBy: input.salespersonName ?? "",
        // Who closed it, by their email in the CRM — kept even when nobody here has it.
        ...(input.salespersonEmail?.trim() ? { meetingByEmail: input.salespersonEmail.trim().toLowerCase() } : {}),
        // Recorded whether or not a catalogue item was resolved — the case
        // this exists for is the one where none was.
        lmsCourseSlug: declaredLmsCourses(lines[0]!)[0] ?? "",
        courses: enrolmentCourses(lines),
        declaredPaidMinor: input.declaredPaidMinor,
        declaredPaymentMethod: input.declaredPaymentMethod,
        ...declaredBonusAndBalance(input),
        // Which sales CRM sold it, as it said — not guessed from the source,
        // which two CRMs share. Read through enrolmentCrm for the fallback.
        ...(input.crm ? { crm: input.crm } : {}),
        // The CRM team, as the close said (2026-11-30).
        ...(input.team ? { team: input.team } : {}),
        // The academy it was sold for — always recorded, worked out from the
        // CRM where the close did not say (the Banglore CRM's are Bangalore).
        academy: intakeAcademy(input),
      },
    } as never,
    // Scoped, so createInvoice treats it the way it treats a counsellor: the
    // enrolment starts pending and cannot go to the client unapproved.
    { all: false, userId: String(salesperson._id) },
  );

  await Invoice.updateOne(
    { _id: new Types.ObjectId(invoice.id) },
    {
      $set: {
        external: { source: input.source, externalId: input.externalId, flags },
        // The receipts the counsellor took at the close — one per payment when
        // the client paid in more than one way — recorded as ordinary
        // attachments so they appear where an approver already looks for one:
        // beside the invoice they are deciding about, rather than in whatever
        // system they were collected in.
        ...(receiptsOf(input).length ? { attachments: receiptsOf(input).map(asAttachment) } : {}),
        // Each payment on its own, set here rather than through createInvoice,
        // which takes the enrolment block a counsellor types and no more.
        ...(input.payments ? { "enrolment.declaredPayments": input.payments } : {}),
        // The sales person's note, kept apart from the invoice's printed notes.
        ...salesNoteSet(input.salesNote),
      },
    },
  );

  if (elsewhere) await moveOut(elsewhere, orgId, { id: invoice.id, number: invoice.invoiceNumber }, intakeAcademy(input));

  // Sold by the Sales CRM, Draw or Remote for the Bangalore academy: DUBAI-STUD (2026-11-20), on the invoice and client.
  await tagIfDubaiStudentQuietly(orgId, invoice.id);

  logger.info(
    { orgId, source: input.source, externalId: input.externalId, invoice: invoice.invoiceNumber, flags },
    "Enrolment taken from an external system",
  );

  return {
    invoiceId: invoice.id,
    invoiceNumber: invoice.invoiceNumber,
    customerId: customer.id,
    duplicate: false,
    flags,
  };
}

/**
 * The bonus and the balance as the caller sent them, for the enrolment block.
 *
 * Only what was sent: a caller from before these were asked sends neither, and
 * an enrolment that says nothing is different from one that says "no bonus".
 * Where the balance is missing the screens work it out from the fee and the
 * declared payment, as they always have.
 *
 * The bonus's currency as sent; a sales CRM that sends none — a close queued
 * before the CRMs said "USD", resent from its stored snapshot — means USD
 * (the user, 2026-10-12), so it is recorded as USD rather than left to fall
 * back to the invoice's currency. `storedCrm`: the CRM the invoice already
 * has, for a resend that does not repeat it.
 */
/**
 * The sales note as $set paths, for a caller that sent one ("" clears it);
 * nothing for a caller that did not, so an older CRM leaves the note alone.
 */
function salesNoteSet(salesNote: string | undefined): Record<string, unknown> {
  if (salesNote === undefined) return {};
  const note = salesNote.trim();
  return { "enrolment.salesNote": note, "enrolment.salesNoteUpdatedAt": new Date() };
}

/**
 * A sales note changed in the CRM after its enrolment was sent (the owner,
 * 2026-10-17: every save reaches finance). Only the note: the approval, the
 * bill and everything else stay as they are, whatever state the invoice is in.
 * Null when this organization has no enrolment by that source and id.
 */
/**
 * The teams of enrolments already here (2026-11-30): a CRM filling in what it did not say before. Only the team is
 * set; an enrolment this organization does not have is counted as not found.
 */
export async function updateEnrolmentTeams(orgId: string, input: InboundEnrolmentTeams): Promise<{ updated: number; unchanged: number; notFound: number }> {
  let updated = 0, unchanged = 0, notFound = 0;
  for (const item of input.items) {
    const which = { organizationId: new Types.ObjectId(orgId), "external.source": input.source, "external.externalId": item.externalId, enrolment: { $exists: true } };
    const r = await Invoice.updateMany({ ...which, "enrolment.team": { $ne: item.team } }, { $set: { "enrolment.team": item.team } });
    if (r.matchedCount) updated++;
    else if (await Invoice.countDocuments(which)) unchanged++;
    else notFound++;
  }
  logger.info({ orgId, source: input.source, updated, unchanged, notFound }, "Enrolment teams filled in from the CRM");
  return { updated, unchanged, notFound };
}

export async function updateSalesNote(
  orgId: string,
  input: InboundSalesNote,
): Promise<{ invoiceId: string; invoiceNumber: string } | null> {
  const doc = await Invoice.findOneAndUpdate(
    {
      organizationId: new Types.ObjectId(orgId),
      "external.source": input.source,
      "external.externalId": input.externalId,
      enrolment: { $exists: true },
    },
    { $set: salesNoteSet(input.salesNote) },
    { new: true, projection: { invoiceNumber: 1 } },
  );
  if (!doc) return null;
  logger.info({ orgId, source: input.source, externalId: input.externalId, invoice: doc.invoiceNumber }, "Sales note updated from the CRM");
  return { invoiceId: String(doc._id), invoiceNumber: doc.invoiceNumber };
}

function declaredBonusAndBalance(input: InboundEnrolmentInput, storedCrm?: string): { bonus?: { given: boolean; amountMinor: number; currency?: string }; declaredBalanceMinor?: number } {
  const currency = input.bonus?.currency || (enrolmentCrm(input.crm ?? storedCrm, input.source) ? CRM_BONUS_CURRENCY : undefined);
  return {
    ...(input.bonus ? { bonus: { given: input.bonus.given, amountMinor: input.bonus.amountMinor, ...(currency ? { currency } : {}) } } : {}),
    ...(input.balanceMinor !== undefined ? { declaredBalanceMinor: input.balanceMinor } : {}),
  };
}

/**
 * The academy an arriving enrolment is for: what the close said, else — from a
 * CRM from before it was asked — Bangalore for the Banglore CRM, Dubai for the
 * rest. `storedCrm` is the CRM the invoice already has, for a resend that does
 * not repeat it.
 */
function intakeAcademy(input: InboundEnrolmentInput, storedCrm?: string): Academy {
  return enrolmentAcademy(input.academy, enrolmentCrm(input.crm ?? storedCrm, input.source));
}

/** Every receipt the caller sent — the enrolment's own and each payment's — once each. */
function receiptsOf(input: InboundEnrolmentInput): StoredReceipt[] {
  const all = [input.receipt, ...(input.payments ?? []).map((p) => p.receipt)].filter((r): r is StoredReceipt => Boolean(r));
  return all.filter((r, i) => all.findIndex((o) => o.key === r.key) === i);
}

function asAttachment(r: StoredReceipt) {
  return { name: r.name, url: r.url, key: r.key, size: r.size, mimeType: r.mimeType, uploadedAt: new Date() };
}

/** Whatever finance flagged about this enrolment last time, defaulted. */
function flagsFor(doc: unknown): string[] {
  return (doc as { external?: { flags?: string[] } }).external?.flags ?? [];
}

/**
 * The client as a correction sends them (the user, 2026-10-05: a sent-back
 * enrolment corrected in the CRM corrects the client here too — email, name
 * and phone).
 *
 * The email says who the client is, as it does at intake. A different one
 * moves the invoice to that client — found, or made with the name and phone
 * sent — because the sale was filed under the wrong person; a client already
 * known here under that email keeps their own details, as at intake (and is
 * flagged when the name and phone sent are somebody else's, as at intake).
 *
 * The same email has its name and phone brought up to what was sent — the
 * correction is somebody saying the spelling was wrong — but only when it is
 * the same person (the user, 2026-10-10): the same phone, or, with a phone not
 * known, the same name. Another number means the close is for somebody else
 * sharing the email, and writing their name over this client's would rename
 * the client every other invoice under this email is filed under; so this
 * client is kept as they are and the invoice is flagged instead. A number that
 * is not a number is never written over one that is.
 *
 * Returns the client the invoice is for now; flags go into `flags`.
 */
async function correctedCustomer(
  orgId: string,
  currentId: string,
  sent: InboundEnrolmentInput["customer"],
  flags: string[],
): Promise<string> {
  const email = sent.email.trim().toLowerCase();
  const current = Types.ObjectId.isValid(currentId)
    ? await Customer.findOne({ _id: new Types.ObjectId(currentId), organizationId: new Types.ObjectId(orgId) })
    : null;
  if (!current || current.email !== email) {
    const { customer, existed } = await findOrCreateCustomer(orgId, { name: sent.name, email, phone: sent.phone } as never);
    if (existed && closeIsForAnother(customer, sent)) flag(flags, emailBelongsToAnother(customer, sent.name));
    return customer.id;
  }
  if (correctionIsForAnother(current, sent)) {
    flag(flags, emailBelongsToAnother({ name: current.name, customerCode: current.customerCode }, sent.name));
    return String(current._id);
  }
  const name = sent.name.trim();
  const phone = phoneKnown(sent.phone) || !phoneKnown(current.phone) ? sent.phone.trim() : current.phone;
  if (name && phone && (current.name !== name || current.phone !== phone)) {
    current.name = name;
    current.phone = phone;
    await current.save();
  }
  return String(current._id);
}

/**
 * A corrected enrolment, put back in front of an approver.
 *
 * The same invoice, the same number — the client, the figures and the courses
 * replaced by what the CRM has just sent and the approval returned to pending,
 * so it reappears in the queue the approver already watches rather than
 * somewhere new.
 *
 * Scoped `all`, unlike the create path. An update is checked against who owns
 * the record, and the point of a correction may be that the enrolment was
 * attributed to the wrong person in the first place — a resubmit that could not
 * fix the salesperson would leave the one mistake nobody could correct.
 */
async function resubmitReturned(
  orgId: string,
  invoiceId: string,
  input: InboundEnrolmentInput,
  customerIdBefore: string,
): Promise<InboundEnrolmentResult> {
  const flags: string[] = [];
  // DUBAI-STUD as it is before the correction: kept through it, never added or taken off by it (2026-11-20).
  const wasDubaiStudent = await isDubaiStudent(invoiceId);
  const salesperson = await resolveSalesperson(orgId, input, flags);
  // The client as corrected; the invoice is put in their name below.
  const customerId = await correctedCustomer(orgId, customerIdBefore, input.customer, flags);
  const lines = linesOf(input);
  const itemIds = await Promise.all(lines.map((line) => resolveItem(orgId, line, flags)));
  const taxes = await defaultSalesTaxes(orgId);
  const enrolledOn = input.enrolledOn?.slice(0, 10) || new Date().toISOString().slice(0, 10);

  const updated = await updateInvoice(
    orgId,
    invoiceId,
    {
      customerId,
      salespersonId: String(salesperson._id),
      issueDate: enrolledOn,
      dueDate: enrolledOn,
      notes: input.notes ?? "",
      taxInclusive: true,
      lineItems: lines.map((line, i) => ({
        description: line.name,
        quantity: 1,
        unitPriceMinor: line.amountMinor,
        taxes,
        ...(itemIds[i] ? { itemId: itemIds[i] } : {}),
        ...(line.hsnSac?.trim() ? { hsnSac: line.hsnSac.trim() } : {}),
      })),
      enrolment: {
        course: lines[0]!.name,
        modeOfStudy: input.modeOfStudy,
        language: inboundEnrolmentLanguage(input.language),
        ...(input.mt5Login ? { mt5Login: input.mt5Login } : {}),
        meetingBy: input.salespersonName ?? "",
        // Recorded whether or not a catalogue item was resolved — the case
        // this exists for is the one where none was.
        lmsCourseSlug: declaredLmsCourses(lines[0]!)[0] ?? "",
        courses: enrolmentCourses(lines),
        declaredPaidMinor: input.declaredPaidMinor,
        declaredPaymentMethod: input.declaredPaymentMethod,
      },
    } as never,
    { all: true },
  );

  /*
   * Straight to the model for the approval block. resubmitInvoice is the path a
   * person takes and it insists the invoice is theirs, which is true of a
   * counsellor in this system and never true of a signed call from another one.
   * The transition is the same and the reason it is allowed is the same: only
   * from returned, and only back to pending.
   */
  const doc = await Invoice.findOne({
    _id: new Types.ObjectId(invoiceId),
    organizationId: new Types.ObjectId(orgId),
  });
  if (doc) {
    doc.set("approval.state", "pending");
    doc.set("approval.submittedAt", new Date());
    doc.set("approval.returnedReason", "");
    doc.set("external.flags", flags);
    // The courses as corrected, so the approval opens what was resent, not
    // what was first sent. (updateInvoice leaves the enrolment block alone.)
    if (doc.get("enrolment")) {
      // The course and language as corrected — a sale moved to another course,
      // or taught in another language, says so where the approval reads it.
      doc.set("enrolment.course", lines[0]!.name);
      doc.set("enrolment.language", inboundEnrolmentLanguage(input.language));
      if (input.mt5Login !== undefined) doc.set("enrolment.mt5Login", input.mt5Login || undefined);
      doc.set("enrolment.lmsCourseSlug", declaredLmsCourses(lines[0]!)[0] ?? "");
      doc.set("enrolment.courses", enrolmentCourses(lines));
      // Who closed it, as resent — a correction may be to the person.
      if (input.salespersonEmail?.trim()) {
        doc.set("enrolment.meetingByEmail", input.salespersonEmail.trim().toLowerCase());
        doc.set("enrolment.meetingBy", input.salespersonName ?? "");
      }
      /*
       * And the money as corrected. Sending an enrolment back is how the CRM's
       * edits after the close reach finance at all — a fee, a payment or a
       * bonus fixed there is fixed here only by this — so the approver must see
       * the figures that were resent, not the ones they sent back. A caller
       * that says nothing about a bonus leaves the recorded one alone.
       */
      doc.set("enrolment.declaredPaidMinor", input.declaredPaidMinor);
      doc.set("enrolment.declaredPaymentMethod", input.declaredPaymentMethod);
      // Each payment as resent — none from a caller that sends only the total,
      // whose earlier list would no longer add up to it.
      doc.set("enrolment.declaredPayments", input.payments ?? undefined);
      const { bonus, declaredBalanceMinor } = declaredBonusAndBalance(input, doc.get("enrolment.crm") as string | undefined);
      if (bonus) doc.set("enrolment.bonus", bonus);
      if (declaredBalanceMinor !== undefined) doc.set("enrolment.declaredBalanceMinor", declaredBalanceMinor);
      // A CRM that says which it is says so again; one that does not leaves it.
      if (input.crm) doc.set("enrolment.crm", input.crm);
      if (input.team) doc.set("enrolment.team", input.team);
      // The sales note as resent; a caller that sends none leaves the one there.
      for (const [path, value] of Object.entries(salesNoteSet(input.salesNote))) doc.set(path, value);
      /*
       * The academy is fixed per close (the user, 2026-10-10): the CRM sends a
       * correction to the organisation the close went to, and shows the academy
       * read-only. So the one recorded stays whatever is resent; an enrolment
       * from before academies were kept is given the one this close carries.
       */
      const storedAcademy = doc.get("enrolment.academy") as Academy | undefined;
      const resentAcademy = intakeAcademy(input, doc.get("enrolment.crm") as string | undefined);
      if (!storedAcademy) doc.set("enrolment.academy", resentAcademy);
      else if (input.academy && input.academy !== storedAcademy) {
        logger.warn(
          { orgId, source: input.source, externalId: input.externalId, stored: storedAcademy, sent: input.academy },
          "Corrected enrolment named another academy — the close's academy is kept",
        );
      }
    }
    // A receipt the correction brought — a payment added or its proof replaced —
    // goes beside the ones already there.
    const attachments = ((doc.get("attachments") as { key?: string }[] | undefined) ?? []);
    const added = receiptsOf(input).filter((r) => !attachments.some((a) => a.key === r.key));
    if (added.length) doc.set("attachments", [...attachments, ...added.map(asAttachment)]);
    await doc.save();
    void notifyApprovers(doc as never);
  }

  // DUBAI-STUD kept through the correction — on the invoice, and on the client it is now in the name of.
  if (wasDubaiStudent) await tagDubaiStudentQuietly(orgId, invoiceId, String(updated.customerId ?? customerId ?? ""));

  logger.info(
    { orgId, source: input.source, externalId: input.externalId, invoice: updated.invoiceNumber, flags },
    "Returned enrolment corrected and resubmitted",
  );

  return {
    invoiceId: updated.id,
    invoiceNumber: updated.invoiceNumber,
    customerId: String(updated.customerId ?? ""),
    duplicate: false,
    // What the invoice is flagged with now — the CRM keeps this answer, so a
    // flag the correction put right (another email given) must not come back.
    flags,
  };
}

/** An enrolment in the other academy's books may move only while it is sent back, and with nothing paid on it there. */
function refuseUnlessMovable(other: { invoiceNumber?: unknown; approval?: unknown; payments?: unknown; get(path: string): unknown }): void {
  const academy = ACADEMY_LABELS[(other.get("enrolment.academy") as Academy | undefined) ?? "dubai"] ?? "other";
  if ((other as { approval?: { state?: string } }).approval?.state !== "returned") {
    throw new AppError("CONFLICT", `This enrolment is already ${String(other.invoiceNumber)} in the ${academy} academy's books — it can move academy only while it is sent back`);
  }
  if (((other.payments as unknown[]) ?? []).length) {
    throw new AppError("CONFLICT", `${String(other.invoiceNumber)} in the ${academy} academy's books has payments recorded — remove them there before it moves academy`);
  }
}

/**
 * The sent-back invoice left behind when its enrolment moved to the other academy (2026-10-26): voided, saying where
 * it went — the organization, the invoice and its number — and its status kept, should it ever move back.
 */
async function moveOut(other: any, toOrgId: string, to: { id: string; number: string }, academy: Academy): Promise<void> {
  const label = ACADEMY_LABELS[academy] ?? academy;
  const reason = String(other.approval?.returnedReason ?? "").replace(/ — moved to the .* academy as .*$/, "");
  const moved = await Invoice.updateOne(
    { _id: other._id, "approval.state": "returned", status: { $ne: "void" } },
    {
      $set: {
        status: "void",
        "enrolment.movedTo": { organizationId: new Types.ObjectId(toOrgId), invoiceId: new Types.ObjectId(to.id), invoiceNumber: to.number, academy, at: new Date(), fromStatus: String(other.status ?? "draft") },
        "approval.returnedReason": `${reason ? `${reason} — ` : ""}moved to the ${label} academy as ${to.number}`,
      },
    },
  );
  logger.info({ from: other.invoiceNumber, fromOrg: String(other.organizationId), to: to.number, toOrgId, voided: moved.modifiedCount === 1 },
    "Sent-back enrolment moved to the other academy");
}
