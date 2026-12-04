import { WorkerEntrypoint } from 'cloudflare:workers';
import type { ImportSession } from './import-session';
import { ImportValidationError, readImportSheets } from './import-upload';

interface ImportFileScope {
  tenant: string;
  plugin: string;
  user: string;
  target: string;
}

interface ImportFileEnv {
  IMPORT_SESSIONS: DurableObjectNamespace<ImportSession>;
}

/** Internal service binding for plugins that own their matching and write rules. */
export class ImportFiles extends WorkerEntrypoint<ImportFileEnv> {
  async readWorkbook(name: string, data: ArrayBuffer) {
    try {
      return { sheets: await readImportSheets(new File([data], name)) } as const;
    } catch (error) {
      if (error instanceof ImportValidationError) return { error: error.message } as const;
      throw error;
    }
  }

  async stageSource(scope: ImportFileScope, csv: string): Promise<string> {
    const id = crypto.randomUUID();
    await this.#session(scope, id).stage(csv);
    return id;
  }

  async readSource(scope: ImportFileScope, id: string): Promise<string | null> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) return null;
    return this.#session(scope, id).readSource();
  }

  #session({ tenant, plugin, user, target }: ImportFileScope, id: string) {
    return this.env.IMPORT_SESSIONS.getByName(JSON.stringify(['source', tenant, plugin, user, target, id]));
  }
}
