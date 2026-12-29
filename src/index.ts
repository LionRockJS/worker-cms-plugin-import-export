// ============================================================
// Worker CMS plugin — generic CSV import / export.
//
// Extracted from the host CMS (its /admin/pages/import-v2, /admin/pages/export
// and /admin/advanced-search-export routes) so the host stays lean. The CMS
// proxies /admin/plugins/import-export/<rest> to /__plugin/admin/<rest> here;
// all page data flows back through the host Plugin API at {CMS_URL}/__cms/*.
//
// The manifest declares contentTypes.readTypes/writeTypes = ["*"]: after an
// admin approves the wildcard under Plugins → import-export → Page types, the
// plugin can export and import every page type on the site.
// ============================================================

import {
  handleTenantEnroll,
  handleTenantRevoke,
  requireTenant,
  serveViewAsset,
  tenantClientEnv,
  type TenantRegistryEnv,
} from '@lionrockjs/worker-cms-plugin';
import { handleAdmin, type AdminEnv } from './admin';
import MANIFEST from './manifest.json';

export { ImportSession } from './import-session';
export { ImportFiles } from './import-files';

interface PluginEnv extends AdminEnv, TenantRegistryEnv {
  CF_VERSION_METADATA?: WorkerVersionMetadata;
}

export default {
  async fetch(request: Request, env: PluginEnv): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/__plugin/tenants/enroll') {
      return handleTenantEnroll(request, env, { pluginId: MANIFEST.id });
    }
    if (path === '/__plugin/tenants/revoke') {
      return handleTenantRevoke(request, env);
    }

    if (path === '/__plugin/manifest') {
      return Response.json({
        ...MANIFEST,
        ...(env.CF_VERSION_METADATA ? { workerVersion: env.CF_VERSION_METADATA } : {}),
      });
    }

    // Static assets are fetched by the CMS from the plugin's declared asset
    // paths after an administrator approves them in Plugins → Assets.
    if (path.startsWith('/assets/')) {
      return serveViewAsset(env.VIEWS, path);
    }

    // Plugin-owned view templates, served to the CMS's composite view resolver.
    if (path.startsWith('/__plugin/views/')) {
      const assetPath = path.slice('/__plugin/views'.length) || '/';
      return serveViewAsset(env.VIEWS, assetPath, { bareLiquidSnippets: true });
    }

    if (path.startsWith('/__plugin/admin')) {
      // Authenticate against the tenant registry: the host's `x-cms-tenant`
      // header selects the KV record and `x-cms-signature` must match THAT
      // record's secret. Single-tenant installs (CMS_URL + PLUGIN_SECRET env,
      // no KV) resolve to one synthesized tenant, so this stays backward
      // compatible. tenantClientEnv overlays the tenant's CMS_URL/PLUGIN_SECRET
      // so handleAdmin's CmsClient binds to the right CMS.
      const tenant = await requireTenant(request, env);
      if (tenant instanceof Response) return tenant;
      return handleAdmin(request, tenantClientEnv(env, tenant), url);
    }

    return new Response('not found', { status: 404 });
  },
};

export { CmsReplay } from '@lionrockjs/worker-cms-plugin';
