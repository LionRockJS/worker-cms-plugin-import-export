import { describe, expect, it, vi } from 'vitest';
import worker, { importSessions } from './worker';
import { ImportFiles } from '../src/index';

const SECRET = 'test-secret';

/** VIEWS asset binding stub: serves the real files from views/. */
const views = {
  async fetch(input: RequestInfo | URL): Promise<Response> {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = new URL(href).pathname;
    const { readFile } = await import('node:fs/promises');
    const { fileURLToPath } = await import('node:url');
    try {
      const body = await readFile(fileURLToPath(new URL(`../views${path}`, import.meta.url).toString()), 'utf8');
      return new Response(body, { status: 200 });
    } catch {
      return new Response('not found', { status: 404 });
    }
  },
} as unknown as Fetcher;

const sessions = importSessions(views);

function env() {
  return { CMS_URL: 'https://cms.local', PLUGIN_SECRET: SECRET, VIEWS: views, IMPORT_SESSIONS: sessions };
}

function adminRequest(path: string, userId = '1', canRevealPii = false): Request {
  return new Request(`https://plugin.local${path}`, {
    headers: { 'x-plugin-secret': SECRET, 'x-cms-user': JSON.stringify({ id: userId, role: 'admin', pii_reveal: canRevealPii }) },
  });
}

async function reviewContact(csv: string, mode = 'new-append'): Promise<string> {
  const request = adminRequest('/__plugin/admin/import/contact');
  const response = await worker.fetch(new Request(request, {
    method: 'POST',
    body: new URLSearchParams({ csv, action: mode }),
  }), env());
  return (await response.json() as { importId: string }).importId;
}

function confirmImport(importId: string, fields: Record<string, string> = {}, userId = '1'): Promise<Response> {
  const request = adminRequest('/__plugin/admin/import/contact/confirm', userId);
  return worker.fetch(new Request(request, {
    method: 'POST',
    body: new URLSearchParams({ import_id: importId, ...fields }),
  }), env());
}

const contactMeta = {
  page_types: ['contact'],
  default_language: 'en',
  languages: ['en'],
  path_specs: {},
  taxonomies: [{ name: 'Industry', slug: 'industry' }],
};

it('keeps every digit of long workbook numbers Excel would show in scientific notation', async () => {
  const { utils, write } = await import('xlsx');
  const book = utils.book_new();
  utils.book_append_sheet(book, utils.aoa_to_sheet([['name', 'phone'], ['Jenny', 447702358205], ['Ada', 85228783300], ['Half', 1.5]]), 'VIP');
  const files = new ImportFiles({} as ExecutionContext, env());
  const result = await files.readWorkbook('guests.xlsx', write(book, { type: 'array', bookType: 'xlsx' }));
  expect(result).toEqual({ sheets: [{ name: 'VIP', rows: [['name', 'phone'], ['Jenny', '447702358205'], ['Ada', '85228783300'], ['Half', '1.5']] }] });
});

it('isolates sources staged for other import plugins by tenant, user, plugin, and target', async () => {
  const files = new ImportFiles({} as ExecutionContext, env());
  const scope = { tenant: 'https://cms.local', plugin: 'events', user: '7', target: 'events/42' };
  const source = 'Name,Source No.,Month\nAda,="001",="2026-10"';
  expect(await files.readWorkbook('guests.csv', await new Blob([source]).arrayBuffer())).toEqual({
    sheets: [{ name: '', rows: [['Name', 'Source No.', 'Month'], ['Ada', '001', '2026-10']] }],
  });
  await expect(files.readWorkbook('guests.txt', new ArrayBuffer(0))).resolves.toHaveProperty('error');
  const id = await files.stageSource(scope, source);
  expect(await files.readSource(scope, id)).toBe(source);
  for (const changed of [{ tenant: 'https://other.local' }, { plugin: 'contact' }, { user: '8' }, { target: 'rsvp/42' }]) {
    expect(await files.readSource({ ...scope, ...changed }, id)).toBeNull();
  }
  expect(await files.readSource(scope, 'missing')).toBeNull();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60 * 60 * 1000 + 1);
  try {
    expect(await files.readSource(scope, id)).toBeNull();
  } finally {
    clock.mockRestore();
  }
});

