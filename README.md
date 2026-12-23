# worker-cms-plugin-import-export

CSV and workbook import / export for Workers CMS, extracted from the host CMS so the core
stays lean. Page data flows through the host Plugin API at `{CMS_URL}/__cms/*`;
type setup writes use the destination CMS's
authenticated type-admin routes.

## Features

- **Workbook uploads**: CSV, XLSX and XLS imports read every populated sheet, preserving formatted identifiers such as leading-zero contact numbers. Fields absent from a sheet stay untouched during replacement; explicit blank cells follow the selected mode.
- **Legacy Eventuai contacts**: contact imports automatically recognize legacy columns, with an explicit format selector for ambiguous files. Numbered companies, emails, phones and assistants, multilingual names, biographies, business cards, remark files, tags and event history map to current contact fields. Unmapped columns are retained under `legacy_import`. Repeated unmapped columns are kept separately; repeated contact fields are rejected. Matching uses existing IDs/contact numbers first, then exact source and name (with bio disambiguation); duplicate or ambiguous targets fail before writes. Preview shows changed values and identifies existing values that replacement would overwrite. All six import modes remain available.
- **vCards**: contact uploads accept UTF-8 vCard files, including folded lines and common names, email, phone, address and organization fields. Convert older quoted-printable/base64 vCards to UTF-8 before uploading.
- Upload limits: 10 MB per file, 100 sheets, 50,000 rows per workbook and 512 columns per sheet; normalized preview data is capped at 20 MB.

- **Export** any page type (or every type at once) to CSV: one column per blueprint
  field (localized fields expand per language, e.g. `name.en`), columns discovered from
  page data, plus one `tag:<taxonomy>` column per taxonomy and explicit `page_type` /
  `block_type` metadata columns. Numeric-looking cells are
  `="…"`-armored and formula triggers are neutralized (CSV-injection guard).
- **Type setup export**: download `content-types-export-*.json` from the plugin home
  to inventory page types, structured block types, field paths, languages, and taxonomies
  before importing into another environment. Hosts that expose raw type definitions also
  include the original blueprints in this file.
- **Type setup import**: upload that JSON on the plugin home to review and create missing
  database-defined block/page types in the destination. Block types are created first so page
  block lists can resolve. Existing config, plugin, and database definitions are skipped and
  never overwritten; languages and taxonomies are reported but are not changed by this feature.
- **Advanced-search export**: accepts the exact query string of the admin
  advanced-search page (`search1`/`path1`/`tags1`…, `operator`, `page_type`, `sort`,
  `order`) at `…/export-search`, so the host links its "Export CSV" button here.
- **Import** with preview: rows are matched to existing pages by `id` (preferred) or
  `slug`, previewed as create/update tables, then applied with one of six modes
  (new only, fill blanks, replace fields, force-new, …) — the same semantics the host's
  built-in importer had. Contact imports preview missing taxonomies referenced by
  tag columns. Confirmation creates the taxonomies as needed, then creates or reuses
  the tags and attaches them to the contacts. Large files apply in budgeted
  passes with a "Continue import" step so a single request never blows the Worker
  subrequest cap. Review waits for explicit confirmation. A Durable Object stages
  the upload for confirmation and continuation, deletes the source when the import
  completes, and expires idle sessions after an hour.
- **Multi-type imports**: each row's `page_type` column overrides the import page's
  type — matching, blueprint columns and creation all follow the row's own type, so an
  "Export all page types" file round-trips through "Import all page types". Rows with
  a missing or unknown `page_type` are skipped (a typo can never mint a junk type) and
  reported on the preview screen.
- Structured block fields and `block_type` metadata are preserved when their columns are
  present in the CSV, including fields discovered from stored lect data.

After importing the type setup, use **Import all page types** for the CSV. Rows with missing or
unknown `page_type` remain skipped and are reported rather than being created under an unintended
type. The type bulk action requires the destination CMS's `pagetype:write` and `blocktype:write`
permissions (the native fallback forms use the same permissions). Approve the plugin's
**Type setup importer** asset under Plugins → import-export → Assets; individual native forms are
also available on the review screen if the asset has not been approved yet.

## Share import files with other plugins

