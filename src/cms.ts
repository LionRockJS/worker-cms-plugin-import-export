import { signedCmsFetch } from '@lionrockjs/worker-cms-plugin';
// ============================================================
// Import/Export plugin CMS bridge.
//
// A thin Plugin API client over {CMS_URL}/__cms/* covering exactly what
// generic CSV import/export needs: content metadata (blueprint path specs,
// languages, taxonomies), scoped page listing with tags, target lookup by
// id/slug, tag ensure-by-name, batch create and partial update. The plugin is
// registered with contentTypes.readTypes/writeTypes = ["*"], so an admin
// approval of the wildcard grants it every page type.
// ============================================================

import {
  CmsApiError,
  CmsClient as BaseCmsClient,
  CmsNotConfiguredError,
  type CmsClientEnv,
  type CmsPage as BaseCmsPage,
  type CmsPageInput,
} from '@lionrockjs/worker-cms-plugin';

export { CmsApiError, CmsNotConfiguredError };
export type { CmsPageInput };

/** Manifest id — must equal MANIFEST.id and the CMS-registered plugin id. */
export const PLUGIN_ID = 'import-export';

export interface PageTag {
  id: number;
  name: string;
  taxonomy: string;
  taxonomy_slug: string;
}

export type CmsPage = Omit<BaseCmsPage, 'tags'> & {
  /** Returned when the request sets include_tags (tag objects, not bare ids). */
  tags?: PageTag[];
};

export type BlueprintPathKind = 'scalar' | 'localized' | 'pointer';

/** Optional raw definitions returned by newer CMS hosts for setup exports. */
export interface ContentTypeDefinition {
  name?: string;
  blueprint?: unknown[];
  block_types?: string[];
  block_lists?: string[];
  taxonomy_types?: string[];
  taxonomy_lists?: string[];
}

export interface BlockTypeDefinition {
  name?: string;
  blueprint?: unknown[];
}

export interface ContentMeta {
  page_types: string[];
  languages: string[];
  default_language: string;
  taxonomies: Array<{ name: string; slug: string }>;
  path_specs: Record<string, Array<{ path: string; kind: BlueprintPathKind }>>;
  /** PII/PHI lect paths per type (e.g. `email[*].email`). Absent on hosts that predate it. */
  sensitive_fields?: Record<string, string[]>;
  /** Present when the host exposes raw definitions for cross-environment setup. */
  page_type_definitions?: Record<string, ContentTypeDefinition>;
  block_type_definitions?: Record<string, BlockTypeDefinition>;
}

export interface SearchCriterion {
  term?: string;
  path?: string;
  tags?: string[];
}

export interface SearchQuery {
  criteria: SearchCriterion[];
  page_types?: string[];
  operator?: 'AND' | 'OR' | 'NOT';
  sort?: string;
  order?: 'ASC' | 'DESC';
  limit?: number;
  page?: number;
  include_tags?: boolean;
}

/** GET /__cms/pages page size — the host clamps limit to 500. */
const LIST_PAGE_SIZE = 500;
/** POST /__cms/tags/ensure entries per call (host cap: 200). */
export const ENSURE_TAGS_CHUNK = 200;
/** Keep each CMS create request small enough for the import confirmation budget. */
export const CREATE_BATCH_SIZE = 25;
export const ENSURE_TAXONOMIES_CHUNK = 100;

/** Session-local snapshot. GET /pages orders by updated_at DESC, id DESC. */
export interface ContactSnapshot {
  pages?: Map<number, CmsPage>;
  newest?: string;
}

/** The CMS masked these page types' names and contact details, so nothing may be exported or matched. */
export class HiddenPagesError extends Error {
  constructor(readonly pageTypes: string[], readonly canRevealPii: boolean) {
    super(`The CMS hides names and contact details in these page types: ${pageTypes.join(', ')}. ${canRevealPii
      ? 'Ask an administrator to approve “See real names and contact details” for them under Plugins → Import / Export → Page types.'
      : 'You need permission to reveal personal data to import over their existing pages.'}`);
    this.name = 'HiddenPagesError';
  }
}

/** The pages as they are, or HiddenPagesError when any is masked. No real slug holds asterisks. */
export function assertShown(pages: CmsPage[], canRevealPii: boolean): CmsPage[] {
  const hidden = [...new Set(pages.filter(page => page.slug === '***').map(page => page.page_type ?? ''))].sort();
  if (hidden.length) throw new HiddenPagesError(hidden, canRevealPii);
  return pages;
}

