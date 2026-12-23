import { DurableObject } from 'cloudflare:workers';
import { applyImportPass, importErrorView, importProgressView, importSessionErrorView, type ImportCache, type ImportProgress } from './admin';
import { CmsClient } from './cms';
import type { CsvImportMode } from './csv';
import { IMPORT_SOURCE_MAX_BYTES, ImportValidationError } from './import-upload';

const SESSION_TTL_MS = 60 * 60 * 1000;
const CHUNK_BYTES = 1024 * 1024;

interface Session {
  expiresAt: number;
  chunks: number;
  format?: 'rows';
  mode?: CsvImportMode;
  progress?: ImportProgress;
  writing?: boolean;
}

interface Confirmation {
  CMS_URL?: string;
  PLUGIN_SECRET?: string;
  userId: string;
  /** The CMS's signed proof of who is confirming. Used for this pass and never stored. */
  actingToken: string | null;
  canRevealPii: boolean;
  pageType: string;
  importId: string;
  offset: number;
  mode?: string;
}

export class ImportSession extends DurableObject<{ VIEWS: Fetcher }> {
  #running = false;
  #cache: ImportCache = {};

  async stage(csv: string, mode?: CsvImportMode, format?: 'rows'): Promise<void> {
    const storage = this.ctx.storage;
    this.#cache = {};
    const expiresAt = Date.now() + SESSION_TTL_MS;
    const bytes = new TextEncoder().encode(csv);
    if (bytes.length > IMPORT_SOURCE_MAX_BYTES) throw new ImportValidationError('The normalized import exceeds 20 MB. Split it into smaller files.');
    const chunks = Math.ceil(bytes.length / CHUNK_BYTES);
    await storage.setAlarm(expiresAt);
    storage.transactionSync(() => {
      for (let i = 0; i < chunks; i++) {
        storage.kv.put(`csv:${i}`, bytes.slice(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES));
      }
      storage.kv.put('session', { expiresAt, chunks, mode, format } satisfies Session);
    });
  }

  readSource(): string | null {
    const session = this.ctx.storage.kv.get<Session>('session');
    if (!session || session.mode || session.expiresAt <= Date.now()) return null;
    return this.#loadSource(session.chunks);
  }

  #loadSource(chunks: number): string {
    const decoder = new TextDecoder();
    let csv = '';
    for (let i = 0; i < chunks; i++) {
      csv += decoder.decode(this.ctx.storage.kv.get<Uint8Array>(`csv:${i}`), { stream: true });
    }
    return csv + decoder.decode();
  }

  async confirm(input: Confirmation): Promise<Response> {
    const { pageType, importId, offset } = input;
    const views = this.env.VIEWS;
    const storage = this.ctx.storage;
    const session = storage.kv.get<Session>('session');
    if (!session || session.expiresAt <= Date.now()) return importSessionErrorView(views, 'expired');
    if (this.#running) return importSessionErrorView(views, 'running');
    if (session.writing) return importSessionErrorView(views, 'interrupted');
    if (session.progress && (!session.chunks || offset !== session.progress.offset)) {
      return importProgressView(views, pageType, importId, session.progress);
    }
    if (!session.mode || (input.mode !== undefined && input.mode !== session.mode)) return importSessionErrorView(views, 'review_required');
    if (offset !== (session.progress?.offset ?? 0)) return importSessionErrorView(views, 'review_required');

    this.#running = true;
    try {
      session.expiresAt = Date.now() + SESSION_TTL_MS;
      storage.kv.put('session', session);
      await storage.setAlarm(session.expiresAt);
      const load = () => this.#loadSource(session.chunks);
      if (session.format === 'rows') this.#cache.rows ??= JSON.parse(load());
      const cms = new CmsClient(input).actAs(input.userId, input.actingToken);
      const mode = session.mode;
      const progress = await applyImportPass(cms, pageType, this.#cache, load, mode, session.progress, input.canRevealPii, async () => {
        if (session.writing) return;
        // If the Worker loses the response to a CMS write, replaying this pass
        // could duplicate pages, especially in Force new mode.
        session.writing = true;
        storage.kv.put('session', session);
        await storage.sync();
      });
      storage.transactionSync(() => {
        if (progress.offset >= progress.totalRows) {
          for (let i = 0; i < session.chunks; i++) storage.kv.delete(`csv:${i}`);
          session.chunks = 0;
          this.#cache = {};
        }
        storage.kv.put('session', { ...session, mode, progress, writing: false });
      });
      return importProgressView(views, pageType, importId, progress);
    } catch (error) {
      if (session.writing) return importSessionErrorView(views, 'interrupted');
      return importErrorView(views, error);
    } finally {
      this.#running = false;
    }
  }

  async alarm(): Promise<void> {
    const storage = this.ctx.storage;
    const session = storage.kv.get<Session>('session');
    if (session && session.expiresAt > Date.now()) {
      await storage.setAlarm(session.expiresAt);
    } else {
      this.#cache = {};
      await storage.deleteAll();
    }
  }
}
