// ============================================================
// Public RSVP form — EDM-block-driven, multilingual, published-data-only.
//
// Drives the Worker directly with a fake PUBLISHED_DB (the published D1's
// `pages`) and a global fetch stub standing in for the Plugin API. GET
// requests must be satisfied ENTIRELY from the published DB; only the POST
// submit may call the CMS (interim draft update, authenticated as the events
// plugin).
// ============================================================

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { qrSvg } from '../src/qr';
import { signPayload } from '../src/crypto';
import worker from '../src/index';

interface Env {
  CMS_URL?: string;
  EVENTS_SIGN_KEY?: string;
  EVENTS_PLUGIN_SECRET?: string;
  CHECKIN_BASE_URL?: string;
  PUBLISHED_DB?: D1Database;
  MEDIA_BUCKET?: R2Bucket;
  VIEWS: Fetcher;
}

const site = worker as { fetch(request: Request, env: Env): Promise<Response> };

function views(): Fetcher {
  return {
    async fetch(input: RequestInfo | URL): Promise<Response> {
      const url = typeof input === 'string' ? new URL(input) : input instanceof URL ? input : new URL(input.url);
      try {
        return new Response(await readFile(fileURLToPath(new URL(`../views${url.pathname}`, import.meta.url).href), 'utf8'));
      } catch {
        return new Response('not found', { status: 404 });
      }
    },
  } as Fetcher;
}

interface SeedPage {
  id: number;
  uuid?: string;
  page_type: string;
  name?: string;
  slug?: string;
  page_id?: number | null;
  created_at?: string;
  updated_at?: string;
  lect?: Record<string, unknown>;
}

/** A pages INSERT recorded by the fake DB, decoded from src/submissions.ts bind order. */
interface RecordedInsert {
  name: string;
  slug: string;
  page_type: string;
  lect: Record<string, unknown>;
  page_id: number | null;
  parent_uuid: string;
}

type FakePublishedDb = D1Database & { inserts: RecordedInsert[] };

/**
 * Fake published D1: answers the parameterized SELECTs in src/published.ts,
 * records the insert-only submission writes from src/submissions.ts, and
 * serves them back to the latest-response lookup.
 */
function publishedDb(pages: SeedPage[]): FakePublishedDb {
  const rows = pages.map(({ lect, ...page }) => ({
    uuid: `uuid-${page.id}`,
    created_at: '2026-01-01',
    updated_at: '2026-01-01',
    name: '',
    slug: `page-${page.id}`,
    weight: 0,
    start: null,
    end: null,
    timezone: null,
    page_id: null,
    ...page,
    lect: JSON.stringify(lect ?? {}),
  }));
  const inserts: RecordedInsert[] = [];
  return {
    inserts,
    prepare(sql: string) {
      return {
        bind(...values: unknown[]) {
          if (sql.trimStart().startsWith('INSERT INTO pages')) {
            return {
              async run() {
                // Bind order in insertSubmission: name, slug, page_type, lect, page_id, parent_uuid.
                expect(sql).toContain('(name, slug, weight, page_type, lect, page_id, parent_uuid)');
                inserts.push({
                  name: values[0] as string,
                  slug: values[1] as string,
                  page_type: values[2] as string,
                  lect: JSON.parse(values[3] as string) as Record<string, unknown>,
                  page_id: values[4] as number | null,
                  parent_uuid: values[5] as string,
                });
                return {};
              },
            };
          }
          if (sql.includes('page_type = ? AND page_id = ?')) {
            // latestResponse: newest submission row for a guest.
            const published = rows
              .filter((row) => row.page_type === values[0] && row.page_id === values[1])
              .map((row) => ({ lect: row.lect }));
            const inserted = inserts
              .filter((row) => row.page_type === values[0] && row.page_id === values[1])
              .map((row) => ({ lect: JSON.stringify(row.lect) }));
            const matched = [...published, ...inserted];
            const newest = matched[matched.length - 1] ?? null;
            return {
              async first() { return newest; },
              async all() { return { results: matched }; },
            };
          }
          const matched = sql.includes('page_type = ? AND slug = ?')
            ? rows.filter((row) => row.page_type === values[0] && row.slug === values[1])
            : sql.includes('WHERE page_type = ?')
              ? rows.filter((row) => row.page_type === values[0])
            : rows.filter((row) => values.includes(row.id) || values.includes(row.uuid));
          return {
            async first() { return matched[0] ?? null; },
            async all() { return { results: matched }; },
          };
        },
      };
    },
  } as unknown as FakePublishedDb;
}

// Distinct values on purpose: signing/verifying public links must use the
// signKey, the unsubscribe write-back must use the pairwise plugin secret.
const SIGN_KEY = 'events-sign-key';
const SECRET = 'events-secret';

function env(db: D1Database, overrides: Partial<Env> = {}): Env {
  return {
    VIEWS: views(),
    CMS_URL: 'https://cms.test',
    EVENTS_SIGN_KEY: SIGN_KEY,
    EVENTS_PLUGIN_SECRET: SECRET,
    CHECKIN_BASE_URL: 'https://checkin.test',
    PUBLISHED_DB: db,
    ...overrides,
  };
}

function mediaBucket(objects: Record<string, { body: string; contentType: string }>): R2Bucket {
  return {
    async get(key: string) {
      const object = objects[key];
      if (!object) return null;
      return {
        body: new Blob([object.body], { type: object.contentType }).stream(),
        httpEtag: `"${key}"`,
        writeHttpMetadata(headers: Headers) {
          headers.set('content-type', object.contentType);
        },
      };
    },
  } as unknown as R2Bucket;
}