/** The CMS-signed proof of who is using the admin, or null. Opaque; never logged. */
export function actingToken(request: Request): string | null {
  try {
    const user = JSON.parse(request.headers.get('x-cms-user') ?? '') as { acting_token?: unknown } | null;
    return typeof user?.acting_token === 'string' && user.acting_token ? user.acting_token : null;
  } catch {
    return null;
  }
}

export class CmsClient {
  private readonly transport: BaseCmsClient;
  private actingUserId = '';
  private actingUserToken: string | null = null;

  constructor(env: CmsClientEnv) {
    this.transport = new BaseCmsClient({
      cmsUrl: env.CMS_URL,
      pluginSecret: env.PLUGIN_SECRET,
      pluginId: PLUGIN_ID,
      // Every call carries the plugin secret, so a redirect is never followed.
      fetcher: (input, init) => signedCmsFetch(env.PLUGIN_SECRET, input, { ...this.actingRequestInit(init), redirect: 'manual' }),
    });
  }

  /**
   * Forwards the signed-in admin's id so host-side creator/credit attribution works.
   * The token proves it, which the CMS needs before it matches fields labelled as PII.
   */
  actAs(userId: string | number | null | undefined, token: string | null = null): this {
    this.actingUserToken = token;
    this.actingUserId = userId === null || userId === undefined ? '' : String(userId).trim();
    return this;
  }

  private actingRequestInit(init?: RequestInit): RequestInit {
    if (!this.actingUserId) return init ?? {};
    const headers = new Headers(init?.headers);
    headers.set('x-acting-user-id', this.actingUserId);
    if (this.actingUserToken) headers.set('x-acting-user-token', this.actingUserToken);
    return { ...init, headers: Object.fromEntries(headers.entries()) };
  }

  async meta(types: string[] | 'all' = 'all'): Promise<ContentMeta> {
    const query = types === 'all' ? 'all' : types.join(',');
    const path = `/content-meta?types=${encodeURIComponent(query)}`;
    return this.transport.request('GET', path);
  }

  /**
   * Every draft page of a type, paged through the host's 500-row clamp.
   * `count=0` on follow-up pages skips the redundant COUNT scan.
   */
  async listAll(pageType: string, opts: { includeTags?: boolean; snapshot?: ContactSnapshot } = {}): Promise<CmsPage[]> {
    const snapshot = opts.snapshot;
    const pages: CmsPage[] = [];
    let offset = 0;
    let canReuse = Boolean(snapshot?.pages);
    let total = Infinity;
    while (offset < total) {
      const params = new URLSearchParams({
        page_type: pageType,
        limit: String(LIST_PAGE_SIZE),
        offset: String(offset),
      });
      if (opts.includeTags) params.set('include_tags', '1');
      if (offset > 0) params.set('count', '0');
      const path = `/pages?${params.toString()}`;
      const result = await this.transport.request<{ pages: CmsPage[]; total: number }>('GET', path);
      if (snapshot) {
        // Keep only fields used by matchLegacyContacts across passes.
        for (const page of result.pages) {
          const { source, first_name, middle_name, last_name, bio } = page.lect ?? {};
          page.lect = { source, first_name, middle_name, last_name, bio };
        }
      }
      pages.push(...result.pages);
      if (offset === 0) total = result.total;
      if (result.pages.length < LIST_PAGE_SIZE || pages.length >= total) break;
      // Read through the whole timestamp boundary (CMS timestamps have
      // second precision). A missing id / deletion invalidates the count.
      if (canReuse && snapshot?.pages && snapshot.newest && result.pages.at(-1)!.updated_at < snapshot.newest) {
        canReuse = false;
        const merged = new Map(snapshot.pages);
        for (const page of pages) merged.set(page.id, page);
        if (merged.size === total) {
          snapshot.pages = merged;
          snapshot.newest = pages[0].updated_at;
          return [...merged.values()];
        }
      }
      offset += LIST_PAGE_SIZE;
    }
    if (snapshot) {
      snapshot.pages = new Map(pages.map(page => [page.id, page]));
      snapshot.newest = pages[0]?.updated_at;
    }
    return pages;
  }