The named `ImportFiles` Worker service lets domain plugins reuse CSV and Excel
decoding and review storage. Bind to `worker-cms-plugin-import-export` with
`entrypoint = "ImportFiles"`. Call `readWorkbook(name, bytes)` for decoded
sheets. After building the domain preview, call `stageSource(scope, csv)` and
put the returned ID in the confirm form. On confirm or continuation, call
`readSource(scope, id)`; an unknown or expired ID returns `null`.

Build the scope in the caller from the authenticated CMS tenant and user,
the calling plugin, and the import target. Sources expire after one hour.
The caller owns its authorization, row mapping, matching, review and writes.
Events uses this service for both event and guest-list imports.

## Setup

1. Deploy: `npm install && npm run deploy`, then `wrangler secret put PLUGIN_SECRET`.
2. Register the Worker HTTPS URL in the CMS admin (**Plugins → Register**) and
   configure this plugin's dedicated shared secret.
3. **Approve the wildcard page-type access**: Plugins → import-export → Page types →
   approve `*` for read and write. Without this every call returns
   `forbidden_page_type`.
4. **Approve the Type setup importer asset**: Plugins → import-export → Assets → approve
   `type-import.js`. The review screen still includes individual native forms if you skip this.
   Approve **Contact import drag and drop** (`contact-import-drop.js`) to enable the drop
   zone on the contact import page. The file picker is available before approval.
   Approve **Automatic contact import** (`contact-import-auto.js`) to continue later
   contact import batches immediately after confirmation. Reapprove this asset after
   updating the script. Pause takes effect after any in-flight batch finishes.
   Without approval, use Continue on each progress page.
5. **Approve real contact details** for each page type that holds them, such as `contact`
   or `guest`: Plugins → import-export → Page types → **See real names and contact
   details**. See below.
6. The sidebar gains an "Import / Export" entry under Settings. The host's per-list
   Import/Export buttons and the advanced-search "Export CSV" button link here
   automatically when the plugin is registered.

### Hidden names and contact details

The CMS sends `***` instead of names, emails and phone numbers until an administrator
approves that page type for this plugin, and the signed-in user has `pii:reveal`.

- **Export** needs `pii:reveal`. If any page in the export is hidden, no file is written
  and the message names the page types to approve.
- **Import** onto existing pages stops the same way, because hidden people cannot be
  matched and would be added twice. Adding new people still works.
- **Files that contain `***`** came from an export made while values were hidden. A file
  with a hidden name or slug is refused, so export it again. Any other `***` cell is
  skipped and the stored value stays. Health details (`phi` fields) are always exported
  as `***`.

Access: admins always; other roles need BOTH the CMS-side `plugin:access`
permission and this plugin's `import-export:use` permission, granted per role in
the CMS admin.

This plugin previously declared the host's built-in `content:import` as its
access permission, which meant every editor could reach it — and it holds
wildcard (`*`) read/write page-type access. The CMS now accepts only permissions
namespaced to the declaring plugin's own manifest id, so access here is granted
deliberately rather than inherited from a core permission.

Local dev: copy `.dev.vars.example` to `.dev.vars`; `PLUGIN_SECRET` must match
this plugin's registered secret. The manifest is `trusted-ui` + `autoTenant`,
so a deployed CMS Connect action enrolls the Worker into `TENANTS` KV. The
`CMS_URL` + `PLUGIN_SECRET` variables remain a single-tenant fallback; no host
service binding or `PLUGINS` list is required for URL transport.

### Multi-tenant (one Worker, several CMS hosts)

One deployed plugin Worker can serve many CMS installs. Each connected CMS is a
*tenant* — a `tenant:<canonical-origin>` record in the `TENANTS` KV namespace holding
that host's own `{ secret, cmsUrl }`. The host sends its canonical origin in the
`x-cms-tenant` header; the plugin verifies `x-plugin-secret` against **that** tenant's
record, so each CMS is isolated to its own pairwise secret and URL.

```sh
npm run kv:setup                # create the TENANTS namespace + write its id into wrangler.toml
npm run kv:setup:preview        # (optional) preview namespace for `wrangler dev`
npm run tenant:add -- https://cms1.example.com   # register a tenant (prints its secret)
npm run tenant:add -- https://cms2.example.com --url https://api.cms2.example.com
npm run kv:list                 # list registered tenants
npm run deploy
```