function request(path: string, init?: RequestInit): Request {
  return new Request(`https://rsvp.test${path}`, init);
}

/** Event 7 with sessions, list 8 pointing at EDM 30, guest 9, EDM 30 with rsvp blocks. */
function seed(overrides: { guestLect?: Record<string, unknown>; listLect?: Record<string, unknown> } = {}): SeedPage[] {
  return [
    {
      id: 7,
      page_type: 'event',
      name: 'Launch',
      slug: 'launch-night',
      lect: {
        name: { en: 'Launch Night', 'zh-hant': '啟動之夜' },
        session: [
          { name: { en: 'Morning keynote' }, start: '2026-08-01 09:00', location: { en: 'Hall A' } },
          { name: { en: 'Evening gala' }, start: '2026-08-01 19:00', location: { en: 'Ballroom' } },
        ],
      },
    },
    { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7', edm: '30' }, ...(overrides.listLect ?? {}) } },
    {
      id: 9,
      page_type: 'guest',
      name: 'Ada Lovelace',
      page_id: 8,
      lect: { plus_guests: '0', response: [{}], ...(overrides.guestLect ?? {}) },
    },
    {
      id: 30,
      page_type: 'edm',
      name: 'Invite',
      slug: 'invite',
      lect: {
        _pointers: { event: '7' },
        subject: { en: 'You are invited', 'zh-hant': '誠邀您出席' },
        heading: { en: 'Dear {{name}}', 'zh-hant': '親愛的 {{name}}' },
        featured_image: '/media/pictures/invite-hero.jpg',
        body: { en: '<p>Join us at Launch Night.</p>' },
        rsvp_form_button: { en: 'Count me in' },
        _blocks: [
          { _type: 'paragraph', subject: { en: 'Programme' }, body: { en: '<p>Doors open 18:00.</p>' } },
          {
            _type: 'rsvp-meal-preferences',
            title: { en: 'Meal preference', 'zh-hant': '餐飲選擇' },
            allow_message: 'yes',
            food: [
              { name: { en: 'Chicken', 'zh-hant': '雞肉' }, description: { en: 'Roasted' } },
              { name: { en: 'Vegetarian' }, description: {} },
            ],
          },
          { _type: 'rsvp-plus-one', max_guests: '2', title: { en: 'Bring a guest' } },
          {
            _type: 'rsvp-custom',
            title: { en: 'A few questions' },
            custom_input: [
              { label: { en: 'Dietary Notes' }, type: 'textarea', required: 'no' },
              { label: { en: 'Shuttle Bus' }, type: 'select', default_value: 'yes:Yes please|no:No thanks' },
            ],
          },
          {
            _type: 'rsvp-public-form',
            title: { en: 'Register' },
            body: { en: '<p>Tell us who you are.</p>' },
            label_salutation: { en: 'Title' },
            label_first_name: { en: 'First name' },
            label_last_name: { en: 'Last name' },
            label_email: { en: 'Email' },
            label_organization: { en: 'Company' },
            label_job_title: { en: 'Role' },
            custom_input: [
              { name: 'source', label: { en: 'How did you hear about us?' }, type: 'text' },
            ],
          },
          { _type: 'rsvp-sessions', title: { en: 'Sessions' } },
          { _type: 'rsvp-qrcode', title: { en: 'Your pass' }, message: { en: 'Scan at the door' }, size: '200' },
          { _type: 'picture', picture: { en: '/media/pictures/invite.jpg' }, caption: { en: 'Invite artwork' } },
        ],
      },
    },
  ];
}

function pageIdOnlyEdmSeed(): SeedPage[] {
  const pages = seed();
  const edm = pages.find((page) => page.id === 30);
  if (edm) {
    edm.page_id = 7;
    edm.lect = { ...(edm.lect ?? {}), _pointers: {} };
  }
  return pages;
}

function eventCustomInputSeed(): SeedPage[] {
  const pages = seed();
  const event = pages.find((page) => page.id === 7);
  if (event) {
    event.lect = {
      ...(event.lect ?? {}),
      _blocks: [
        {
          _type: 'rsvp-custom',
          title: { en: 'Event questions' },
          custom_input: [
            { label: { en: 'Event access needs' }, type: 'textarea', required: 'no' },
          ],
        },
      ],
    };
  }
  return pages;
}

function defaultPublicFormSeed(): SeedPage[] {
  const pages = seed();
  const edm = pages.find((page) => page.id === 30);
  const lect = edm?.lect;
  if (edm && lect && Array.isArray(lect._blocks)) {
    edm.lect = {
      ...lect,
      _blocks: lect._blocks.filter((block) => (block as Record<string, unknown>)._type !== 'rsvp-public-form'),
    };
  }
  return pages;
}

function placeholderTokenSeed(): SeedPage[] {
  const pages = seed();
  const edm = pages.find((page) => page.id === 30);
  if (edm) {
    edm.lect = {
      ...(edm.lect ?? {}),
      heading: { en: 'Welcome {{ zh_hant_salutation }}{{ zh_hant_name }}' },
      body: { en: '<p>Hello {{name}} {{unknown_placeholder}}</p>' },
    };
  }
  return pages;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

async function signedPath(prefix = ''): Promise<string> {
  return `${prefix}/rsvp/7/8/9/${await signPayload(SIGN_KEY, 'rsvp:7:8:9')}`;
}

function noCmsFetch(): void {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('public GET must not call the CMS'); }));
}

