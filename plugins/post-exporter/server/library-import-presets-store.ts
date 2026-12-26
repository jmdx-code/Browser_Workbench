import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { PluginSqliteDatabase } from '../../../src/shared/plugin-sdk.js';
import { asInt, asStr } from './library-store-schema.js';

export const LIBRARY_IMPORT_PRESETS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS library_import_presets (
  id TEXT PRIMARY KEY,
  account_scope TEXT NOT NULL,
  directory_id TEXT NOT NULL,
  name TEXT NOT NULL,
  preset_kind TEXT NOT NULL DEFAULT 'custom',
  is_builtin INTEGER NOT NULL DEFAULT 0,
  config_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_library_import_presets_scope
  ON library_import_presets(account_scope, directory_id, is_builtin DESC, created_at_ms ASC);
`;

export const ImportPresetFieldGroupSchema = z.enum(['audio', 'zh', 'both', 'ocr', 'all']);
export type ImportPresetFieldGroup = z.infer<typeof ImportPresetFieldGroupSchema>;

export const ImportPresetAudioProviderSchema = z.enum([
  'sim_notebooklm',
  'sim_colab_whisper',
  'prod_colab_notebooklm',
]);
export type ImportPresetAudioProvider = z.infer<typeof ImportPresetAudioProviderSchema>;

export const ImportPresetTranslationProviderSchema = z.enum([
  'sim_google',
  'sim_ai_studio',
  'prod_ai_studio',
]);
export type ImportPresetTranslationProvider = z.infer<typeof ImportPresetTranslationProviderSchema>;

export const ImportPresetOcrProviderSchema = z.enum(['sim_lens', 'prod_google_lens']);
export type ImportPresetOcrProvider = z.infer<typeof ImportPresetOcrProviderSchema>;

export const ImportPresetThinkingLevelSchema = z.enum(['Minimal', 'Low', 'Medium', 'High']);
export type ImportPresetThinkingLevel = z.infer<typeof ImportPresetThinkingLevelSchema>;

export const ImportPresetConfigSchema = z
  .object({
    recentDays: z.number().int().min(1).max(3650).default(7),
    maxCount: z.number().int().min(1).max(2000).default(30),
    minLikes: z.number().int().min(0).max(100_000_000).default(0),
    historyBackfillMode: z.boolean().default(false),
    translateWithAiOnly: z.boolean().default(false),
    autoTriggerBackfill: z.boolean().default(false),
    minLikesForAudio: z.number().int().min(0).max(100_000_000).default(0),
    fieldGroup: ImportPresetFieldGroupSchema.default('both'),
    audioProvider: ImportPresetAudioProviderSchema.default('prod_colab_notebooklm'),
    translationProvider: ImportPresetTranslationProviderSchema.default('prod_ai_studio'),
    ocrProvider: ImportPresetOcrProviderSchema.default('prod_google_lens'),
    aiStudioModelId: z.string().trim().max(160).default(''),
    aiStudioThinkingLevel: ImportPresetThinkingLevelSchema.default('Low'),
    skipVideoCoverOcrWhenAudioEnabled: z.boolean().default(true),
    autoCreateUnlinked: z.boolean().default(true),
  })
  .strict();
export type ImportPresetConfig = z.infer<typeof ImportPresetConfigSchema>;

/**
 * Strict zero-default patch schema for partial preset updates.
 * Every field is `.optional()` with ZERO `.default()` so omitted fields never overwrite saved values.
 */
export const ImportPresetConfigPatchSchema = z
  .object({
    recentDays: z.number().int().min(1).max(3650).optional(),
    maxCount: z.number().int().min(1).max(2000).optional(),
    minLikes: z.number().int().min(0).max(100_000_000).optional(),
    historyBackfillMode: z.boolean().optional(),
    translateWithAiOnly: z.boolean().optional(),
    autoTriggerBackfill: z.boolean().optional(),
    minLikesForAudio: z.number().int().min(0).max(100_000_000).optional(),
    fieldGroup: ImportPresetFieldGroupSchema.optional(),
    audioProvider: ImportPresetAudioProviderSchema.optional(),
    translationProvider: ImportPresetTranslationProviderSchema.optional(),
    ocrProvider: ImportPresetOcrProviderSchema.optional(),
    aiStudioModelId: z.string().trim().max(160).optional(),
    aiStudioThinkingLevel: ImportPresetThinkingLevelSchema.optional(),
    skipVideoCoverOcrWhenAudioEnabled: z.boolean().optional(),
    autoCreateUnlinked: z.boolean().optional(),
  })
  .strict();
export type ImportPresetConfigPatch = z.infer<typeof ImportPresetConfigPatchSchema>;

export const SaveImportPresetRequestSchema = z
  .object({
    directoryId: z.string().trim().min(1).max(120),
    id: z.string().trim().min(1).max(120).optional(),
    name: z.string().trim().min(1).max(80).optional(),
    presetKind: z.string().trim().min(1).max(60).optional(),
    config: ImportPresetConfigPatchSchema.optional(),
  })
  .strict();

export const ResetImportPresetsRequestSchema = z
  .object({
    directoryId: z.string().trim().min(1).max(120),
    id: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

export function stripUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      (out as Record<string, unknown>)[k] = v;
    }
  }
  return out;
}

export function mergeImportPresetConfig(
  base: ImportPresetConfig,
  patch: ImportPresetConfigPatch,
): ImportPresetConfig {
  return ImportPresetConfigSchema.parse({
    ...base,
    ...stripUndefined(patch),
  });
}

export type BuiltinImportPresetKind = 'daily_fast' | 'high_likes_audio' | 'history_deep';

export interface BuiltinImportPresetTemplate {
  readonly presetKind: BuiltinImportPresetKind;
  readonly name: string;
  readonly order: number;
  readonly config: ImportPresetConfig;
}

export const BUILTIN_IMPORT_PRESETS: readonly BuiltinImportPresetTemplate[] = [
  {
    presetKind: 'daily_fast',
    name: '日常极速增量',
    order: 0,
    config: ImportPresetConfigSchema.parse({
      recentDays: 7,
      maxCount: 30,
      minLikes: 0,
      historyBackfillMode: false,
      translateWithAiOnly: false,
      autoTriggerBackfill: false,
      minLikesForAudio: 0,
      fieldGroup: 'zh',
      audioProvider: 'prod_colab_notebooklm',
      translationProvider: 'prod_ai_studio',
      ocrProvider: 'prod_google_lens',
      aiStudioModelId: '',
      aiStudioThinkingLevel: 'Low',
      skipVideoCoverOcrWhenAudioEnabled: true,
      autoCreateUnlinked: true,
    }),
  },
  {
    presetKind: 'high_likes_audio',
    name: '高赞精采补音频',
    order: 1,
    config: ImportPresetConfigSchema.parse({
      recentDays: 7,
      maxCount: 30,
      minLikes: 0,
      historyBackfillMode: false,
      translateWithAiOnly: false,
      autoTriggerBackfill: true,
      minLikesForAudio: 500,
      fieldGroup: 'all',
      audioProvider: 'prod_colab_notebooklm',
      translationProvider: 'prod_ai_studio',
      ocrProvider: 'prod_google_lens',
      aiStudioModelId: '',
      aiStudioThinkingLevel: 'Low',
      skipVideoCoverOcrWhenAudioEnabled: true,
      autoCreateUnlinked: true,
    }),
  },
  {
    presetKind: 'history_deep',
    name: '历史深挖',
    order: 2,
    config: ImportPresetConfigSchema.parse({
      recentDays: 30,
      maxCount: 200,
      minLikes: 100,
      historyBackfillMode: true,
      translateWithAiOnly: false,
      autoTriggerBackfill: false,
      minLikesForAudio: 0,
      fieldGroup: 'all',
      audioProvider: 'prod_colab_notebooklm',
      translationProvider: 'prod_ai_studio',
      ocrProvider: 'prod_google_lens',
      aiStudioModelId: '',
      aiStudioThinkingLevel: 'Low',
      skipVideoCoverOcrWhenAudioEnabled: true,
      autoCreateUnlinked: true,
    }),
  },
];

export interface LibraryImportPresetRecord {
  readonly id: string;
  readonly accountScope: string;
  readonly directoryId: string;
  readonly name: string;
  readonly presetKind: string;
  readonly isBuiltin: boolean;
  readonly config: ImportPresetConfig;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

function buildBuiltinPresetId(
  accountScope: string,
  directoryId: string,
  presetKind: BuiltinImportPresetKind,
): string {
  const hash = createHash('sha1')
    .update(`${accountScope}\0${directoryId}\0${presetKind}`)
    .digest('hex')
    .slice(0, 14);
  return `preset_bi_${hash}`;
}

function parsePresetConfigSafe(raw: unknown): ImportPresetConfig {
  if (typeof raw !== 'string') return ImportPresetConfigSchema.parse({});
  try {
    const parsed = ImportPresetConfigSchema.safeParse(JSON.parse(raw) as unknown);
    return parsed.success ? parsed.data : ImportPresetConfigSchema.parse({});
  } catch {
    return ImportPresetConfigSchema.parse({});
  }
}

function mapPresetRow(row: Record<string, unknown>): LibraryImportPresetRecord {
  return {
    id: asStr(row.id),
    accountScope: asStr(row.account_scope),
    directoryId: asStr(row.directory_id),
    name: asStr(row.name),
    presetKind: asStr(row.preset_kind, 'custom'),
    isBuiltin: asInt(row.is_builtin, 0) === 1,
    config: parsePresetConfigSafe(row.config_json),
    createdAtMs: asInt(row.created_at_ms, 0),
    updatedAtMs: asInt(row.updated_at_ms, 0),
  };
}

export class PostLibraryImportPresetsStore {
  constructor(private readonly db: PluginSqliteDatabase) {
    this.db.exec(LIBRARY_IMPORT_PRESETS_SCHEMA_SQL);
  }

  ensureBuiltinPresets(accountScope: string, directoryId: string, nowMs = Date.now()): void {
    const existingRows = this.db
      .prepare(
        `SELECT preset_kind FROM library_import_presets
         WHERE account_scope = ? AND directory_id = ? AND is_builtin = 1`,
      )
      .all(accountScope, directoryId);
    const existingKinds = new Set(existingRows.map((r) => asStr(r.preset_kind)).filter(Boolean));
    if (existingKinds.size >= BUILTIN_IMPORT_PRESETS.length) return;

    const insStmt = this.db.prepare(
      `INSERT OR IGNORE INTO library_import_presets (
        id, account_scope, directory_id, name, preset_kind, is_builtin, config_json, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    );
    for (const tmpl of BUILTIN_IMPORT_PRESETS) {
      if (existingKinds.has(tmpl.presetKind)) continue;
      const id = buildBuiltinPresetId(accountScope, directoryId, tmpl.presetKind);
      const createdAtMs = nowMs + tmpl.order;
      insStmt.run(
        id,
        accountScope,
        directoryId,
        tmpl.name,
        tmpl.presetKind,
        JSON.stringify(tmpl.config),
        createdAtMs,
        createdAtMs,
      );
    }
  }

  listPresets(accountScope: string, directoryId: string): LibraryImportPresetRecord[] {
    this.ensureBuiltinPresets(accountScope, directoryId);
    const rows = this.db
      .prepare(
        `SELECT * FROM library_import_presets
         WHERE account_scope = ? AND directory_id = ?
         ORDER BY is_builtin DESC, created_at_ms ASC, updated_at_ms DESC`,
      )
      .all(accountScope, directoryId);
    return rows.map(mapPresetRow);
  }

  getPreset(
    accountScope: string,
    directoryId: string,
    id: string,
  ): LibraryImportPresetRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM library_import_presets
         WHERE account_scope = ? AND directory_id = ? AND id = ?`,
      )
      .get(accountScope, directoryId, id);
    return row ? mapPresetRow(row) : null;
  }

  savePreset(params: {
    readonly accountScope: string;
    readonly directoryId: string;
    readonly id?: string;
    readonly name?: string;
    readonly presetKind?: string;
    readonly config?: ImportPresetConfigPatch;
    readonly nowMs?: number;
  }): LibraryImportPresetRecord {
    const now = params.nowMs ?? Date.now();
    this.ensureBuiltinPresets(params.accountScope, params.directoryId, now);

    const existing = params.id
      ? this.getPreset(params.accountScope, params.directoryId, params.id)
      : null;

    if (existing) {
      const nextName = params.name?.trim() || existing.name;
      const nextConfig = mergeImportPresetConfig(existing.config, params.config ?? {});
      this.db
        .prepare(
          `UPDATE library_import_presets
           SET name = ?, config_json = ?, updated_at_ms = ?
           WHERE id = ? AND account_scope = ? AND directory_id = ?`,
        )
        .run(
          nextName,
          JSON.stringify(nextConfig),
          now,
          existing.id,
          params.accountScope,
          params.directoryId,
        );
      const saved = this.getPreset(params.accountScope, params.directoryId, existing.id);
      if (!saved) throw Error('IMPORT_PRESET_SAVE_FAILED');
      return saved;
    }

    const name = params.name?.trim();
    if (!name) {
      throw Error('PRESET_NAME_REQUIRED: 新建导入预设必须填写名称');
    }
    const id = params.id?.trim() || `preset_${now.toString(36)}_${randomUUID().slice(0, 6)}`;
    const baseConfig = ImportPresetConfigSchema.parse({});
    const mergedConfig = mergeImportPresetConfig(baseConfig, params.config ?? {});
    const presetKind = params.presetKind?.trim() || 'custom';
    this.db
      .prepare(
        `INSERT INTO library_import_presets (
          id, account_scope, directory_id, name, preset_kind, is_builtin, config_json, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      )
      .run(
        id,
        params.accountScope,
        params.directoryId,
        name,
        presetKind,
        JSON.stringify(mergedConfig),
        now,
        now,
      );
    const saved = this.getPreset(params.accountScope, params.directoryId, id);
    if (!saved) throw Error('IMPORT_PRESET_SAVE_FAILED');
    return saved;
  }

  resetPresets(params: {
    readonly accountScope: string;
    readonly directoryId: string;
    readonly id?: string;
    readonly nowMs?: number;
  }): LibraryImportPresetRecord[] {
    const now = params.nowMs ?? Date.now();
    this.ensureBuiltinPresets(params.accountScope, params.directoryId, now);

    const targetId = params.id?.trim();
    const upsertStmt = this.db.prepare(
      `INSERT INTO library_import_presets (
        id, account_scope, directory_id, name, preset_kind, is_builtin, config_json, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        preset_kind = excluded.preset_kind,
        is_builtin = 1,
        config_json = excluded.config_json,
        updated_at_ms = excluded.updated_at_ms`,
    );

    if (targetId) {
      const existing = this.getPreset(params.accountScope, params.directoryId, targetId);
      const tmpl = BUILTIN_IMPORT_PRESETS.find(
        (b) =>
          b.presetKind === existing?.presetKind ||
          buildBuiltinPresetId(params.accountScope, params.directoryId, b.presetKind) === targetId,
      );
      if (tmpl) {
        const biId = buildBuiltinPresetId(params.accountScope, params.directoryId, tmpl.presetKind);
        upsertStmt.run(
          biId,
          params.accountScope,
          params.directoryId,
          tmpl.name,
          tmpl.presetKind,
          JSON.stringify(tmpl.config),
          now + tmpl.order,
          now,
        );
      }
    } else {
      for (const tmpl of BUILTIN_IMPORT_PRESETS) {
        const biId = buildBuiltinPresetId(params.accountScope, params.directoryId, tmpl.presetKind);
        upsertStmt.run(
          biId,
          params.accountScope,
          params.directoryId,
          tmpl.name,
          tmpl.presetKind,
          JSON.stringify(tmpl.config),
          now + tmpl.order,
          now,
        );
      }
    }
    return this.listPresets(params.accountScope, params.directoryId);
  }
}
