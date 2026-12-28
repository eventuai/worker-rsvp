// ============================================================
// Published-content reader (worker-web pattern).
//
// The public RSVP form reads the SAME D1 database the CMS publishes to
// (`cms-published` → `pages`), bound here as PUBLISHED_DB. This module
// only ever issues parameterized SELECTs; the schema is owned and migrated by
// worker-cms. The binding's only writes live in src/submissions.ts —
// insert-only rsvp_response / rsvp_registration rows with negative ids, per
// the generic live-only submission contract in worker-cms src/publish/README.md. Draft pages
// (and the Plugin API) are never touched on the public GET path: a page that
// is not published is simply not visible.
// ============================================================

import type { CmsPage } from './cms';

export interface PublishedEnv {
  PUBLISHED_DB?: D1Database;
}

interface LivePageRow {
  id: number;
  uuid: string;
  created_at: string;
  updated_at: string;
  name: string;
  slug: string;
  weight: number;
  start: string | null;
  end: string | null;
  timezone: string | null;
  page_type: string | null;
  lect: string | null;
  page_id: number | null;
}

const PAGE_COLUMNS =
  'id, uuid, created_at, updated_at, name, slug, weight, start, end, timezone, page_type, lect, page_id';

/** How a link or a pointer names a page: by its uuid, or by its id in links and
 *  content made before uuids. The CMS protocol calls ids internal; read both. */
export type PageRef = number | string;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function pageRef(value: unknown): PageRef | null {
  if (typeof value === 'string' && UUID.test(value)) return value;
  const id = typeof value === 'number' ? value : Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** Whether a pointer value names this page, in either form. */
export function refersTo(value: string, page: CmsPage): boolean {
  return value !== '' && (value === String(page.id) || value === page.uuid);
}

/** One published page by id or uuid, mapped to the CmsPage shape the lect helpers read. */
export async function getPublishedPage(db: D1Database, ref: PageRef): Promise<CmsPage | null> {
  const row = await db
    .prepare(`SELECT ${PAGE_COLUMNS} FROM pages WHERE ${typeof ref === 'number' ? 'id' : 'uuid'} = ? LIMIT 1`)
    .bind(ref)
    .first<LivePageRow>();
  return row ? rowToPage(row) : null;
}

/** One published page by type + slug, used by public slug routes. */
export async function getPublishedPageBySlug(db: D1Database, pageType: string, slug: string): Promise<CmsPage | null> {
  const row = await db
    .prepare(`SELECT ${PAGE_COLUMNS} FROM pages WHERE page_type = ? AND slug = ? LIMIT 1`)
    .bind(pageType, slug)
    .first<LivePageRow>();
  return row ? rowToPage(row) : null;
}

/** Published pages by type for public listing pages. */
export async function getPublishedPagesByType(db: D1Database, pageType: string): Promise<CmsPage[]> {
  const { results } = await db
    .prepare(`SELECT ${PAGE_COLUMNS} FROM pages WHERE page_type = ? ORDER BY weight ASC, name COLLATE NOCASE ASC`)
    .bind(pageType)
    .all<LivePageRow>();
  return results.map(rowToPage);
}

/** Several published pages by id or uuid in one query. Missing ones are absent from the map. */
export async function getPublishedPages(db: D1Database, refs: PageRef[]): Promise<Map<PageRef, CmsPage>> {
  const unique = [...new Set(refs)];
  const pages = new Map<PageRef, CmsPage>();
  if (!unique.length) return pages;
  const ids = unique.filter((ref) => typeof ref === 'number');
  const uuids = unique.filter((ref) => typeof ref === 'string');
  const marks = (list: PageRef[]): string => list.map(() => '?').join(', ');
  const { results } = await db
    .prepare(`SELECT ${PAGE_COLUMNS} FROM pages WHERE id IN (${marks(ids)}) OR uuid IN (${marks(uuids)})`)
    .bind(...ids, ...uuids)
    .all<LivePageRow>();
  for (const row of results) {
    const page = rowToPage(row);
    pages.set(page.id, page);
    pages.set(page.uuid, page);
  }
  return pages;
}

function rowToPage(row: LivePageRow): CmsPage {
  return {
    id: row.id,
    uuid: row.uuid,
    page_type: row.page_type,
    name: row.name,
    slug: row.slug,
    weight: row.weight,
    start: row.start,
    end: row.end,
    timezone: row.timezone,
    page_id: row.page_id,
    created_at: row.created_at,
    updated_at: row.updated_at,
    lect: parseLect(row.lect),
  };
}

function parseLect(value: string | null): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}