describe('public RSVP form (EDM-driven, published data)', () => {
  it('opens a one-button decline page without recording a response', async () => {
    noCmsFetch();
    const pages = seed();
    Object.assign(pages.find((page) => page.id === 30)!.lect!, { rsvp_form_decline_button: { en: 'Cannot come' } });
    const db = publishedDb(pages);
    const path = `${await signedPath()}?edm=30`;

    const form = await (await site.fetch(request(path), env(db))).text();
    expect(form).toContain('value="declined" type="submit">Cannot come</button>');

    const html = await (await site.fetch(request(`${path}&decline=true`), env(db))).text();
    expect(html).toContain('value="declined" type="submit">Cannot come</button>');
    expect(html).not.toContain('value="confirmed"');
    expect(html).not.toContain('Meal preference');
    expect(html).toContain(`<a class="no" href="${path}">Count me in</a>`);
    expect(db.inserts).toHaveLength(0);

    const response = await site.fetch(request(path, { method: 'POST', body: new URLSearchParams({ status: 'declined' }) }), env(db));
    expect(response.status).toBe(303);
    expect(db.inserts[0].lect).toMatchObject({ status: 'declined' });
  });

  it('translates the salutation into the guest language', async () => {
    noCmsFetch();
    const pages = seed({ guestLect: { prefix: 'mr', zh_hant_name: '陳大文' } });
    Object.assign(pages.find((page) => page.id === 30)!.lect!, { heading: { en: '{{salutation}} / {{zh_hant_name}}{{zh_hant_salutation}}' } });
    const html = await (await site.fetch(request(await signedPath()), env(publishedDb(pages)))).text();
    expect(html).toContain('Mr. / 陳大文先生');
  });

  it('lists published events and public registration links on the homepage', async () => {
    noCmsFetch();

    const response = await site.fetch(request('/'), env(publishedDb(seed())));
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('Published events');
    expect(html).toContain('Launch Night');
    expect(html).toContain('event id: 7');
    expect(html).toContain('event slug: launch-night');
    expect(html).toContain('edm id: 30');
    expect(html).toContain('edm slug: invite');
    expect(html).toContain('edm pointer: 7');
    expect(html).toContain('href="/en/rsvp/launch-night/invite/new"');
  });

  it('lists EDMs attached to events by parent page_id', async () => {
    noCmsFetch();

    const response = await site.fetch(request('/'), env(publishedDb(pageIdOnlyEdmSeed())));
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('edm id: 30');
    expect(html).toContain('edm slug: invite');
    expect(html).toContain('edm parent: 7');
    expect(html).toContain('href="/en/rsvp/launch-night/invite/new"');
  });

  it('renders the EDM blocks as a form, reading only the published DB', async () => {
    noCmsFetch();

    const response = await site.fetch(request(await signedPath()), env(publishedDb(seed())));
    const html = await response.text();

    expect(response.status).toBe(200);
    // Personalized heading + EDM content
    expect(html).toContain('Dear Ada Lovelace');
    expect(html).toContain('Doors open 18:00.');
    // Meal radios (block index 1 → field meal-1-food) + optional message
    expect(html).toContain('name="meal-1-food"');
    expect(html).toContain('value="Chicken"');
    expect(html).toContain('name="meal-1-message"');
    // Plus-one rows with per-guest nested meal blocks (legacy field scheme)
    expect(html).toContain('name="rsvp-plus-one-1:name"');
    expect(html).toContain('name="rsvp-plus-one-2:organization"');
    expect(html).toContain('name="rsvp-plus-one-2:meal-1-food"');
    // Custom inputs (label-slug field names) incl. select options
    expect(html).toContain('name="rsvp-custom-dietary-notes"');
    expect(html).toContain('name="rsvp-custom-shuttle-bus"');
    expect(html).toContain('No thanks');
    // Sessions from the EVENT page
    expect(html).toContain('name="session-0"');
    expect(html).toContain('Evening gala');
    // Check-in QR block, linking to the checkin site
    expect(html).toContain('Scan at the door');
    expect(html).toContain('<svg');
    // EDM-configured accept button
    expect(html).toContain('Count me in');
    expect(html).toContain('src="/media/pictures/invite.jpg"');
  });

  it('does not render internal rsvp-custom inputs defined on the event', async () => {
    noCmsFetch();

    const response = await site.fetch(request(await signedPath()), env(publishedDb(eventCustomInputSeed())));
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).not.toContain('Event questions');
    expect(html).not.toContain('name="rsvp-custom-event-access-needs"');
    // EDM-scoped RSVP questions remain public.
    expect(html).toContain('name="rsvp-custom-dietary-notes"');
  });

  it('applies security headers to every response', async () => {
    noCmsFetch();
    const response = await site.fetch(request('/nope'), env(publishedDb([])));
    expect(response.status).toBe(404);
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('content-security-policy')).toContain("default-src 'self'");
  });

  it('serves CMS media from the shared R2 bucket', async () => {
    noCmsFetch();

    const response = await site.fetch(request('/media/pictures/invite.jpg'), env(publishedDb([]), {
      MEDIA_BUCKET: mediaBucket({
        'pictures/invite.jpg': { body: 'image-bytes', contentType: 'image/jpeg' },
      }),
    }));

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/jpeg');
    expect(response.headers.get('cache-control')).toContain('max-age=31536000');
    expect(response.headers.get('content-disposition')).toBeNull();
    expect(await response.text()).toBe('image-bytes');
  });

  it('localizes via the URL language prefix (legacy /:language/rsvp/…)', async () => {
    noCmsFetch();

    const response = await site.fetch(request(await signedPath('/zh-hant')), env(publishedDb(seed())));
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('親愛的 Ada Lovelace');
    expect(html).toContain('餐飲選擇');
    expect(html).toContain('value="雞肉"');
    // Language switcher keeps the signed path
    expect(html).toContain('href="/en/rsvp/7/8/9/');
  });

  it('falls back to the guest prefer_language when the URL has no prefix', async () => {
    noCmsFetch();

    const db = publishedDb(seed({ guestLect: { plus_guests: '0', response: [{}], prefer_language: 'zh-hant' } }));
    const response = await site.fetch(request(await signedPath()), env(db));
    const html = await response.text();

    expect(html).toContain('親愛的 Ada Lovelace');
  });

  it('lets ?edm= choose the form when the list has no EDM pointer', async () => {
    noCmsFetch();

    const pages = seed();
    pages[1] = { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } };
    const response = await site.fetch(request(`${await signedPath()}?edm=30`), env(publishedDb(pages)));
    const html = await response.text();

    expect(html).toContain('name="meal-1-food"');
    // Form posts back to the same signed URL including the edm selector
    expect(html).toContain('?edm=30"');
    // The EDM already provides the event and language context.
    expect(html).not.toContain('<p class="muted">Launch Night · VIP</p>');
    expect(html).not.toContain('<nav class="langs">');
  });

  it('renders a slug-based public registration form without touching the CMS', async () => {
    noCmsFetch();

    const response = await site.fetch(request('/en/rsvp/launch-night/invite/new'), env(publishedDb(seed())));
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('Tell us who you are.');
    expect(html).toContain('name="first_name"');
    expect(html).toContain('name="email"');
    expect(html).toContain('name="rsvp-public-source"');
    expect(html).toContain('name="meal-1-food"');
    expect(html).not.toContain('Scan at the door');
    expect(html).not.toContain('Decline');
    expect(html).not.toContain('<nav class="langs">');
    expect(html).toContain('src="/media/pictures/invite.jpg"');
    expect(html.indexOf('Sessions')).toBeLessThan(html.indexOf('id="salutation"'));
    expect(html.indexOf('src="/media/pictures/invite.jpg"')).toBeLessThan(html.indexOf('id="salutation"'));
  });

  it('uses default guest tokens on public registration without showing placeholders', async () => {
    noCmsFetch();

    const response = await site.fetch(request('/en/rsvp/launch-night/invite/new'), env(publishedDb(placeholderTokenSeed())));
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('Welcome 貴賓');
    expect(html).toContain('Hello Guest');
    expect(html).not.toContain('{{');
    expect(html).not.toContain('unknown_placeholder');
  });

  it('renders public registration when event and EDM refs are ids or slugs', async () => {
    noCmsFetch();

    const byIds = await site.fetch(request('/en/rsvp/7/30/new'), env(publishedDb(seed())));
    expect(byIds.status).toBe(200);
    expect(await byIds.text()).toContain('Tell us who you are.');

    const mixed = await site.fetch(request('/en/rsvp/7/invite/new'), env(publishedDb(seed())));
    expect(mixed.status).toBe(200);
    expect(await mixed.text()).toContain('Tell us who you are.');
  });

  it('renders the legacy public registration route without /new', async () => {
    noCmsFetch();

    const response = await site.fetch(request('/en/rsvp/launch-night/invite'), env(publishedDb(seed())));
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('Tell us who you are.');
    expect(html).not.toContain('<nav class="langs">');
  });

  it('renders the default legacy new-guest fields when the EDM has no public-form block', async () => {
    noCmsFetch();

    const response = await site.fetch(request('/en/rsvp/launch-night/invite'), env(publishedDb(defaultPublicFormSeed())));
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('<label for="salutation">Salutation *</label>');
    expect(html).toContain('<option value="">Please Select</option>');
    expect(html).toContain('<label for="first_name">First Name *</label>');
    expect(html).toContain('<label for="last_name">Last Name *</label>');
    expect(html).toContain('<label for="company">Company / Organization</label>');
    expect(html).toContain('<label for="job_title">Position</label>');
    expect(html).toContain('<label for="email">Email *</label>');
  });

  it('renders public registration when the EDM is attached by parent page_id', async () => {
    noCmsFetch();

    const response = await site.fetch(request('/en/rsvp/launch-night/invite/new'), env(publishedDb(pageIdOnlyEdmSeed())));
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('Tell us who you are.');
  });

  it('renders the legacy EDM preview route without a signature', async () => {
    noCmsFetch();

    const response = await site.fetch(request('/rsvp/launch-night/30/preview'), env(publishedDb(seed())));
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('Preview of RSVP form: Invite');
    expect(html).toContain('href="/rsvp/launch-night/30"');
    expect(html).toContain('Open registration form ↗');
    expect(html).toContain('Dear Guest');
    expect(html).toContain('<img class="featured-image" src="/media/pictures/invite-hero.jpg" alt="">');
    expect(html.indexOf('Dear Guest')).toBeLessThan(html.indexOf('invite-hero.jpg'));
    expect(html.indexOf('invite-hero.jpg')).toBeLessThan(html.indexOf('Join us at Launch Night.'));
    expect(html).toContain('name="meal-1-food"');
    expect(html).toContain('action="#"');
    expect(html).not.toContain('Scan at the door');
    expect(html).not.toContain('<nav class="langs">');
    expect(html).toContain('body{margin:0;background:#fff;');
    expect(html).toContain('.card{max-width:40rem;margin:3rem auto;background:#fff;padding:2rem}');
    expect(html).not.toContain('box-shadow:');
    expect(html).toContain('--edm-font-size:14px');
    expect(html).toContain('--edm-headline-font-size:24px');
    expect(html).toContain('--edm-line-height:1.5');
    expect(html).toContain('--edm-text-color:#555555');
    expect(html).toContain('--edm-button-color:#333333');
    expect(html).toContain('--edm-button-text-color:#FFFFFF');
    expect(html).toContain('h1{margin-top:0;font-size:var(--edm-headline-font-size,1.75rem);font-weight:400}');
    expect(html).toContain('button{border:0;border-radius:3px;padding:10px 25px;');
    expect(html).toContain('.yes{background:var(--edm-button-color,#333333);color:var(--edm-button-text-color,#FFFFFF)}');
  });

  it('matches the EDM preview style settings', async () => {
    noCmsFetch();

    const pages = seed();
    const edm = pages.find((page) => page.id === 30);
    if (edm) {
      edm.lect = {
        ...(edm.lect ?? {}),
        text_color: '#123456',
        font_size: '17',
        font_family: 'Georgia, serif',
        headline_font_size: '31',
        line_height: '1.7',
        button_color: '#123abc',
        button_text_color: '#fedcba',
      };
    }
    const response = await site.fetch(request('/rsvp/launch-night/30/preview'), env(publishedDb(pages)));
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('--edm-font-family:Georgia, serif');
    expect(html).toContain('--edm-font-size:17px');
    expect(html).toContain('--edm-headline-font-size:31px');
    expect(html).toContain('--edm-line-height:1.7');
    expect(html).toContain('--edm-text-color:#123456');
    expect(html).toContain('--edm-button-color:#123abc');
    expect(html).toContain('--edm-button-text-color:#fedcba');
  });

  it('renders the legacy EDM preview route when event and EDM refs are ids or slugs', async () => {
    noCmsFetch();

    const byIds = await site.fetch(request('/rsvp/7/30/preview'), env(publishedDb(seed())));
    expect(byIds.status).toBe(200);
    expect(await byIds.text()).toContain('Preview of RSVP form: Invite');

    const mixed = await site.fetch(request('/rsvp/7/invite/preview'), env(publishedDb(seed())));
    expect(mixed.status).toBe(200);
    expect(await mixed.text()).toContain('Preview of RSVP form: Invite');

    const bySlugs = await site.fetch(request('/rsvp/launch-night/invite/preview'), env(publishedDb(seed())));
    expect(bySlugs.status).toBe(200);
    expect(await bySlugs.text()).toContain('Preview of RSVP form: Invite');
  });

  it('localizes the legacy EDM preview route', async () => {
    noCmsFetch();

    const response = await site.fetch(request('/zh-hant/rsvp/launch-night/30/preview'), env(publishedDb(seed())));
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('親愛的 Guest');
    expect(html).toContain('餐飲選擇');
  });

  it('renders the plain fallback form when no valid EDM resolves', async () => {
    noCmsFetch();

    const pages = seed().filter((page) => page.id !== 30);
    pages[1] = { id: 8, page_type: 'mail_list', name: 'VIP', lect: { _pointers: { event: '7' } } };
    const response = await site.fetch(request(await signedPath()), env(publishedDb(pages)));
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('name="plus_guests"');
    expect(html).not.toContain('meal-1-food');
  });

  it('404s on a bad signature and when the guest page is not published', async () => {
    noCmsFetch();

    const badSig = await site.fetch(request('/rsvp/7/8/9/deadbeef'), env(publishedDb(seed())));
    expect(badSig.status).toBe(404);

    const pages = seed().filter((page) => page.id !== 9);
    const unpublished = await site.fetch(request(await signedPath()), env(publishedDb(pages)));
    expect(unpublished.status).toBe(404);
  });

  it('redirects an already-responded guest to thank-you unless refills are allowed', async () => {
    noCmsFetch();

    const responded = { plus_guests: '0', response: [{ status: 'confirmed', date: '2026-06-01', message: '' }] };
    const redirected = await site.fetch(
      request(await signedPath('/zh-hant')),
      env(publishedDb(seed({ guestLect: responded }))),
    );
    expect(redirected.status).toBe(303);
    expect(redirected.headers.get('location')).toContain('/zh-hant/rsvp/7/8/9/');
    expect(redirected.headers.get('location')).toContain('thank-you=confirmed');

    const refillable = await site.fetch(
      request(await signedPath()),
      env(publishedDb(seed({ guestLect: { ...responded, refill: [{ edm: 'latest' }] } }))),
    );
    expect(refillable.status).toBe(200);
  });

  it('scopes refill permission to the eDM it was granted for', async () => {
    noCmsFetch();

    const responded = {
      plus_guests: '0',
      response: [{ status: 'confirmed', date: '2026-06-01', message: '' }],
      // Re-opened for eDM 50 only.
      refill: [{ edm: '50' }],
    };
    const db = publishedDb(seed({ guestLect: responded }));
    const path = await signedPath();

    const granted = await site.fetch(request(`${path}?edm=50`), env(db));
    expect(granted.status).toBe(200);

    // Another eDM of the same event stays closed…
    const otherEdm = await site.fetch(request(`${path}?edm=51`), env(db));
    expect(otherEdm.status).toBe(303);
    expect(otherEdm.headers.get('location')).toContain('thank-you=confirmed');

    // …as does the eDM-less link.
    const noEdm = await site.fetch(request(path), env(db));
    expect(noEdm.status).toBe(303);
  });

  it('re-opens every eDM listed in refill, and only those', async () => {
    noCmsFetch();

    const db = publishedDb(seed({
      guestLect: {
        plus_guests: '0',
        response: [{ status: 'confirmed', date: '2026-06-01', message: '' }],
        refill: [{ edm: '50' }, { edm: '52' }],
      },
    }));
    const path = await signedPath();

    expect((await site.fetch(request(`${path}?edm=50`), env(db))).status).toBe(200);
    expect((await site.fetch(request(`${path}?edm=52`), env(db))).status).toBe(200);
    expect((await site.fetch(request(`${path}?edm=51`), env(db))).status).toBe(303);
  });

  it('prefills an admin-reopened form, then closes refill after resubmission', async () => {
    noCmsFetch();
    const pages = seed({ guestLect: { refill: [{ edm: 'latest' }], _updated_at: '2026-07-01T00:00:00.000Z' } });
    const guest = pages.find((page) => page.id === 9)!;
    // A background republish may touch the row after a response without
    // representing an admin edit; the lect timestamp remains authoritative.
    guest.updated_at = '2099-07-01 00:00:00';
    pages.push({
      id: -501,
      page_type: 'rsvp_response',
      page_id: 9,
      lect: {
        status: 'confirmed',
        submitted_at: '2026-06-01T00:00:00.000Z',
        answers: {
          'rsvp-custom-dietary-notes': 'No dairy',
          'rsvp-custom-shuttle-bus': 'no',
          'meal-1-food': 'Vegetarian',
          'rsvp-plus-one-1:name': 'Grace Hopper',
          'rsvp-plus-one-1:organization': 'Navy',
          'rsvp-plus-one-1:meal-1-food': 'Chicken',
          'session-1': 'yes',
        },
      },
    });
    const db = publishedDb(pages);
    const path = await signedPath();

    const reopened = await site.fetch(request(path), env(db));
    const html = await reopened.text();

    expect(reopened.status).toBe(200);
    expect(html).toContain('>No dairy</textarea>');
    expect(html).toContain('<option value="no" selected>No thanks</option>');
    expect(html).toMatch(/name="meal-1-food"\s+value="Vegetarian"\s+checked\s*>/);
    expect(html).toContain('name="rsvp-plus-one-1:name" value="Grace Hopper"');
    expect(html).toContain('name="rsvp-plus-one-1:organization" value="Navy"');
    expect(html).toMatch(/name="rsvp-plus-one-1:meal-1-food"\s+value="Chicken"\s+checked\s*>/);
    expect(html).toContain('name="session-1" value="yes" checked');

    const resubmitted = await site.fetch(request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ status: 'confirmed', 'rsvp-custom-dietary-notes': 'Updated' }),
    }), env(db));
    expect(resubmitted.status).toBe(303);

    const afterSubmit = await site.fetch(request(path), env(db));
    expect(afterSubmit.status).toBe(303);
    expect(afterSubmit.headers.get('location')).toContain('thank-you=confirmed');
  });

  it('matches the EDM styling on a guest-specific thank-you page', async () => {
    noCmsFetch();

    const responded = { plus_guests: '0', response: [{ status: 'confirmed', date: '2026-06-01', message: '' }] };
    const response = await site.fetch(
      request(`${await signedPath()}?edm=30&thank-you=confirmed`),
      env(publishedDb(seed({ guestLect: responded }))),
    );
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('<body class="edm"');
    expect(html).toContain('--edm-font-size:14px');
    expect(html).toContain('--edm-headline-font-size:24px');
    expect(html).toContain('--edm-text-color:#555555');
    expect(html).toContain('body.edm .card{max-width:40rem;margin:3rem auto;border-radius:0;box-shadow:none}');
    expect(html).toContain('body.edm h1{margin-top:0;font-size:var(--edm-headline-font-size);font-weight:400}');
  });

  it('stores the response as an rsvp_response row with full answers, never calling the CMS', async () => {
    noCmsFetch();
    const db = publishedDb(seed());

    const response = await site.fetch(request(await signedPath(), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        'status': 'confirmed',
        'rsvp-plus-one-1:name': 'Grace Hopper',
        'rsvp-plus-one-1:organization': 'Navy',
        'rsvp-plus-one-2:name': '',
        'meal-1-food': 'Chicken',
      }),
    }), env(db));

    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toContain('/rsvp/7/8/9/');
    expect(response.headers.get('location')).toContain('thank-you=confirmed');
    expect(db.inserts.length).toBe(1);

    const row = db.inserts[0];
    expect(row.page_type).toBe('rsvp_response');
    expect(row).toMatchObject({ page_id: 9, parent_uuid: 'uuid-9' }); // points at the guest
    expect(row.lect).toMatchObject({
      _type: 'rsvp_response',
      status: 'confirmed',
      plus_guests: '1', // named companions counted
      event_id: 'uuid-7',
      list_id: 'uuid-8',
      answers: {
        'rsvp-plus-one-1:name': 'Grace Hopper',
        'rsvp-plus-one-1:organization': 'Navy',
        'meal-1-food': 'Chicken',
      },
    });
  });

  it('treats a stored response row as responded: re-GET redirects, re-POST does not double-insert', async () => {
    noCmsFetch();
    const db = publishedDb(seed());
    const path = await signedPath();
    const submit = (): Promise<Response> => site.fetch(request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ status: 'declined' }),
    }), env(db));

    await submit();
    expect(db.inserts.length).toBe(1);

    // The response row alone (guest lect untouched) blocks the form…
    const again = await site.fetch(request(path), env(db));
    expect(again.status).toBe(303);
    expect(again.headers.get('location')).toContain('/rsvp/7/8/9/');
    expect(again.headers.get('location')).toContain('thank-you=declined');

    // …and a repeat submit without allow_refill stores nothing new.
    const resubmit = await submit();
    expect(resubmit.status).toBe(303);
    expect(db.inserts.length).toBe(1);
  });

  it('drops a honeypot-filled submit without storing anything', async () => {
    noCmsFetch();
    const db = publishedDb(seed());

    const response = await site.fetch(request(await signedPath(), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ status: 'confirmed', website: 'https://spam.example' }),
    }), env(db));

    expect(response.status).toBe(303); // bots still see the thank-you redirect
    expect(response.headers.get('location')).toContain('/rsvp/thank-you');
    expect(db.inserts.length).toBe(0);
  });

  it('renders the guest-specific confirmation without a check-in pass', async () => {
    noCmsFetch();
    const db = publishedDb(seed());
    const path = await signedPath();
    const submit = await site.fetch(request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ status: 'confirmed' }),
    }), env(db));

    const location = new URL(submit.headers.get('location')!);
    expect(location.pathname).toContain('/rsvp/7/8/9/');
    expect(location.searchParams.get('thank-you')).toBe('confirmed');

    const confirmation = await site.fetch(request(`${location.pathname}${location.search}`), env(db));
    const html = await confirmation.text();
    expect(confirmation.status).toBe(200);
    expect(html).toContain('Thank you for your RSVP');
    expect(html).not.toContain('Your check-in pass');
    expect(html).not.toContain('<svg');
    expect(html).not.toContain('https://checkin.test/checkin/8/9/');
  });

  it('stores a public slug-form submit as an rsvp_registration row, never calling the CMS', async () => {
    noCmsFetch();
    const db = publishedDb(seed());

    const response = await site.fetch(request('/en/rsvp/launch-night/invite/new', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        status: 'confirmed',
        first_name: 'Grace',
        last_name: 'Hopper',
        email: 'grace@example.com',
        prefix: 'dr',
        company: 'Navy',
        job_title: 'Rear Admiral',
        'rsvp-public-source': 'Friend',
        'rsvp-plus-one-1:name': 'Ada',
      }),
    }), env(db));

    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toContain('/en/rsvp/thank-you?status=confirmed');
    expect(db.inserts.length).toBe(1);

    const row = db.inserts[0];
    expect(row.page_type).toBe('rsvp_registration');
    expect(row).toMatchObject({ page_id: 7, parent_uuid: 'uuid-7' }); // points at the event
    expect(row.name).toBe('Grace Hopper');
    expect(row.lect).toMatchObject({
      _type: 'rsvp_registration',
      event_id: 'uuid-7',
      edm_id: 'uuid-30',
      name: 'Grace Hopper',
      first_name: 'Grace',
      last_name: 'Hopper',
      email: 'grace@example.com',
      salutation: 'dr',
      organization: 'Navy',
      job_title: 'Rear Admiral',
      plus_guests: '1',
      language: 'en',
      answers: { 'rsvp-public-source': 'Friend', 'rsvp-plus-one-1:name': 'Ada' },
    });
  });

  it('drops a honeypot-filled registration without storing anything', async () => {
    noCmsFetch();
    const db = publishedDb(seed());

    const response = await site.fetch(request('/en/rsvp/launch-night/invite/new', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        first_name: 'Bot',
        last_name: 'McBot',
        email: 'bot@spam.example',
        website: 'https://spam.example',
      }),
    }), env(db));

    expect(response.status).toBe(303);
    expect(db.inserts.length).toBe(0);
  });
});

