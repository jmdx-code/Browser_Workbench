import React from 'react';
import { DirectoryBatchSection } from './directory-batch-section.js';
import type { DirectoryBatchState, PostBackfillState } from './exporter-api.js';
import type { ExportPreset, FieldOrderEntry, PresetColumn } from './field-order-builder.js';
import { PostBackfillSection } from './post-backfill-section.js';
import type { DirectoryColumnMapping, EnrichConfig } from './types.js';

export type { DirectoryBatchState, PostBackfillState };

export interface TableAutomationPanelProps {
  readonly mode: 'directory-batch' | 'post-backfill';
  readonly busy: boolean;
  readonly inspecting: boolean;
  readonly dir: DirectoryBatchState;
  readonly bkf: PostBackfillState;
  readonly enrich: EnrichConfig;
  readonly audioPipelineReady: boolean;
  readonly colabReadyCount: number;
  readonly notebookLmReadyCount: number;
  readonly aiStudioReadyCount: number;
  readonly fieldEntries: readonly FieldOrderEntry[];
  readonly presets: readonly ExportPreset[];
  readonly selectedPresetId: string;
  readonly onUpdateDir: (patch: Partial<DirectoryBatchState>) => void;
  readonly onUpdateDirColMap: (patch: Partial<DirectoryColumnMapping>) => void;
  readonly onUpdateBkf: (patch: Partial<PostBackfillState>) => void;
  readonly onInspectSheet: (
    target: 'directory' | 'backfill',
    overrideUrl?: string,
    overrideTab?: string,
    silent?: boolean,
  ) => Promise<void>;
  readonly onApplyBackfillScenario: (scenario: 'likes' | 'audio' | 'translate') => void;
  readonly onChangeEnrich: (patch: Partial<EnrichConfig>) => void;
  readonly onChangeFieldEntries: (next: FieldOrderEntry[]) => void;
  readonly onSelectPreset: (presetId: string) => void;
  readonly onSavePreset: (name: string, columns: readonly PresetColumn[]) => Promise<void>;
}

export const TableAutomationPanel: React.FC<TableAutomationPanelProps> = (props) => {
  if (props.mode === 'directory-batch') {
    return (
      <DirectoryBatchSection
        busy={props.busy}
        inspecting={props.inspecting}
        dir={props.dir}
        enrich={props.enrich}
        audioPipelineReady={props.audioPipelineReady}
        colabReadyCount={props.colabReadyCount}
        notebookLmReadyCount={props.notebookLmReadyCount}
        aiStudioReadyCount={props.aiStudioReadyCount}
        fieldEntries={props.fieldEntries}
        presets={props.presets}
        selectedPresetId={props.selectedPresetId}
        onUpdateDir={props.onUpdateDir}
        onUpdateDirColMap={props.onUpdateDirColMap}
        onChangeEnrich={props.onChangeEnrich}
        onInspectSheet={props.onInspectSheet}
        onChangeFieldEntries={props.onChangeFieldEntries}
        onSelectPreset={props.onSelectPreset}
        onSavePreset={props.onSavePreset}
      />
    );
  }
  return (
    <PostBackfillSection
      busy={props.busy}
      inspecting={props.inspecting}
      bkf={props.bkf}
      enrich={props.enrich}
      audioPipelineReady={props.audioPipelineReady}
      colabReadyCount={props.colabReadyCount}
      notebookLmReadyCount={props.notebookLmReadyCount}
      aiStudioReadyCount={props.aiStudioReadyCount}
      onUpdateBkf={props.onUpdateBkf}
      onInspectSheet={props.onInspectSheet}
      onApplyBackfillScenario={props.onApplyBackfillScenario}
      onChangeEnrich={props.onChangeEnrich}
    />
  );
};
