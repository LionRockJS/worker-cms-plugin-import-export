import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import worker, { importSessions } from './worker';
import manifest from '../src/manifest.json';

/** The CMS sends `***` for names, slugs and contact details it hides from this plugin or user. */
const views = { fetch: async () => new Response('not found', { status: 404 }) } as unknown as Fetcher;
const env = () => ({ CMS_URL: 'https://cms.local', PLUGIN_SECRET: 'secret', VIEWS: views, IMPORT_SESSIONS: sessions });
const ADA = { id: 1, uuid: 'u1', page_type: 'contact', name: 'Ada Lovelace', slug: 'ada', lect: { source: 'Fair', first_name: { mis: 'Ada' }, last_name: { mis: 'Lovelace' }, diagnosis: '***', email: [{ email: 'ada@example.com' }] } };
const HIDDEN = { ...ADA, name: '***', slug: '***', lect: { source: 'Fair', first_name: '***', last_name: '***', diagnosis: '***', email: [{ email: '***' }] } };

let sessions: ReturnType<typeof importSessions>;
let stored: Record<string, unknown>;
let writes: Array<{ path: string; body: string }>;
let tokens: Set<string | null>;

beforeEach(() => {
  sessions = importSessions(views);
  stored = ADA;
  writes = [];
  tokens = new Set();
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(input);
    tokens.add(new Headers(init?.headers).get('x-acting-user-token'));
    if (pathname === '/__cms/content-meta') return Response.json({ page_types: ['contact', 'article'], default_language: 'en', languages: ['en'], path_specs: {}, taxonomies: [] });
    if (init?.method === 'PATCH' || pathname === '/__cms/pages/batch') {
      writes.push({ path: pathname, body: String(init?.body) });
      const { pages } = JSON.parse(String(init?.body)) as { pages: unknown[] };
      return Response.json({ ok: true, created: pages.length, updated: pages.length, failed: 0, errors: [], pages: pages.map((_, index) => ({ id: 100 + index, index })) });
    }
    const slugs = searchParams.get('slugs') ?? searchParams.get('slug');
    const pages = searchParams.get('page_type') === 'article' || (slugs && !slugs.split(',').includes('ada')) ? [] : [stored];
    return Response.json({ pages, total: pages.length, page_types: ['contact'], pagination: { total: pages.length, totalPages: 1, currentPage: 1, limit: 500 } });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

function call(path: string, { reveal = true, token = 'signed', body }: { reveal?: boolean; token?: string; body?: Record<string, string> } = {}): Promise<Response> {
  return worker.fetch(new Request(`https://plugin.local/__plugin/admin/${path}`, {
    method: body ? 'POST' : 'GET',
    body: body && new URLSearchParams(body),
    headers: { 'x-plugin-secret': 'secret', 'x-cms-user': JSON.stringify({ id: '1', role: 'admin', pii_reveal: reveal, acting_token: token }) },
  }), env());
}
const review = async (csv: string, action = 'new-overwrite', reveal = true) => (await call('import/contact', { reveal, body: { csv, action } })).text();
const LEGACY = 'first_name,last_name,source,email_personal_1\nAda,Lovelace,Fair,new@example.com';

it('asks for real contact details of any page type', () => {
  expect(manifest.capabilities).toContain('reveal:*');
});

it('writes no file when the CMS hides any page in it', async () => {
  const exports = ['export?page_type=contact', 'export', 'export-search?page_type=contact&search1=ada&path1=name'];
  for (const path of exports) {
    const response = await call(path);
    expect(response.headers.get('content-type')).toContain('csv');
    expect(await response.text()).toContain('ada@example.com');
  }
  stored = HIDDEN;
  for (const path of exports) {
    const response = await call(path);
    expect(response.headers.get('content-type')).not.toContain('csv');
    const page = await response.text();
    expect(page).toContain('Nothing was exported or imported');
    expect(page).toContain('page types: contact. Ask an administrator to approve');
  }
});

it('does not match a file against hidden pages, which would duplicate people', async () => {
  for (const csv of [LEGACY, 'slug,source\nada,Web', 'id,source\n1,Web']) {
    stored = ADA;
    expect(await review(csv)).toContain('"existingCount":1');
    stored = HIDDEN;
    const approve = await review(csv);
    expect(approve).toContain('Ask an administrator to approve');
    expect(approve).not.toContain('importId');
    expect(await review(csv, 'new-overwrite', false)).toContain('You need permission to reveal personal data');
  }
  // New people can still be added by someone who may not see the existing ones.
  expect(await review('name,slug\nGrace,grace', 'new-append', false)).toContain('"newCount":1');
});

it.each([['legacy contacts', LEGACY], ['a CMS export', 'id,source\n1,Web']])('stops on confirm if %s became hidden after the review', async (_label, csv) => {
  const { importId } = JSON.parse(await review(csv)) as { importId: string };
  stored = HIDDEN;
  const response = await call('import/contact/confirm', { body: { import_id: importId } });
  expect(await response.text()).toContain('Ask an administrator to approve');
  expect(writes).toEqual([]);
});

it('proves who confirms with that request’s own token', async () => {
  const { importId } = JSON.parse(await review(LEGACY)) as { importId: string };
  expect([...tokens]).toEqual(['signed']);
  tokens.clear();
  await call('import/contact/confirm', { token: 'later', body: { import_id: importId } });
  expect(writes).toHaveLength(1);
  expect([...tokens]).toEqual(['later']);
});

it('never takes *** from a file as a value', async () => {
  for (const csv of ['id,name\n1,***', 'id,slug,name\n1,***,Ada', 'name,source\nGrace,Web\n***,Web']) {
    const page = await review(csv);
    expect(page).toContain('has a hidden name (***)');
    expect(page).not.toContain('importId');
  }
  expect(await review('name,source\nGrace,Web\n***,Web')).toContain('Row 3');

  const { importId } = JSON.parse(await review('id,source,diagnosis,email[0].email\n1,Web,***,***', 'overwrite')) as { importId: string };
  await call('import/contact/confirm', { body: { import_id: importId } });
  expect(writes).toHaveLength(1);
  expect(writes[0].body).toContain('"source":"Web"');
  expect(writes[0].body).toContain('ada@example.com');

  writes = [];
  const added = JSON.parse(await review('name,slug,source,diagnosis\nGrace,grace,Web,***', 'new-append')) as { importId: string };
  await call('import/contact/confirm', { body: { import_id: added.importId } });
  expect(writes).toHaveLength(1);
  expect(writes[0].body).toContain('Grace');
  expect(writes[0].body).not.toContain('***');
});