// Links and pointers name pages by uuid, or by id when they were made earlier.
describe('uuids beside ids', () => {
  const uuid = (id: number): string => `5b1f0c52-3a5e-4c1e-9d55-${String(id).padStart(12, '0')}`;
  const REFILL = {
    plus_guests: '0',
    response: [{ status: 'confirmed', date: '2026-06-01', message: '' }],
  };

  function uuidSeed(form: 'id' | 'uuid', overrides: Parameters<typeof seed>[0] = {}): SeedPage[] {
    const name = (id: number): string => form === 'uuid' ? uuid(id) : String(id);
    return seed({ ...overrides, listLect: { _pointers: { event: name(7), edm: name(30) } } }).map((page) => ({
      ...page,
      uuid: uuid(page.id),
      ...(page.id === 30 ? { lect: { ...page.lect, _pointers: { event: name(7) } } } : {}),
    }));
  }

  async function link(...refs: Array<number | string>): Promise<string> {
    return `/rsvp/${refs.join('/')}/${await signPayload(SIGN_KEY, `rsvp:${refs.join(':')}`)}`;
  }

  it.each(['id', 'uuid'] as const)('opens every kind of link when pointers hold an %s', async (form) => {
    noCmsFetch();
    const db = publishedDb(uuidSeed(form));
    for (const refs of [[7, 8, 9], [uuid(7), uuid(8), uuid(9)], [7, uuid(8), 9]]) {
      const response = await site.fetch(request(await link(...refs)), env(db));
      expect(response.status).toBe(200);
      // The list's EDM pointer resolves in both forms too.
      expect(await response.text()).toContain('Dear Ada Lovelace');
    }
  });

  it('signs the link text, so an id cannot be exchanged for the uuid', async () => {
    noCmsFetch();
    const db = publishedDb(uuidSeed('uuid'));
    const signature = (await link(7, 8, 9)).split('/').pop();
    expect((await site.fetch(request(`/rsvp/7/8/${uuid(9)}/${signature}`), env(db))).status).toBe(404);
    expect((await site.fetch(request(await link(uuid(7), uuid(8), uuid(99))), env(db))).status).toBe(404);
  });

  it('refuses a guest, list or event that do not belong together', async () => {
    noCmsFetch();
    const db = publishedDb([...uuidSeed('uuid'), { id: 10, uuid: uuid(10), page_type: 'mail_list', lect: { _pointers: { event: uuid(99) } } }]);
    expect((await site.fetch(request(await link(uuid(7), uuid(10), uuid(9))), env(db))).status).toBe(404);
  });

  it.each([[7, 8, 9, 30], [uuid(7), uuid(8), uuid(9), uuid(30)]])('stores uuids for the link /rsvp/%s/%s/%s?edm=%s', async (event, list, guest, edm) => {
    noCmsFetch();
    const db = publishedDb(uuidSeed('uuid'));
    const response = await site.fetch(request(`${await link(event, list, guest)}?edm=${edm}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ status: 'confirmed' }),
    }), env(db));
    expect(response.status).toBe(303);
    expect(db.inserts).toHaveLength(1);
    expect(db.inserts[0]).toMatchObject({
      page_id: 9, parent_uuid: uuid(9),
      lect: { guest_uuid: uuid(9), event_id: uuid(7), list_id: uuid(8), edm_id: uuid(30) },
    });
  });

  it('shows a check-in code that names the list and the guest by uuid', async () => {
    noCmsFetch();
    const token = `${uuid(8)}.${uuid(9)}`;
    const signature = await signPayload(SIGN_KEY, token);
    const db = publishedDb(uuidSeed('id'));
    // The longest address that is likely: the code must still fit.
    const door = 'https://checkin.a-rather-long-company-name.example.com.hk';
    const html = await (await site.fetch(request(await link(7, 8, 9)), { ...env(db), CHECKIN_BASE_URL: door })).text();
    expect(html).toContain(qrSvg(`${door}/checkin/${uuid(8)}/${uuid(9)}/${signature}`, { size: 200 }));
    expect(await (await site.fetch(request(await link(7, 8, 9)), { ...env(db), CHECKIN_BASE_URL: undefined })).text())
      .toContain(qrSvg(`${token}.${signature}`, { size: 200 }));
  });

  it.each([['30', uuid(30)], [uuid(30), '30'], [uuid(30), uuid(30)]])('re-opens refill for eDM %s from ?edm=%s', async (scope, edm) => {
    noCmsFetch();
    const db = publishedDb(uuidSeed('uuid', { guestLect: { ...REFILL, refill: [{ edm: scope }] } }));
    const path = await link(uuid(7), uuid(8), uuid(9));
    expect((await site.fetch(request(`${path}?edm=${edm}`), env(db))).status).toBe(200);
    expect((await site.fetch(request(`${path}?edm=${uuid(31)}`), env(db))).status).toBe(303);
    expect((await site.fetch(request(path), env(db))).status).toBe(303);
  });

  it('opens public forms, previews and the homepage with uuids', async () => {
    noCmsFetch();
    const db = publishedDb(uuidSeed('uuid'));
    expect((await site.fetch(request(`/rsvp/${uuid(7)}/${uuid(30)}/new`), env(db))).status).toBe(200);
    expect((await site.fetch(request(`/rsvp/${uuid(7)}/${uuid(30)}/preview`), env(db))).status).toBe(200);
    expect(await (await site.fetch(request('/'), env(db))).text()).toContain('/rsvp/launch-night/invite/new');
  });

  it('opens unsubscribe links by uuid, for the right list only', async () => {
    noCmsFetch();
    const db = publishedDb([...uuidSeed('uuid'), { id: 10, uuid: uuid(10), page_type: 'mail_list' }]);
    const path = async (list: string): Promise<string> =>
      `/unsubscribe/${list}/${uuid(9)}/${await signPayload(SIGN_KEY, `unsub:${list}:${uuid(9)}`)}`;
    expect((await site.fetch(request(await path(uuid(8))), env(db))).status).toBe(200);
    expect((await site.fetch(request(await path(uuid(10))), env(db))).status).toBe(404);
    expect((await site.fetch(request(await path(uuid(99))), env(db))).status).toBe(404);
  });
});

describe('EDM unsubscribe', () => {
  async function unsubPath(): Promise<string> {
    return `/unsubscribe/8/9/${await signPayload(SIGN_KEY, 'unsub:8:9')}`;
  }

  it('shows a confirm page for a valid signed link (published guest only)', async () => {
    noCmsFetch();
    const db = publishedDb(seed({ guestLect: { plus_guests: '0', response: [{}], email: 'ada@example.com' } }));
    const response = await site.fetch(request(await unsubPath()), env(db));
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('Unsubscribe');
    expect(html).toContain('a***@example.com');
    expect(html).toContain(`action="${await unsubPath()}"`);
  });

  it('404s on a bad signature', async () => {
    noCmsFetch();
    const response = await site.fetch(request('/unsubscribe/8/9/deadbeef'), env(publishedDb(seed())));
    expect(response.status).toBe(404);
  });

  it('sets not_send over the Plugin API on confirm', async () => {
    let updateBody: Record<string, unknown> | undefined;
    let presentedSecret: string | null | undefined;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input : input.url);
      if (url.pathname === '/__cms/pages/uuid-9' && init?.method === 'PUT') {
        updateBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        presentedSecret = new Headers(init.headers).get('x-plugin-secret');
        return Response.json({ page: { id: 9 } });
      }
      return new Response('not found', { status: 404 });
    }));

    const response = await site.fetch(request(await unsubPath(), { method: 'POST' }), env(publishedDb(seed())));
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain("You're unsubscribed");
    expect(updateBody).toMatchObject({ lect: { not_send: '1' } });
    // The write-back authenticates with the pairwise secret, never the signKey.
    expect(presentedSecret).toBe(SECRET);
  });

  it('skips the write when the guest already opted out', async () => {
    noCmsFetch();
    const db = publishedDb(seed({ guestLect: { plus_guests: '0', response: [{}], not_send: '1' } }));
    const response = await site.fetch(request(await unsubPath(), { method: 'POST' }), env(db));
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain("You're unsubscribed");
  });
});