`tenant:add` generates a random shared secret and prints it once — set the same value on
that host under Plugins → import-export → Edit → Shared secret. Pass `--secret <value>`
to supply your own, `--local` to write to the `wrangler dev` KV, `--preview` for the
preview namespace, `--dry-run` to preview without writing.

Single-tenant installs skip all of this: set `CMS_URL` + `PLUGIN_SECRET` (env / `wrangler
secret` / `.dev.vars`) and the plugin synthesizes one tenant with no KV needed — the
`TENANTS` binding can be left unconfigured.

## Notes

- The legacy JSON import (`/admin/pages/import/:type` textarea) was **not** ported —
  batch-create via the Plugin API covers the use case; open an issue if you relied on
  its uuid-upsert behavior.
- Type setup import requires the destination CMS's runtime content-types feature and an
  operator with `pagetype:write` / `blocktype:write`; it does not install missing CMS
  features or create taxonomies/languages.
- Requires host CMS ≥ the version that ships `GET /__cms/content-meta`,
  `POST /__cms/tags/ensure`, and the `ids`/`slugs`/`include_tags` parameters on
  `GET /__cms/pages` (added together with this plugin's extraction).
- Automatic taxonomy creation for contact imports requires a destination CMS with
  `POST /__cms/taxonomies/ensure` and explicit approval of the **Create taxonomies** capability under **Plugins → Import / Export → Page types**. Contact writes still require their own page-type approval.

## Self-host next to the CMS (workerd)

For a self-hosted CMS, running the plugin on the same server removes the
internet round trip on every `/__cms/*` call. [`scripts/build-workerd.mjs`](scripts/build-workerd.mjs)
bundles the worker and writes a standalone `config.capnp` from
[`wrangler.selfhost.toml`](wrangler.selfhost.toml) (Node and Miniflare run only
while building; add `--no-bundle` to reuse the last bundle), and
[`scripts/workerd.sh`](scripts/workerd.sh) keeps plain workerd running.

```bash
npm ci
npm run selfhost:build   # bundle + write config.capnp (private, gitignored)
npm run selfhost         # serve on 127.0.0.1:8808, cron socket on 127.0.0.1:8809
```

`HOST`, `PORT` and `CRON_PORT` go in `.env`; secrets (`PLUGIN_SECRET` (if using single-tenant fallback)) in `.dev.vars`.
Regenerate with `npm run selfhost:build` after any code, config or secret change,
then restart (or `kill -USR2` the script to restart workerd in place). Local
state lives in `.wrangler/state/v3`; back it up.

1. **Reach the plugin from the CMS.** Register it in Admin → Plugins as
   `http://localhost:8808` (and add `localhost:8808=host.docker.internal:8808`
   to the CMS's `LOCAL_PLUGIN_ROUTES`, with `HOST=172.17.0.1` in `.env`), or
   serve it behind HTTPS on a public hostname.
2. **Move the tenant record.** If this plugin was previously enrolled on Cloudflare, copy its record with workerd stopped (or re-enroll from the CMS):

   ```bash
   # where Cloudflare credentials are available, using wrangler.toml:
   npx wrangler kv key get --remote --binding TENANTS "tenant:https://cms.example.com" > tenant.json
   # on the server:
   npx wrangler kv key put --local -c wrangler.selfhost.toml --binding TENANTS \
     "tenant:https://cms.example.com" "$(cat tenant.json)" && rm tenant.json
   ```
3. **Call the CMS directly.** Put the CMS's public origin and its local
   listening address in `.env`, then regenerate:

   ```bash
   CMS_ORIGIN=https://cms.example.com
   CMS_LOCAL_ADDRESS=127.0.0.1:8787
   ```

   Calls to that origin then go straight to the local port with
   `CF-Connecting-IP: 127.0.0.1`.
4. **Keep it running**, for example with systemd:

   ```ini
   [Service]
   WorkingDirectory=/var/www/worker-cms-plugins/import-export
   EnvironmentFile=/var/www/worker-cms-plugins/import-export/.env
   Environment=CRON_SECONDS=0
   ExecStart=/var/www/worker-cms-plugins/import-export/scripts/workerd.sh
   Restart=always
   ```

Differences from Cloudflare:

- **`IMPORT_SESSIONS` Durable Object** state lives in `.wrangler/state/v3` alongside `TENANTS` KV.
- **Outbound fetches reach public addresses only**, apart from the `CMS_LOCAL_ADDRESS` route.