describe('plugin worker routes', () => {
  it('serves the manifest', async () => {
    const response = await worker.fetch(new Request('https://plugin.local/__plugin/manifest'), env());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      id: 'import-export',
      i18n: true,
      nav: [{ label: 'Import / Export', href: '', group: 'settings' }],
    });
  });

  it('serves client-view templates under /__plugin/admin/views/* (the host view proxy path)', async () => {
    // The CMS proxies browser requests for /admin/plugins/<id>/views/* to
    // /__plugin/admin/views/* — a regression here renders blank admin pages.
    const template = await worker.fetch(adminRequest('/__plugin/admin/views/templates/home.json'), env());
    expect(template.status).toBe(200);
    expect(await template.json()).toMatchObject({ sections: { main: { type: 'home' } } });

    const section = await worker.fetch(adminRequest('/__plugin/admin/views/sections/import.liquid'), env());
    expect(section.status).toBe(200);
    const importSection = await section.text();
    expect(importSection).toContain('import-export.views.import.confirm_import');
    expect(importSection).toContain('name="import_id"');
    expect(importSection).not.toContain('data-contact-import-auto');
    expect(importSection).not.toContain('csvText');
    expect(importSection).toContain('data-import-drop-zone');
    expect(importSection).toContain('src="/admin/plugins/import-export/assets/contact-import-drop.js"');

    const progressSection = await worker.fetch(adminRequest('/__plugin/admin/views/sections/import-progress.liquid'), env());
    const progressTemplate = await progressSection.text();
    expect(progressTemplate).toContain('data-contact-import-auto');
    expect([...progressTemplate.matchAll(/name="([^"]+)"/g)].map(match => match[1])).toEqual(['import_id', 'offset']);

    const typeSection = await worker.fetch(adminRequest('/__plugin/admin/views/sections/type-import.liquid'), env());
    expect(typeSection.status).toBe(200);
    expect(await typeSection.text()).toContain('import-export.views.type_import.apply_missing_types');
  });

  it('also serves views at the direct /__plugin/views/* contract path', async () => {
    const response = await worker.fetch(new Request('https://plugin.local/__plugin/views/templates/import.json'), env());
    expect(response.status).toBe(200);
  });

  it('serves the approved type-import asset', async () => {
    const response = await worker.fetch(new Request('https://plugin.local/assets/type-import.js'), env());
    expect(response.status).toBe(200);
    const script = await response.text();
    expect(script).toContain("/admin/block_types");
    expect(script).toContain("cache: 'no-store'");
    expect(script).toContain("cms-render-payload");
    expect(script).toContain("bodyView?.data?.types");
    expect(script).not.toContain('isSkippedSlug');
    expect(script).not.toContain('typeImportAppliedWithSkips');

    const proxied = await worker.fetch(adminRequest('/__plugin/admin/assets/type-import.js'), env());
    expect(proxied.status).toBe(200);
    expect(proxied.headers.get('content-type')).toContain('text/javascript');
  });

  it.each(['contact-import-drop.js', 'contact-import-auto.js'])('declares and serves %s for CMS approval', async (name) => {
    const path = `/assets/${name}`;
    const manifest = await worker.fetch(new Request('https://plugin.local/__plugin/manifest'), env());
    expect(await manifest.json()).toMatchObject({
      assets: expect.arrayContaining([expect.objectContaining({ path })]),
    });

    const asset = await worker.fetch(new Request(`https://plugin.local${path}`), env());
    const proxied = await worker.fetch(adminRequest(`/__plugin/admin${path}`), env());
    expect(asset.status).toBe(200);
    expect(proxied.status).toBe(200);
    expect(proxied.headers.get('content-type')).toContain('text/javascript');
    expect(await proxied.text()).toBe(await asset.text());
  });

  it('rejects admin calls without the plugin secret', async () => {
    const response = await worker.fetch(new Request('https://plugin.local/__plugin/admin'), env());
    expect(response.status).toBe(403);
  });

  it('renders an approval hint when the CMS denies contact metadata access', async () => {
    const cmsFetch = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({ error: 'forbidden_page_type', page_type: 'contact' }, { status: 403 }),
    );
    vi.stubGlobal('fetch', cmsFetch);
    try {
      const response = await worker.fetch(adminRequest('/__plugin/admin/import/contact'), env());
      expect(cmsFetch).toHaveBeenCalledWith('https://cms.local/__cms/content-meta?types=contact', expect.anything());
      expect(response.headers.get('x-cms-view-path')).toBe('/templates/error.json');
      expect(await response.json()).toMatchObject({
        message: expect.stringContaining('approve Read for All page types'),
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('import confirmation passes', () => {
  it.each([
    { pageType: 'contact', csv: 'name\nAda', hasPreviewRows: true },
    { pageType: 'contact', csv: 'page_type,name\ncontact,Ada\narticle,News', hasPreviewRows: true },
    { pageType: 'contact', csv: 'page_type,name\nunknown,Ada', hasPreviewRows: false },
    { pageType: 'article', csv: 'name\nNews', hasPreviewRows: true },
  ])('waits for explicit confirmation for $pageType and $csv', async ({ pageType, csv, hasPreviewRows }) => {
    vi.stubGlobal('fetch', async (input: string) => {
      expect(new URL(input).pathname).toBe('/__cms/content-meta');
      return Response.json({ ...contactMeta, page_types: ['contact', 'article'] });
    });
    try {
      const request = adminRequest(`/__plugin/admin/import/${pageType}`);
      const response = await worker.fetch(new Request(request, {
        method: 'POST',
        body: new URLSearchParams({ csv }),
      }), env());
      expect(response.headers.get('x-cms-view-path')).toBe('/templates/import.json');
      const review = await response.json();
      expect(review).toMatchObject({ isConfirmImport: true, hasPreviewRows, importId: hasPreviewRows ? expect.any(String) : '' });
      expect(review).not.toHaveProperty('autoImport');
      expect(review).not.toHaveProperty('csvText');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ['new', 1, 0, undefined],
    ['append', 0, 1, undefined],
    ['new-append', 1, 1, undefined],
    ['overwrite', 0, 1, 'After'],
    ['new-overwrite', 1, 1, 'After'],
    ['force-new', 2, 0, undefined],
  ] as const)('reviews the actual changes for %s before confirming', async (mode, newCount, existingCount, newName) => {
    const cmsFetch = vi.fn(async (input: string, init?: RequestInit) => {
      const { pathname } = new URL(input);
      if (pathname === '/__cms/content-meta') return Response.json(contactMeta);
      if (pathname === '/__cms/pages') return Response.json({ pages: [{
        id: 42, name: 'Before', slug: 'original', lect: { status: 'active' },
        tags: [{ id: 8, name: 'Old tag', taxonomy: 'Industry', taxonomy_slug: 'industry' }],
      }] });
      if (pathname === '/__cms/tags/ensure') return Response.json({ tags: [{ taxonomy: 'industry', name: 'New tag', id: 9 }] });
      if (pathname === '/__cms/pages/42') return Response.json({ page: JSON.parse(String(init?.body)) });
      if (pathname === '/__cms/pages/batch') return Response.json({ created: JSON.parse(String(init?.body)).pages, errors: [] });
      throw new Error(`Unexpected CMS route ${pathname}`);
    });
    vi.stubGlobal('fetch', cmsFetch);
    try {
      const request = adminRequest('/__plugin/admin/import/contact', '1', true);
      const response = await worker.fetch(new Request(request, {
        method: 'POST',
        body: new URLSearchParams({ csv: 'id,name,status,tag:Industry\n42,After,,New tag\n,New,draft,New tag', action: mode }),
      }), env());
      const preview = await response.json() as { importId: string; existingRows: Array<{ changes: unknown[] }>; newRows: Array<{ changes: unknown[] }> };
      expect(preview).toMatchObject({ newCount, existingCount, selectedMode: { value: mode } });
      if (newCount) {
        expect(preview.newRows.at(-1)?.changes).toContainEqual({ label: 'status', before: '', after: 'draft' });
      }
      if (existingCount) {
        const changes = preview.existingRows[0].changes;
        expect(changes).toContainEqual({ label: 'tag:Industry', before: 'Old tag', after: newName ? 'New tag' : 'New tag; Old tag' });
        if (newName) {
          expect(changes).toContainEqual({ label: 'name', before: 'Before', after: newName });
          expect(changes).toContainEqual({ label: 'status', before: 'active', after: '' });
        } else {
          expect(changes).toEqual([{ label: 'tag:Industry', before: 'Old tag', after: 'New tag; Old tag' }]);
        }
      }
      const otherMode = mode === 'force-new' ? 'new' : 'force-new';
      const rejected = await confirmImport(preview.importId, { action: otherMode });
      expect(await rejected.json()).toMatchObject({ messageKey: 'import-export.views.error.import_session_review_required' });
      expect(cmsFetch.mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(true);
      const confirmed = await confirmImport(preview.importId);
      expect(decodeURIComponent(confirmed.headers.get('location')!)).toContain(`${newCount} created, ${existingCount} updated`);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('shows field changes to a user without PII reveal, masking personal data', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const { pathname } = new URL(input);
      if (pathname === '/__cms/content-meta') return Response.json({ ...contactMeta, sensitive_fields: { contact: ['email[*].email'] } });
      if (pathname === '/__cms/pages') return Response.json({ pages: [{ id: 42, name: 'Ada', slug: 'ada', lect: { status: 'active', email: [{ email: 'old@example.com' }] } }] });
      throw new Error(`Unexpected CMS route ${pathname}`);
    }));
    try {
      const response = await worker.fetch(new Request(adminRequest('/__plugin/admin/import/contact', '1', false), {
        method: 'POST',
        body: new URLSearchParams({ csv: 'id,status,email[0].email\n42,draft,new@example.com', action: 'overwrite' }),
      }), env());
      const preview = await response.json() as { canRevealPii: boolean; existingRows: Array<{ changes: unknown[] }> };
      expect(preview.canRevealPii).toBe(false);
      expect(preview.existingRows[0].changes).toEqual(expect.arrayContaining([
        { label: 'status', before: 'active', after: 'draft' },
        { label: 'email[0].email', before: '***', after: '***' },
      ]));
      expect(JSON.stringify(preview)).not.toContain('example.com');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('blocks a concurrent or interrupted confirmation from replaying a CMS write', async () => {
    let signalWrite!: () => void;
    let rejectWrite!: (error: Error) => void;
    const writeStarted = new Promise<void>(resolve => { signalWrite = resolve; });
    const write = new Promise<Response>((_resolve, reject) => { rejectWrite = reject; });
    const cmsFetch = vi.fn(async (input: string) => {
      const { pathname } = new URL(input);
      if (pathname === '/__cms/content-meta') return Response.json(contactMeta);
      if (pathname !== '/__cms/pages/batch') throw new Error(`Unexpected CMS request ${pathname}`);
      signalWrite();
      return write;
    });
    vi.stubGlobal('fetch', cmsFetch);
    try {
      const importId = await reviewContact('name\nAda', 'force-new');
      const first = confirmImport(importId, { action: 'force-new' });
      await writeStarted;
      const concurrent = await confirmImport(importId, { action: 'force-new' });
      expect(await concurrent.json()).toMatchObject({ messageKey: 'import-export.views.error.import_session_running' });

      rejectWrite(new DOMException('CMS response was lost', 'TimeoutError'));
      expect(await (await first).json()).toMatchObject({ messageKey: 'import-export.views.error.import_session_interrupted' });
      const retry = await confirmImport(importId, { action: 'force-new' });
      expect(await retry.json()).toMatchObject({ messageKey: 'import-export.views.error.import_session_interrupted' });
      expect(cmsFetch.mock.calls.filter(([url]) => new URL(url).pathname === '/__cms/pages/batch')).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('returns saved progress when two full-size CMS create calls would exceed the proxy deadline', async () => {
    const names = Array.from({ length: 200 }, (_, i) => `Contact ${i + 1}`);
    const csv = ['name', ...names].join('\n');
    const saved: string[] = [];
    const batchSizes: number[] = [];
    let now = Date.now();
    let requestStarted = now;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const { pathname } = new URL(input);
      if (pathname === '/__cms/content-meta') return Response.json(contactMeta);
      if (pathname === '/__cms/pages/batch') {
        const { pages } = JSON.parse(String(init?.body)) as { pages: Array<{ name: string }> };
        now += pages.length * 76;
        if (now - requestStarted >= 15_000) throw new DOMException('Plugin proxy deadline exceeded', 'TimeoutError');
        batchSizes.push(pages.length);
        saved.push(...pages.map(page => page.name));
        return Response.json({ created: pages, errors: [] });
      }
      throw new Error(`Unexpected CMS request ${pathname}`);
    });
    try {
      const importId = await reviewContact(csv, 'force-new');
      const first = await confirmImport(importId, { action: 'force-new' });
      expect(first.headers.get('x-cms-view-path')).toBe('/templates/import-progress.json');
      const progress = await first.json();
      expect(progress).toMatchObject({ importId, offset: 100, totalRows: 200, created: 100, autoImport: true });
      expect(progress).not.toHaveProperty('csvText');
      expect(progress).not.toHaveProperty('mode');
      expect(saved).toEqual(names.slice(0, 100));

      expect((await confirmImport(importId, { offset: '100' }, '2')).headers.get('x-cms-view-path')).toBe('/templates/error.json');
      const replay = await confirmImport(importId, { action: 'force-new' });
      expect(await replay.json()).toMatchObject({ offset: 100, created: 100 });
      requestStarted = now;
      const last = await confirmImport(importId, { offset: '100' });
      expect((await confirmImport(importId, { offset: '100' })).headers.get('location')).toBe(last.headers.get('location'));
      expect(decodeURIComponent(last.headers.get('location')!)).toContain('200 created, 0 updated, 0 skipped');
      expect(batchSizes).toEqual(Array(8).fill(25));
      expect(saved).toEqual(names);
    } finally {
      clock.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('returns a continuation before slow updates exceed the proxy deadline', async () => {
    const csv = 'id,name\n1,Ada\n2,Bea\n3,Chloe\n4,Dina';
    const updated: string[] = [];
    const lookups: string[] = [];
    let now = Date.now();
    let requestStarted = now;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.pathname === '/__cms/content-meta') return Response.json(contactMeta);
      if (url.pathname === '/__cms/pages') {
        const ids = url.searchParams.get('ids')!;
        lookups.push(ids);
        return Response.json({ pages: ids.split(',').map(id => ({ id: Number(id), name: 'Old name' })) });
      }
      if (init?.method === 'PUT') {
        now += 4_500;
        if (now - requestStarted >= 15_000) throw new DOMException('Plugin proxy deadline exceeded', 'TimeoutError');
        updated.push(url.pathname.split('/').at(-1)!);
        return Response.json({ page: {} });
      }
      throw new Error(`Unexpected CMS request ${url.pathname}`);
    });
    try {
      const importId = await reviewContact(csv, 'overwrite');
      const first = await confirmImport(importId, { action: 'overwrite' });
      expect(first.headers.get('x-cms-view-path')).toBe('/templates/import-progress.json');
      expect(await first.json()).toMatchObject({ autoImport: true, offset: 2, totalRows: 4, updated: 2 });
      expect(updated).toEqual(['1', '2']);

      requestStarted = now;
      const last = await confirmImport(importId, { offset: '2' });
      expect(updated).toEqual(['1', '2', '3', '4']);
      expect(lookups).toEqual(['1,2,3,4', '1,2,3,4', '3,4']);
      expect(decodeURIComponent(last.headers.get('location')!)).toContain('0 created, 4 updated, 0 skipped');
    } finally {
      clock.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('leaves tags for rows beyond the current pass to the continuation', async () => {
    const csv = ['name,tag:Industry', ...Array.from({ length: 100 }, (_, i) => `Contact ${i + 1},`), 'Last contact,Technology'].join('\n');
    const requests: string[] = [];
    const savedTags: number[][] = [];
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const { pathname } = new URL(input);
      requests.push(pathname);
      if (pathname === '/__cms/content-meta') return Response.json(contactMeta);
      if (pathname === '/__cms/pages/batch') {
        const { pages } = JSON.parse(String(init?.body)) as { pages: Array<{ tags: number[] }> };
        savedTags.push(...pages.map(page => page.tags));
        return Response.json({ created: pages, errors: [] });
      }
      if (pathname === '/__cms/tags/ensure') {
        expect(JSON.parse(String(init?.body))).toEqual({ tags: [{ taxonomy: 'industry', name: 'Technology' }] });
        return Response.json({ tags: [{ taxonomy: 'industry', name: 'Technology', id: 1 }] });
      }
      throw new Error(`Unexpected CMS request ${pathname}`);
    });
    try {
      const importId = await reviewContact(csv, 'force-new');
      const first = await confirmImport(importId, { action: 'force-new' });
      expect(first.headers.get('x-cms-view-path')).toBe('/templates/import-progress.json');
      expect(await first.json()).toMatchObject({ offset: 100, totalRows: 101, created: 100 });
      expect(requests).not.toContain('/__cms/tags/ensure');

      requests.length = 0;
      const last = await confirmImport(importId, { offset: '100' });
      expect(requests).toEqual(['/__cms/content-meta', '/__cms/tags/ensure', '/__cms/pages/batch']);
      expect(decodeURIComponent(last.headers.get('location')!)).toContain('101 created, 0 updated, 0 skipped');
      expect(savedTags.at(-1)).toEqual([1]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    'name,tag:Interest\nAda,Photography',
    'no,first_name,interest_1\n001,Ada,Photography',
    'no,first_name,tag:Interest\n001,Ada,Photography',
  ])('previews missing taxonomies and creates them on confirmation', async (csv) => {
    const writes: string[] = [];
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const { pathname } = new URL(input);
      if (pathname === '/__cms/content-meta') return Response.json(contactMeta);
      if (pathname === '/__cms/pages') return Response.json({ pages: [], total: 0 });
      writes.push(pathname);
      const body = JSON.parse(String(init?.body));
      if (pathname === '/__cms/taxonomies/ensure') {
        expect(body).toEqual({ names: ['Interest'] });
        return Response.json({ taxonomies: [{ name: 'Interest', slug: 'interest-2' }] });
      }
      if (pathname === '/__cms/tags/ensure') {
        expect(body).toEqual({ tags: [{ taxonomy: 'interest-2', name: 'Photography' }] });
        return Response.json({ tags: [{ taxonomy: 'interest-2', name: 'Photography', id: 23 }] });
      }
      if (pathname === '/__cms/pages/batch') {
        expect(body.pages).toMatchObject([{ name: 'Ada', tags: [23] }]);
        return Response.json({ created: body.pages, errors: [] });
      }
      throw new Error(`Unexpected CMS request ${pathname}`);
    });
    const request = adminRequest('/__plugin/admin/import/contact');
    try {
      const response = await worker.fetch(new Request(request, {
        method: 'POST',
        body: new URLSearchParams({ csv }),
      }), env());
      const preview = await response.json() as { importId: string };
      expect(preview).toMatchObject({ hasMissingTaxonomies: true, missingTaxonomies: ['Interest'] });
      expect(writes).toEqual([]);

      const confirmed = await confirmImport(preview.importId);
      expect(decodeURIComponent(confirmed.headers.get('location')!)).toContain('1 created, 0 updated, 0 skipped');
      expect(writes).toEqual(['/__cms/taxonomies/ensure', '/__cms/tags/ensure', '/__cms/pages/batch']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not provision taxonomies for a contact skipped by the import mode', async () => {
    const fetchCms = vi.fn(async () => Response.json(contactMeta));
    vi.stubGlobal('fetch', fetchCms);
    try {
      const request = adminRequest('/__plugin/admin/import/contact');
      const preview = await worker.fetch(new Request(request, {
        method: 'POST',
        body: new URLSearchParams({ csv: 'name,tag:Interest\nAda,Photography', action: 'append' }),
      }), env());
      expect(await preview.json()).toMatchObject({ importId: '', skippedCount: 1, hasMissingTaxonomies: false });
      expect(fetchCms).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('can confirm again after taxonomy provisioning fails before a contact write', async () => {
    let provisioned = false;
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const { pathname } = new URL(input);
      if (pathname === '/__cms/content-meta') return Response.json(contactMeta);
      if (pathname === '/__cms/taxonomies/ensure') {
        if (!provisioned) return new Response('Not Found', { status: 404 });
        return Response.json({ taxonomies: [{ name: 'Interest', slug: 'interest' }] });
      }
      if (pathname === '/__cms/tags/ensure') return Response.json({ tags: [{ taxonomy: 'interest', name: 'Photography', id: 23 }] });
      if (pathname === '/__cms/pages' && init?.method === 'GET') {
        return Response.json({ pages: [{ id: 42, name: 'Ada', tags: [] }] });
      }
      if (pathname === '/__cms/pages/42' && init?.method === 'PUT') {
        expect(JSON.parse(String(init.body))).toMatchObject({ tags: [23] });
        return Response.json({ page: { id: 42 } });
      }
      throw new Error(`Unexpected CMS request ${pathname}`);
    });
    try {
      const importId = await reviewContact('id,name,tag:Interest\n42,Ada,Photography', 'append');
      const first = await confirmImport(importId, { action: 'append' });
      expect(await first.json()).toMatchObject({ message: expect.stringContaining('Update the destination CMS') });

      provisioned = true;
      const confirmed = await confirmImport(importId, { action: 'append' });
      expect(decodeURIComponent(confirmed.headers.get('location')!)).toContain('0 created, 1 updated, 0 skipped');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('serves bare Liquid snippet names from views/snippets/', async () => {
    for (const path of ['/__plugin/admin/views/import-field-changes.liquid', '/__plugin/views/import-field-changes.liquid']) {
      const response = await worker.fetch(adminRequest(path), env());
      expect(response.status, path).toBe(200);
      expect(await response.text()).toContain('import-export.views.import.review_field_changes');
    }
  });

  it('has no inline styles or <style> blocks in admin Liquid views (CSP compliance)', async () => {
    const { readdir, readFile } = await import('node:fs/promises');
    const { fileURLToPath } = await import('node:url');
    for (const dir of ['sections', 'snippets']) {
      const dirPath = fileURLToPath(new URL(`../views/${dir}/`, import.meta.url).href);
      const files = (await readdir(dirPath)).filter((name) => name.endsWith('.liquid'));
      for (const file of files) {
        const content = await readFile(`${dirPath}${file}`, 'utf8');
        expect(content, `${dir}/${file} must not contain <style>`).not.toMatch(/<style\b/i);
        expect(content, `${dir}/${file} must not contain inline style=`).not.toMatch(/\bstyle\s*=/i);
      }
    }
  });
});

it('grows fast contact creates up to the 100-page CMS limit and backs off after a slow batch', async () => {
  const sizes: number[] = [];
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    if (new URL(input).pathname === '/__cms/content-meta') return Response.json(contactMeta);
    const { pages } = JSON.parse(String(init?.body));
    sizes.push(pages.length);
    now += pages.length === 100 ? 4000 : 100;
    return Response.json({ created: pages, errors: [] });
  });
  try {
    const csv = ['name', ...Array.from({ length: 400 }, (_, i) => 'Contact ' + i)].join('\n');
    const id = await reviewContact(csv, 'force-new');
    for (const offset of [0, 100, 200, 300]) {
      const response = await confirmImport(id, { offset: String(offset) });
      if (offset < 300) expect(await response.json()).toMatchObject({ offset: offset + 100 });
      else expect(decodeURIComponent(response.headers.get('location')!)).toContain('400 created');
    }
    expect(sizes).toEqual([25, 50, 25, 100, 50, 50, 100]);
  } finally {
    clock.mockRestore();
    vi.unstubAllGlobals();
  }
});

it('batches across unchanged contacts and counts partial CMS errors once', async () => {
  const fetcher = vi.fn(async (input: string, init?: RequestInit) => {
    const path = new URL(input).pathname;
    if (path === '/__cms/content-meta') return Response.json(contactMeta);
    if (path === '/__cms/pages') return Response.json({ pages: [1, 2, 3].map(id => ({
      id, lect: id === 2 ? { status: 'keep' } : {},
    })) });
    expect(init?.method).toBe('PATCH');
    expect(new Headers(init?.headers).get('x-acting-user-id')).toBe('1');
    expect(JSON.parse(String(init?.body)).pages).toEqual([
      { id: 1, lect: { status: 'one' } }, { id: 3, lect: { status: 'three' } },
    ]);
    return Response.json({ updated: [{ id: 1 }], errors: [{ index: 1, error: 'not_found' }] });
  });
  vi.stubGlobal('fetch', fetcher);
  try {
    const id = await reviewContact('id,status\n1,one\n2,two\n3,three', 'append');
    const result = await confirmImport(id);
    expect(decodeURIComponent(result.headers.get('location')!)).toContain('0 created, 1 updated, 2 skipped');
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('proves the user to the CMS when an export searches, and never follows a redirect', async () => {
  const calls: Array<{ path: string; init?: RequestInit }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    calls.push({ path: new URL(input).pathname, init });
    return new URL(input).pathname.endsWith('/content-meta') ? Response.json(contactMeta)
      : Response.json({ pages: [], total: 0, pagination: { total: 0, totalPages: 1, currentPage: 1, limit: 500 }, page_types: ['contact'] });
  }));
  try {
    for (const [acting_token, sent] of [['signed', 'signed'], [undefined, null], [5, null]]) {
      calls.length = 0;
      const response = await worker.fetch(new Request('https://plugin.local/__plugin/admin/export-search?page_type=contact&search1=jane&path1=email', {
        headers: { 'x-plugin-secret': SECRET, 'x-cms-user': JSON.stringify({ id: '1', role: 'admin', pii_reveal: true, acting_token }) },
      }), env());
      expect(response.status).toBe(200);
      expect(calls.map((call) => call.path)).toContain('/__cms/pages/search');
      for (const { init } of calls) {
        expect(new Headers(init?.headers).get('x-acting-user-token')).toBe(sent);
        expect(init?.redirect).toBe('manual');
      }
    }
  } finally {
    vi.unstubAllGlobals();
  }
});
