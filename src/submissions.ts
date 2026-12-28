// ============================================================
// Submission writes — the ONLY writes this Worker makes to the
// published D1 (PUBLISHED_DB, otherwise read-only; see published.ts).
//
// RSVP responses and public self-registrations are stored as insert-only rows
// in `pages` with RSVP-specific page types:
//
//   rsvp_response      — one row per submit; its parent is the guest
//   rsvp_registration  — one row per signup;  its parent is the event
//
// Ownership contract with worker-cms (its src/publish/README.md):
//   - INSERT only — never UPDATE or DELETE, and never touch rows whose
//     uuids the CMS minted, so a republish can never overwrite a response
//     and a response can never corrupt published content.
//   - ids and uuids come from the table defaults. An id counts only inside this
//     database, so `page_id` is the parent's id here, and `parent_uuid` and the
//     lect name pages by uuid.
//   - both page types must be on the CMS's list of submission types: that is how
//     worker-cms knows the rows, mirrors them into draft, and fires `submission`
//     hooks. (Rows from before that have a negative id.)
// ============================================================

import type { CmsPage } from './cms';
import type { PageRef } from './published';

export const RESPONSE_PAGE_TYPE = 'rsvp_response';
export const REGISTRATION_PAGE_TYPE = 'rsvp_registration';

export interface ResponseSubmission {
  guest: CmsPage;
  event: CmsPage;
  list: CmsPage;
  edmId: PageRef | null;
  status: string;
  plusGuests: number;
  message: string;
  language: string;
  /** Every rsvp-* / meal-* / session-* form field, verbatim. */
  answers: Record<string, string>;
}

export interface RegistrationSubmission {
  event: CmsPage;
  edmId: string;
  fields: {
    name: string;
    firstName: string;
    lastName: string;
    email: string;
    salutation: string;
    organization: string;
    jobTitle: string;
    plusGuests: number;
  };
  language: string;
  answers: Record<string, string>;
}

export async function insertResponse(db: D1Database, submission: ResponseSubmission): Promise<void> {
  const submittedAt = new Date().toISOString();
  await insertSubmission(db, {
    pageType: RESPONSE_PAGE_TYPE,
    name: `${submission.guest.name} — ${submission.status}`,
    slug: `response-${submission.guest.uuid}-${Date.now()}`,
    parent: submission.guest,
    lect: {
      _type: RESPONSE_PAGE_TYPE,
      guest_uuid: submission.guest.uuid,
      event_id: submission.event.uuid,
      list_id: submission.list.uuid,
      edm_id: submission.edmId === null ? '' : String(submission.edmId),
      status: submission.status,
      plus_guests: String(submission.plusGuests),
      message: submission.message,
      language: submission.language,
      submitted_at: submittedAt,
      answers: submission.answers,
    },
  });
}

export async function insertRegistration(db: D1Database, submission: RegistrationSubmission): Promise<void> {
  const submittedAt = new Date().toISOString();
  await insertSubmission(db, {
    pageType: REGISTRATION_PAGE_TYPE,
    name: submission.fields.name,
    slug: `registration-${submission.event.uuid}-${Date.now()}`,
    parent: submission.event,
    lect: {
      _type: REGISTRATION_PAGE_TYPE,
      event_id: submission.event.uuid,
      edm_id: submission.edmId,
      name: submission.fields.name,
      first_name: submission.fields.firstName,
      last_name: submission.fields.lastName,
      email: submission.fields.email,
      salutation: submission.fields.salutation,
      organization: submission.fields.organization,
      job_title: submission.fields.jobTitle,
      plus_guests: String(submission.fields.plusGuests),
      language: submission.language,
      submitted_at: submittedAt,
      answers: submission.answers,
    },
  });
}

interface SubmissionRow {
  pageType: string;
  name: string;
  slug: string;
  parent: CmsPage;
  lect: Record<string, unknown>;
}

async function insertSubmission(db: D1Database, row: SubmissionRow): Promise<void> {
  await db.prepare(
    `INSERT INTO pages (name, slug, weight, page_type, lect, page_id, parent_uuid)
     VALUES (?, ?, 5, ?, ?, ?, ?)`,
  )
    .bind(row.name, row.slug, row.pageType, JSON.stringify(row.lect), row.parent.id, row.parent.uuid)
    .run();
}

/** Lect of the newest rsvp_response row for a guest, or null when none exists. */
export async function latestResponse(db: D1Database, guestId: number): Promise<Record<string, unknown> | null> {
  const row = await db.prepare(
    `SELECT lect FROM pages
     WHERE page_type = ? AND page_id = ?
     ORDER BY created_at DESC, rowid DESC
     LIMIT 1`,
  )
    .bind(RESPONSE_PAGE_TYPE, guestId)
    .first<{ lect: string | null }>();
  if (!row?.lect) return null;
  try {
    const parsed = JSON.parse(row.lect) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Form fields kept verbatim as the submission's answers payload. */
export function collectAnswers(form: FormData): Record<string, string> {
  const answers: Record<string, string> = {};
  for (const [key, value] of form.entries()) {
    if (
      key.startsWith('rsvp-public-')
      || key.startsWith('rsvp-custom-')
      || key.startsWith('rsvp-travel-hotel-')
      || key.startsWith('rsvp-pickup-')
      || key.startsWith('rsvp-plus-one-')
      || key.startsWith('meal-')
      || key.startsWith('session-')
    ) {
      answers[key] = String(value);
    }
  }
  return answers;
}