  /** Import-target lookup: pages of a type matching any of the ids/slugs. */
  async lookup(pageType: string, ids: number[], slugs: string[], opts: { includeTags?: boolean } = {}): Promise<CmsPage[]> {
    const pages: CmsPage[] = [];
    // URLSearchParams emits ASCII, so the encoded length counts bytes even for
    // multilingual slugs. Leave room for the CMS prefix and proxy overhead.
    const fetchPart = async (partIds: number[], partSlugs: string[]): Promise<void> => {
      const params = new URLSearchParams({ page_type: pageType, limit: String(LIST_PAGE_SIZE) });
      if (partIds.length) params.set('ids', partIds.join(','));
      if (partSlugs.length) params.set('slugs', partSlugs.join(','));
      if (opts.includeTags) params.set('include_tags', '1');
      params.set('count', '0');
      const path = `/pages?${params.toString()}`;
      const count = partIds.length + partSlugs.length;
      if (path.length <= 3800 || count === 1) {
        try {
          const result = await this.transport.request<{ pages: CmsPage[] }>('GET', path);
          pages.push(...result.pages);
          return;
        } catch (error) {
          if (!(error instanceof CmsApiError) || error.status !== 414 || count === 1) throw error;
        }
      }
      // Split both lists, including the one-id / one-slug case.
      const idMid = Math.ceil(partIds.length / 2);
      const slugMid = Math.floor(partSlugs.length / 2);
      await fetchPart(partIds.slice(0, idMid), partSlugs.slice(0, slugMid));
      await fetchPart(partIds.slice(idMid), partSlugs.slice(slugMid));
    };
    for (let i = 0; i < Math.max(ids.length, slugs.length); i += 200) {
      await fetchPart(ids.slice(i, i + 200), slugs.slice(i, i + 200));
    }
    return pages;
  }

  /** One page of advanced-search results (criteria semantics match the admin UI). */
  async search(query: SearchQuery): Promise<{ pages: CmsPage[]; total: number; pagination: { totalPages: number; currentPage: number } }> {
    return this.transport.request('POST', '/pages/search', { body: query });
  }

  async ensureContactTaxonomies(names: string[]): Promise<ContentMeta['taxonomies']> {
    const taxonomies: ContentMeta['taxonomies'] = [];
    for (const part of chunk(names, ENSURE_TAXONOMIES_CHUNK)) {
      const result = await this.transport.request<{ taxonomies: ContentMeta['taxonomies'] }>(
        'POST', '/taxonomies/ensure', { body: { names: part } },
      );
      const byName = new Map(result.taxonomies.map(taxonomy => [taxonomy.name, taxonomy]));
      for (const name of part) {
        const taxonomy = byName.get(name);
        if (!taxonomy?.slug) throw new CmsApiError(502, 'taxonomy_missing_from_result', 'POST', '/taxonomies/ensure');
        taxonomies.push(taxonomy);
      }
    }
    return taxonomies;
  }

  /** Ensure tags exist by (taxonomy slug, name); returns their ids. */
  async ensureTags(entries: Array<{ taxonomy: string; name: string }>): Promise<Map<string, number>> {
    const byKey = new Map<string, number>();
    for (const part of chunk(entries, ENSURE_TAGS_CHUNK)) {
      const result = await this.transport.request<{ tags: Array<{ taxonomy: string; name: string; id: number }> }>(
        'POST',
        '/tags/ensure',
        { body: { tags: part } },
      );
      for (const tag of result.tags) byKey.set(tagKey(tag.taxonomy, tag.name), tag.id);
      if (part.some(({ taxonomy, name }) => !byKey.has(tagKey(taxonomy, name)))) {
        throw new CmsApiError(502, 'tag_missing_from_result', 'POST', '/tags/ensure');
      }
    }
    return byKey;
  }

  async batchCreate(pages: CmsPageInput[]): Promise<{ created: CmsPage[]; errors: Array<{ index: number; error: string }> }> {
    return this.transport.request('POST', '/pages/batch', { body: { pages } });
  }

  batchUpdateFields(pages: Array<{ id: number; lect: Record<string, unknown> }>) {
    return this.transport.batchUpdatePages(pages);
  }

  async update(id: number, input: CmsPageInput & { tags?: number[] }): Promise<CmsPage> {
    const path = `/pages/${id}`;
    const { page } = await this.transport.request<{ page: CmsPage }>('PUT', path, { body: input });
    return page;
  }
}

export function tagKey(taxonomySlug: string, name: string): string {
  return `${taxonomySlug}\u0000${name}`;
}

export function chunk<T>(values: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}
