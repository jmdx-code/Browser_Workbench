import { useState, type ReactElement } from 'react';
import type { BrowserServiceMatrixSnapshot } from '../../../src/shared/plugin-sdk.js';
import type { ExportJobRecord, PlatformId } from './types.js';
import type {
  LibraryBootstrapPayload,
  LibraryDirectoryRecord,
  LibraryKind,
  LibraryPageRecord,
  LibraryPostRecord,
  LibraryRequestMetrics,
  LibraryTasksPayload,
} from './library-api.js';
import type { BackfillFieldGroup } from './library-backfill-api.js';
import { RowBackfillModal } from './library-backfill-modal.js';
import { MoreFiltersModal, SavePresetModal, SavedFiltersModal } from './library-filter-modals.js';
import { LibraryLightbox } from './library-lightbox.js';
import { LibraryCollectionDetailModal } from './library-collection-detail-modal.js';
import { LibraryCollectionFolderModal } from './library-collection-folder-modal.js';
import { LibraryAddLibraryModal } from './library-add-library-modal.js';
import { LibraryInstantCrawlModal } from './library-instant-crawl-modal.js';
import type { SaveBoardToastState, useLibraryCollections } from './use-library-collections.js';
import type { useLibraryReadingState } from './use-library-reading-state.js';
import type { PreflightModalLaunchContext } from './service-preflight.js';
import { ServicePreflightModal } from './service-preflight-modal.js';
import type {
  CollectionFolderRecord,
  CollectionItemDetailRecord,
  CollectionItemSummaryRecord,
  SaveCopyClipApiInput,
  SaveCopyClipApiResult,
  SaveVisualApiInput,
  SaveVisualApiResult,
} from './library-collections-api.js';
import type { ActiveCollectionLocateMeta } from './use-collection-navigation.js';
import { SettingsServicesDrawer } from './library-modals.js';
import type {
  LibraryCombinedFilterState,
  LibraryFollowCoverage,
  LibraryReadingLightboxAnchor,
  LibrarySavedFilterQuery,
  LibrarySavedFilterRecord,
  LibrarySearchField,
} from './library-reading-api.js';
import { Stage2ATaskDrawer } from './library-task-drawer.js';
import { SinglePageUpdateModal } from './library-update-modal.js';
import { LibraryGroupEditorModal } from './library-group-editor-modal.js';
import { LibraryQuickImportModal } from './library-quick-import-modal.js';
import type { QuickImportJobRecord } from './library-group-import-api.js';
import type { LibraryGroupsImportController } from './use-library-groups-and-import.js';
import type {
  OversizeQuarantineRecord,
  Stage2ASandboxStatus,
  WriteBatchRecord,
} from './library-write-api.js';

export interface LibraryAppOverlaysProps {
  readonly bootstrap: LibraryBootstrapPayload | null;
  readonly activeDirId: string | null;
  readonly activePage: LibraryPageRecord | null;
  readonly isPostsViewAligned: boolean;
  readonly visiblePosts: readonly LibraryPostRecord[];
  readonly previewPost: LibraryPostRecord | null;
  readonly previewIndex: number;
  readonly searchQuery?: string;
  readonly searchField?: LibrarySearchField;
  readonly scopeMode?: 'directory' | 'page' | 'all' | 'bookmarks' | 'overview' | 'instant';
  readonly serviceSnapshot?: BrowserServiceMatrixSnapshot | null;
  readonly preflightContext?: PreflightModalLaunchContext | null;
  readonly onClosePreflight?: () => void;
  readonly onOpenPreflight?: (ctx: PreflightModalLaunchContext) => void;
  readonly addLibraryOpen?: boolean;
  readonly editingLibrary?: LibraryDirectoryRecord | null;
  readonly onCloseAddLibrary?: () => void;
  readonly onCreateLibrary?: (input: {
    readonly kind: LibraryKind;
    readonly name: string;
    readonly spreadsheetUrl: string;
  }) => Promise<void>;
  readonly onUpdateLibrary?: (input: {
    readonly directoryId: string;
    readonly name: string;
    readonly spreadsheetUrl: string;
  }) => Promise<void>;
  readonly onOpenEditLibrary?: (dir: LibraryDirectoryRecord) => void;
  readonly instantCrawlOpen?: boolean;
  readonly onCloseInstantCrawl?: () => void;
  readonly onOpenInstantView?: (jobId?: string) => void;
  readonly onInstantJobsSubmitted?: (jobs: readonly ExportJobRecord[]) => void;
  readonly saveInstantModalOpen?: boolean;
  readonly savingInstantToLib?: boolean;
  readonly saveInstantCount?: number;
  readonly postListLibraries?: readonly LibraryDirectoryRecord[];
  readonly onCloseSaveInstantModal?: () => void;
  readonly onConfirmSaveInstantToLibrary?: (targetDirectoryId: string) => Promise<void>;
  readonly saveBoardToast?: SaveBoardToastState | null;
  readonly onOpenSaveBoardPicker?: () => void;
  readonly onDismissSaveBoardToast?: () => void;
  readonly onMarkRead?: (postIds: readonly string[], read: boolean) => void;
  readonly reading?: ReturnType<typeof useLibraryReadingState>;
  readonly collections?: ReturnType<typeof useLibraryCollections>;
  readonly lightboxInitialAnchor?: LibraryReadingLightboxAnchor | null;
  readonly onLightboxReadingAnchorChange?: (anchor: LibraryReadingLightboxAnchor) => void;
  readonly showMoreFilters?: boolean;
  readonly showSavePreset?: boolean;
  readonly showSavedFilters?: boolean;
  readonly dirPages?: readonly LibraryPageRecord[];
  readonly followedPageIds?: ReadonlySet<string>;
  readonly followCoverage?: LibraryFollowCoverage;
  readonly postPlatform?: PlatformId | '';
  readonly combinedFilters?: LibraryCombinedFilterState;
  readonly currentFilterQuery?: LibrarySavedFilterQuery;
  readonly currentFilterChips?: readonly string[];
  readonly isBatchView?: boolean;
  readonly savedFilters?: readonly LibrarySavedFilterRecord[];
  readonly onApplyMoreFilters?: (next: {
    readonly platform: PlatformId | '';
    readonly combined: LibraryCombinedFilterState;
  }) => void;
  readonly onCloseMoreFilters?: () => void;
  readonly onSavePreset?: (name: string, overwrite: boolean) => Promise<void>;
  readonly onCloseSavePreset?: () => void;
  readonly onApplyPreset?: (preset: LibrarySavedFilterRecord) => void;
  readonly onRenamePreset?: (id: string, nextName: string) => Promise<void>;
  readonly onOverwritePresetWithCurrent?: (id: string) => Promise<void>;
  readonly onDeletePreset?: (id: string) => Promise<void>;
  readonly onOpenSavePreset?: () => void;
  readonly onCloseSavedFilters?: () => void;
  readonly precheckState: {
    readonly mode: 'selected' | 'spec';
    readonly fieldGroup: BackfillFieldGroup;
  } | null;
  readonly selectedIdsList: readonly string[];
  readonly showSettings: boolean;
  readonly showTasks: boolean;
  readonly updatingPageTarget: LibraryPageRecord | null;
  readonly sandboxStatus: Stage2ASandboxStatus | null;
  readonly tasksPayload: LibraryTasksPayload | null;
  readonly writeBatches: readonly WriteBatchRecord[];
  readonly groupsImport?: LibraryGroupsImportController;
  readonly onOpenGroupResults?: (job: QuickImportJobRecord) => void;
  readonly onOpenTasksModal?: () => void;
  readonly quarantineRecords: readonly OversizeQuarantineRecord[];
  readonly metrics: LibraryRequestMetrics | null;
  readonly onClosePreview: () => void;
  readonly onSelectPreviewPostId: (id: string) => void;
  readonly onToggleBookmark: (p: LibraryPostRecord) => void;
  readonly onLocateInSubSheet: (p: LibraryPostRecord) => void;
  readonly onClosePrecheck: () => void;
  readonly onBackfillStarted: () => void;
  readonly onCloseSettings: () => void;
  readonly onConnectDirectory: (url: string, sheetName?: string) => Promise<void>;
  readonly onActivateDirectory: (dirId: string) => Promise<void>;
  readonly onDeleteDirectory: (dirId: string) => Promise<void>;
  readonly onRefreshMetrics: () => Promise<void>;
  readonly onServiceSnapshotChange: (snap: BrowserServiceMatrixSnapshot) => void;
  readonly onCloseSinglePageUpdate: () => void;
  readonly onSinglePageUpdateStarted: () => void;
  readonly onCloseTasks: () => void;
  readonly onRefreshTasksAndBootstrap: () => void;
  readonly onStopPreIndex: () => void;
  readonly onOpenNewlyAdded: (batch: WriteBatchRecord) => void;
  readonly onOpenBackfilled: (batch: WriteBatchRecord) => void;
  readonly onLocateBackfillRow: (target: {
    readonly pageId: string;
    readonly pageName: string;
    readonly sourceRecordId: string;
    readonly postId: string;
    readonly sheetRowNumber: number | null;
  }) => void;
  readonly onSwitchToLegacy: () => void;
  readonly onNotify: (msg: string) => void;
  readonly collectionLocate?: ActiveCollectionLocateMeta | null;
  readonly collectionDetail?: CollectionItemDetailRecord | null;
  readonly collectionFolders?: readonly CollectionFolderRecord[];
  readonly collectionFolderModalItem?: CollectionItemSummaryRecord | null;
  readonly collectionFolderManagerOpen?: boolean;
  readonly onSaveCopyClip?: (
    input: Omit<SaveCopyClipApiInput, 'directoryId'>,
  ) => Promise<SaveCopyClipApiResult | null>;
  readonly onSaveVisualItem?: (
    input: Omit<SaveVisualApiInput, 'directoryId'>,
  ) => Promise<SaveVisualApiResult | null>;
  readonly onOpenFolderForItem?: (item: CollectionItemSummaryRecord) => void;
  readonly onCloseCollectionDetail?: () => void;
  readonly onUpdateCollectionNote?: (
    itemId: string,
    note: string,
  ) => Promise<CollectionItemSummaryRecord>;
  readonly onDeleteCollectionItem?: (itemId: string) => Promise<unknown>;
  readonly onLocateFromCollection?: (item: CollectionItemDetailRecord) => void;
  readonly onCloseFolderModal?: () => void;
  readonly onCreateCollectionFolder?: (name: string) => Promise<CollectionFolderRecord | null>;
  readonly onRenameCollectionFolder?: (
    folderId: string,
    name: string,
  ) => Promise<CollectionFolderRecord | null>;
  readonly onDeleteCollectionFolder?: (folderId: string) => Promise<boolean>;
  readonly onSetCollectionFolderMembership?: (
    folderId: string,
    itemId: string,
    member: boolean,
  ) => Promise<CollectionItemSummaryRecord | null>;
}

export function LibraryAppOverlays({
  bootstrap,
  activeDirId,
  activePage,
  isPostsViewAligned,
  visiblePosts,
  previewPost,
  previewIndex,
  searchQuery = '',
  searchField = 'all',
  scopeMode = 'all',
  serviceSnapshot = null,
  preflightContext = null,
  onClosePreflight,
  onOpenPreflight,
  addLibraryOpen = false,
  editingLibrary = null,
  onCloseAddLibrary,
  onCreateLibrary,
  onUpdateLibrary,
  onOpenEditLibrary,
  instantCrawlOpen = false,
  onCloseInstantCrawl,
  onOpenInstantView,
  onInstantJobsSubmitted,
  saveInstantModalOpen = false,
  savingInstantToLib = false,
  saveInstantCount = 0,
  postListLibraries = [],
  onCloseSaveInstantModal,
  onConfirmSaveInstantToLibrary,
  saveBoardToast = null,
  onOpenSaveBoardPicker,
  onDismissSaveBoardToast,
  onMarkRead,
  reading,
  collections,
  lightboxInitialAnchor = null,
  onLightboxReadingAnchorChange,
  showMoreFilters = false,
  showSavePreset = false,
  showSavedFilters = false,
  dirPages = [],
  followedPageIds,
  followCoverage,
  postPlatform = '',
  combinedFilters,
  currentFilterQuery,
  currentFilterChips = [],
  isBatchView = false,
  savedFilters = [],
  onApplyMoreFilters,
  onCloseMoreFilters,
  onSavePreset,
  onCloseSavePreset,
  onApplyPreset,
  onRenamePreset,
  onOverwritePresetWithCurrent,
  onDeletePreset,
  onOpenSavePreset,
  onCloseSavedFilters,
  precheckState,
  selectedIdsList,
  showSettings,
  showTasks,
  updatingPageTarget,
  sandboxStatus,
  tasksPayload,
  writeBatches,
  groupsImport,
  onOpenGroupResults,
  onOpenTasksModal,
  quarantineRecords,
  metrics,
  onClosePreview,
  onSelectPreviewPostId,
  onToggleBookmark,
  onLocateInSubSheet,
  onClosePrecheck,
  onBackfillStarted,
  onCloseSettings,
  onConnectDirectory,
  onActivateDirectory,
  onDeleteDirectory,
  onRefreshMetrics,
  onServiceSnapshotChange,
  onCloseSinglePageUpdate,
  onSinglePageUpdateStarted,
  onCloseTasks,
  onRefreshTasksAndBootstrap,
  onStopPreIndex,
  onOpenNewlyAdded,
  onOpenBackfilled,
  onLocateBackfillRow,
  onSwitchToLegacy,
  onNotify,
  collectionLocate = null,
  collectionDetail = null,
  collectionFolders = [],
  collectionFolderModalItem = null,
  collectionFolderManagerOpen = false,
  onSaveCopyClip,
  onSaveVisualItem,
  onOpenFolderForItem,
  onCloseCollectionDetail,
  onUpdateCollectionNote,
  onDeleteCollectionItem,
  onLocateFromCollection,
  onCloseFolderModal,
  onCreateCollectionFolder,
  onRenameCollectionFolder,
  onDeleteCollectionFolder,
  onSetCollectionFolderMembership,
}: LibraryAppOverlaysProps): ReactElement {
  const [selectedSaveLibId, setSelectedSaveLibId] = useState<string>('');
  const resolvedSaveLibId =
    selectedSaveLibId && postListLibraries.some((d) => d.id === selectedSaveLibId)
      ? selectedSaveLibId
      : (postListLibraries[0]?.id ?? '');

  const effLightboxInitialAnchor = reading ? reading.lightboxInitialAnchor : lightboxInitialAnchor;
  const effOnLightboxAnchor = reading
    ? reading.handleLightboxReadingAnchorChange
    : onLightboxReadingAnchorChange;
  const effShowMoreFilters = reading ? reading.showMoreFilters : showMoreFilters;
  const effShowSavePreset = reading ? reading.showSavePreset : showSavePreset;
  const effShowSavedFilters = reading ? reading.showSavedFilters : showSavedFilters;
  const effFollowedPageIds = reading ? reading.followedPageIds : followedPageIds;
  const effFollowCoverage = reading ? reading.followCoverage : followCoverage;
  const effFilterQuery = reading ? reading.currentFilterQuery : currentFilterQuery;
  const effFilterChips = reading ? reading.currentFilterChips : currentFilterChips;
  const effIsBatchView = reading ? reading.isBatchView : isBatchView;
  const effSavedFilters = reading ? reading.savedFilters : savedFilters;
  const effOnCloseMoreFilters = reading
    ? () => reading.setShowMoreFilters(false)
    : onCloseMoreFilters;
  const effOnSavePreset = reading ? reading.handleSavePreset : onSavePreset;
  const effOnCloseSavePreset = reading ? () => reading.setShowSavePreset(false) : onCloseSavePreset;
  const effOnApplyPreset = reading ? reading.handleApplyPreset : onApplyPreset;
  const effOnRenamePreset = reading ? reading.handleRenamePreset : onRenamePreset;
  const effOnOverwritePreset = reading
    ? reading.handleOverwritePresetWithCurrent
    : onOverwritePresetWithCurrent;
  const effOnDeletePreset = reading ? reading.handleDeletePreset : onDeletePreset;
  const effOnOpenSavePreset = reading ? () => reading.setShowSavePreset(true) : onOpenSavePreset;
  const effOnCloseSavedFilters = reading
    ? () => reading.setShowSavedFilters(false)
    : onCloseSavedFilters;

  const effCollectionDetail = collections ? collections.activeDetail : collectionDetail;
  const effCollectionFolders = collections ? collections.folders : collectionFolders;
  const effFolderModalItem = collections ? collections.folderModalItem : collectionFolderModalItem;
  const effFolderManagerOpen = collections
    ? collections.folderManagerOpen
    : collectionFolderManagerOpen;
  const effSaveCopyClip = collections ? collections.saveCopyClip : onSaveCopyClip;
  const effSaveVisualItem = collections ? collections.saveVisualItem : onSaveVisualItem;
  const effOpenFolderForItem = collections
    ? (it: CollectionItemSummaryRecord) => collections.setFolderModalItem(it)
    : onOpenFolderForItem;
  const effCloseCollectionDetail = collections
    ? collections.closeItemDetail
    : onCloseCollectionDetail;
  const effUpdateCollectionNote = collections ? collections.updateNote : onUpdateCollectionNote;
  const effDeleteCollectionItem = collections ? collections.deleteItem : onDeleteCollectionItem;
  const effCloseFolderModal = collections
    ? () => {
        collections.setFolderModalItem(null);
        collections.setFolderManagerOpen(false);
      }
    : onCloseFolderModal;
  const effCreateFolder = collections ? collections.createFolder : onCreateCollectionFolder;
  const effRenameFolder = collections ? collections.renameFolder : onRenameCollectionFolder;
  const effDeleteFolder = collections ? collections.deleteFolder : onDeleteCollectionFolder;
  const effSetMembership = collections
    ? collections.setFolderMembership
    : onSetCollectionFolderMembership;
  const effSaveBoardToast = collections ? collections.saveBoardToast : saveBoardToast;
  const effOnOpenSaveBoardPicker = collections
    ? () => {
        const toastItem = collections.saveBoardToast?.itemSummary ?? null;
        collections.dismissSaveBoardToast();
        if (toastItem) {
          collections.setFolderModalItem(toastItem);
        } else {
          collections.setFolderManagerOpen(true);
        }
      }
    : onOpenSaveBoardPicker;
  const effOnDismissSaveBoardToast = collections
    ? collections.dismissSaveBoardToast
    : onDismissSaveBoardToast;

  return (
    <>
      {previewPost ? (
        <LibraryLightbox
          post={previewPost}
          index={previewIndex}
          total={visiblePosts.length}
          accountScopePrefix={bootstrap?.accountScopePrefix ?? null}
          searchQuery={searchQuery}
          searchField={searchField}
          hasPageScope={scopeMode === 'page'}
          initialAnchor={effLightboxInitialAnchor}
          collectionLocate={collectionLocate}
          onReadingAnchorChange={effOnLightboxAnchor}
          onClose={onClosePreview}
          onPrev={() => {
            if (previewIndex > 0) {
              const prev = visiblePosts[previewIndex - 1];
              if (prev) onSelectPreviewPostId(prev.id);
            }
          }}
          onNext={() => {
            if (previewIndex >= 0 && previewIndex < visiblePosts.length - 1) {
              const next = visiblePosts[previewIndex + 1];
              if (next) onSelectPreviewPostId(next.id);
            }
          }}
          onToggleBookmark={onToggleBookmark}
          {...(onMarkRead ? { onMarkRead } : {})}
          {...(effSaveCopyClip ? { onSaveCopyClip: effSaveCopyClip } : {})}
          {...(effSaveVisualItem ? { onSaveVisualItem: effSaveVisualItem } : {})}
          {...(effOpenFolderForItem ? { onOpenFolderForItem: effOpenFolderForItem } : {})}
          onLocateInSubSheet={onLocateInSubSheet}
          onNotify={onNotify}
        />
      ) : null}

      {effShowMoreFilters &&
      scopeMode !== 'directory' &&
      combinedFilters &&
      effFollowCoverage &&
      effFollowedPageIds &&
      onApplyMoreFilters &&
      effOnCloseMoreFilters ? (
        <MoreFiltersModal
          scopeMode={scopeMode === 'overview' || scopeMode === 'instant' ? 'all' : scopeMode}
          pages={dirPages}
          followedPageIds={effFollowedPageIds}
          followCoverage={effFollowCoverage}
          platformFilter={postPlatform}
          combined={combinedFilters}
          onApply={onApplyMoreFilters}
          onClose={effOnCloseMoreFilters}
        />
      ) : null}

      {effShowSavePreset && effFilterQuery && effOnSavePreset && effOnCloseSavePreset ? (
        <SavePresetModal
          currentQuery={effFilterQuery}
          summaryChips={effFilterChips}
          isBatchView={effIsBatchView}
          existingPresetNames={effSavedFilters.map((p) => p.name)}
          onSave={effOnSavePreset}
          onClose={effOnCloseSavePreset}
        />
      ) : null}

      {effShowSavedFilters &&
      effOnApplyPreset &&
      effOnRenamePreset &&
      effOnOverwritePreset &&
      effOnDeletePreset &&
      effOnOpenSavePreset &&
      effOnCloseSavedFilters ? (
        <SavedFiltersModal
          presets={effSavedFilters}
          pagesById={new Map(dirPages.map((p) => [p.id, p]))}
          isBatchView={effIsBatchView}
          onApplyPreset={effOnApplyPreset}
          onRenamePreset={effOnRenamePreset}
          onOverwritePresetWithCurrent={effOnOverwritePreset}
          onDeletePreset={effOnDeletePreset}
          onOpenSaveCurrent={effOnOpenSavePreset}
          onClose={effOnCloseSavedFilters}
        />
      ) : null}

      {precheckState && activePage && isPostsViewAligned ? (
        <RowBackfillModal
          page={activePage}
          initialMode={precheckState.mode}
          initialFieldGroup={precheckState.fieldGroup}
          selectedPostRowIds={selectedIdsList}
          sandbox={sandboxStatus}
          serviceSnapshot={serviceSnapshot}
          {...(onOpenPreflight ? { onOpenPreflight } : {})}
          onClose={onClosePrecheck}
          onSwitchToLegacy={onSwitchToLegacy}
          onStarted={onBackfillStarted}
        />
      ) : null}

      {showSettings ? (
        <SettingsServicesDrawer
          directories={bootstrap?.directories ?? []}
          activeDirectoryId={activeDirId}
          candidates={bootstrap?.candidates ?? []}
          unresolvedBookmarks={bootstrap?.unresolvedBookmarks ?? []}
          metrics={metrics}
          authEmailMasked={bootstrap?.authorizedEmailMasked ?? null}
          authState={bootstrap?.authState ?? 'unauthorized'}
          onClose={onCloseSettings}
          onConnectDirectory={onConnectDirectory}
          onActivateDirectory={onActivateDirectory}
          {...(onOpenEditLibrary ? { onEditDirectory: onOpenEditLibrary } : {})}
          onDeleteDirectory={onDeleteDirectory}
          onRefreshMetrics={onRefreshMetrics}
          onServiceSnapshotChange={onServiceSnapshotChange}
          onSwitchToLegacy={onSwitchToLegacy}
        />
      ) : null}

      {updatingPageTarget && sandboxStatus?.activeDirectoryWritable ? (
        <SinglePageUpdateModal
          page={updatingPageTarget}
          sandbox={sandboxStatus}
          serviceSnapshot={serviceSnapshot}
          {...(onOpenPreflight ? { onOpenPreflight } : {})}
          onClose={onCloseSinglePageUpdate}
          onStarted={onSinglePageUpdateStarted}
        />
      ) : null}

      {showTasks ? (
        <Stage2ATaskDrawer
          directoryId={activeDirId}
          tasks={tasksPayload}
          sandbox={sandboxStatus}
          writeBatches={writeBatches}
          quickImportJobs={groupsImport?.quickImportJobs ?? []}
          quarantineRecords={quarantineRecords}
          onClose={onCloseTasks}
          onRefresh={onRefreshTasksAndBootstrap}
          onStopPreIndex={onStopPreIndex}
          onOpenNewlyAdded={onOpenNewlyAdded}
          {...(onOpenGroupResults ? { onOpenGroupResults } : {})}
          {...(groupsImport
            ? {
                onContinueHistory: (job) => {
                  onCloseTasks();
                  groupsImport.openContinueHistoryForJob(job);
                },
                onBackfillMissingTranslation: (job) => {
                  onCloseTasks();
                  onOpenGroupResults?.(job);
                  onNotify(
                    '已定位本次新增贴文：勾选缺译项后点击「补译文（仅AI）」即可仅补本次新增空白格',
                  );
                },
              }
            : {})}
          onOpenBackfilled={onOpenBackfilled}
          onLocateBackfillRow={onLocateBackfillRow}
          onSwitchToLegacy={onSwitchToLegacy}
          onNotify={onNotify}
        />
      ) : null}

      {groupsImport?.groupEditorModal ? (
        <LibraryGroupEditorModal
          mode={groupsImport.groupEditorModal.mode}
          group={groupsImport.groupEditorModal.group}
          initialPageIds={groupsImport.groupEditorModal.initialPageIds}
          dirPages={dirPages}
          onSave={groupsImport.handleSaveGroup}
          onRebindMember={groupsImport.handleRebindMember}
          onDelete={groupsImport.handleDeleteGroup}
          onClose={() => groupsImport.setGroupEditorModal(null)}
        />
      ) : null}

      {groupsImport?.quickImportModal && onOpenGroupResults && onOpenTasksModal ? (
        <LibraryQuickImportModal
          sandboxWritable={Boolean(sandboxStatus?.activeDirectoryWritable)}
          mode={groupsImport.quickImportModal.mode}
          title={groupsImport.quickImportModal.title}
          {...(groupsImport.quickImportModal.directoryId
            ? { directoryId: groupsImport.quickImportModal.directoryId }
            : {})}
          {...(groupsImport.quickImportModal.groupId
            ? { groupId: groupsImport.quickImportModal.groupId }
            : {})}
          {...(groupsImport.quickImportModal.groupMemberPageIds
            ? { groupMemberPageIds: groupsImport.quickImportModal.groupMemberPageIds }
            : {})}
          {...(groupsImport.quickImportModal.pageIds
            ? { targetPageIds: groupsImport.quickImportModal.pageIds }
            : {})}
          targetCountHint={groupsImport.quickImportModal.targetCountHint}
          hiddenSelectedCount={groupsImport.quickImportModal.hiddenSelectedCount}
          gapWarningSummary={groupsImport.quickImportModal.gapWarningSummary}
          recentDays={groupsImport.quickImportModal.recentDays}
          maxCount={groupsImport.quickImportModal.maxCount}
          rangeMode={groupsImport.quickImportModal.rangeMode ?? 'recent_days'}
          dateFrom={groupsImport.quickImportModal.dateFrom ?? '2026-06-25'}
          dateTo={groupsImport.quickImportModal.dateTo ?? '2026-12-22'}
          timeZone={groupsImport.quickImportModal.timeZone ?? 'Asia/Shanghai'}
          minLikes={groupsImport.quickImportModal.minLikes ?? 0}
          autoCreateUnlinked={groupsImport.quickImportModal.autoCreateUnlinked ?? true}
          translateWithAiOnly={groupsImport.quickImportModal.translateWithAiOnly ?? false}
          enrichOcr={groupsImport.quickImportModal.enrichOcr ?? false}
          enrichAudio={groupsImport.quickImportModal.enrichAudio ?? false}
          audioTranslationEngine={
            groupsImport.quickImportModal.audioTranslationEngine ?? 'ai-studio'
          }
          {...(groupsImport.quickImportModal.aiStudioModelId
            ? { aiStudioModelId: groupsImport.quickImportModal.aiStudioModelId }
            : {})}
          {...(groupsImport.quickImportModal.aiStudioThinkingLevel
            ? { aiStudioThinkingLevel: groupsImport.quickImportModal.aiStudioThinkingLevel }
            : {})}
          skipVideoCoverOcrWhenAudioEnabled={
            groupsImport.quickImportModal.skipVideoCoverOcrWhenAudioEnabled ?? true
          }
          autoTriggerBackfill={groupsImport.quickImportModal.autoTriggerBackfill ?? false}
          backfillFieldGroup={groupsImport.quickImportModal.backfillFieldGroup ?? 'both'}
          minLikesForAudio={groupsImport.quickImportModal.minLikesForAudio ?? 0}
          job={groupsImport.quickImportModal.job}
          serverClockAnchor={groupsImport.serverClockAnchor}
          previewing={groupsImport.quickImportModal.previewing}
          confirming={groupsImport.quickImportModal.confirming}
          cancelling={Boolean(groupsImport.quickImportModal.cancelling)}
          supersededConflict={groupsImport.quickImportModal.supersededConflict ?? null}
          error={groupsImport.quickImportModal.error}
          onChangeScope={groupsImport.handleChangeQuickImportScope}
          onChangeHistoryOptions={groupsImport.handleChangeQuickImportHistoryOptions}
          onChangeAutoCreateUnlinked={groupsImport.handleChangeQuickImportAutoCreate}
          onChangeTranslateWithAiOnly={groupsImport.handleChangeQuickImportAiOnly}
          onGeneratePlan={groupsImport.handleGeneratePlan}
          onRepreviewRemaining={groupsImport.handleRepreviewRemainingAfterConflict}
          onExplicitRecheck={groupsImport.handleExplicitRecheckAfterConflict}
          onStopPreview={groupsImport.handleStopPreview}
          onConfirmImport={groupsImport.handleConfirmImport}
          onOpenGroupResults={onOpenGroupResults}
          onOpenTasks={onOpenTasksModal}
          onClose={() => void groupsImport.closeQuickImportModal()}
        />
      ) : null}

      {effCollectionDetail &&
      effCloseCollectionDetail &&
      effUpdateCollectionNote &&
      effDeleteCollectionItem &&
      effOpenFolderForItem &&
      onLocateFromCollection &&
      effSaveCopyClip &&
      effSaveVisualItem ? (
        <LibraryCollectionDetailModal
          item={effCollectionDetail}
          accountScopePrefix={bootstrap?.accountScopePrefix ?? null}
          onClose={effCloseCollectionDetail}
          onUpdateNote={effUpdateCollectionNote}
          onDeleteItem={effDeleteCollectionItem}
          onOpenFolders={effOpenFolderForItem}
          onLocateSource={onLocateFromCollection}
          onSaveCopyClip={effSaveCopyClip}
          onSaveVisualItem={effSaveVisualItem}
          onNotify={onNotify}
        />
      ) : null}

      {(effFolderModalItem || effFolderManagerOpen) &&
      effCloseFolderModal &&
      effCreateFolder &&
      effRenameFolder &&
      effDeleteFolder &&
      effSetMembership ? (
        <LibraryCollectionFolderModal
          mode={effFolderModalItem ? 'assign' : 'manage'}
          item={effFolderModalItem}
          folders={effCollectionFolders}
          onClose={effCloseFolderModal}
          onCreateFolder={effCreateFolder}
          onRenameFolder={effRenameFolder}
          onDeleteFolder={effDeleteFolder}
          onSetMembership={effSetMembership}
          onNotify={onNotify}
        />
      ) : null}

      {onCloseAddLibrary && onCreateLibrary ? (
        <LibraryAddLibraryModal
          open={addLibraryOpen}
          editingLibrary={editingLibrary}
          onClose={onCloseAddLibrary}
          onCreateLibrary={onCreateLibrary}
          {...(onUpdateLibrary ? { onUpdateLibrary } : {})}
        />
      ) : null}

      {onCloseInstantCrawl && onOpenInstantView ? (
        <LibraryInstantCrawlModal
          open={instantCrawlOpen}
          preflightOpen={Boolean(preflightContext)}
          serviceSnapshot={serviceSnapshot}
          {...(onOpenPreflight ? { onOpenPreflight } : {})}
          onClose={onCloseInstantCrawl}
          onOpenInstantView={onOpenInstantView}
          onNotify={onNotify}
          {...(onInstantJobsSubmitted ? { onJobsSubmitted: onInstantJobsSubmitted } : {})}
        />
      ) : null}

      {preflightContext && onClosePreflight ? (
        <ServicePreflightModal
          open
          title={preflightContext.title}
          subtitle={preflightContext.subtitle}
          result={preflightContext.result}
          servicesNeeded={preflightContext.servicesNeeded}
          preflightInput={preflightContext.input}
          onClose={onClosePreflight}
          onConfirmLaunch={() => {
            const fn = preflightContext.onConfirm;
            onClosePreflight();
            void fn();
          }}
          onSkipOptionalLaunch={() => {
            const fn = preflightContext.onConfirm;
            onClosePreflight();
            void fn();
          }}
        />
      ) : null}

      {saveInstantModalOpen && onCloseSaveInstantModal && onConfirmSaveInstantToLibrary ? (
        <div
          className="pl-backdrop"
          data-testid="pl-save-instant-lib-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget) onCloseSaveInstantModal();
          }}
        >
          <div className="pl-modal" style={{ maxWidth: 420 }} role="dialog" aria-modal="true">
            <div className="pl-modal-head">
              <h2 className="pl-modal-title">收进自建贴文库（{saveInstantCount} 条）</h2>
            </div>
            <div className="pl-modal-body">
              {postListLibraries.length === 0 ? (
                <div style={{ fontSize: 12.5, color: 'var(--pl-muted)' }}>
                  当前还没有自建贴文库，请先在左侧「我的库 + 添加」新建一个自建贴文库。
                </div>
              ) : (
                <select
                  className="pl-select"
                  value={resolvedSaveLibId}
                  onChange={(e) => setSelectedSaveLibId(e.target.value)}
                >
                  {postListLibraries.map((lib) => (
                    <option key={lib.id} value={lib.id}>
                      {lib.name}（现有 {lib.totalCachedPosts} 条）
                    </option>
                  ))}
                </select>
              )}
            </div>
            <div className="pl-modal-foot">
              <button type="button" className="pl-btn" onClick={onCloseSaveInstantModal}>
                取消
              </button>
              <button
                type="button"
                className="pl-btn pl-btn-primary"
                disabled={!resolvedSaveLibId || savingInstantToLib}
                onClick={() => void onConfirmSaveInstantToLibrary(resolvedSaveLibId)}
              >
                {savingInstantToLib ? '保存中...' : '确认收进库'}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {effSaveBoardToast ? (
        <div className="pl-toast-stack">
          <div className="pl-save-toast" data-testid="pl-save-board-toast">
            <span>已存入「{effSaveBoardToast.boardName}」</span>
            {effOnOpenSaveBoardPicker ? (
              <button
                type="button"
                className="pl-save-toast-action"
                data-testid="pl-save-toast-change-btn"
                onClick={effOnOpenSaveBoardPicker}
              >
                换分组 ▾
              </button>
            ) : null}
            {effOnDismissSaveBoardToast ? (
              <button
                type="button"
                className="pl-save-toast-action"
                aria-label="关闭提示"
                onClick={effOnDismissSaveBoardToast}
              >
                ×
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </>
  );
}

export function LibraryUnauthorizedGate(props: {
  readonly authError: string | null;
  readonly onRetry: () => void;
  readonly onSwitchToLegacy: () => void;
}): ReactElement {
  return (
    <div className="pl-main">
      <div className="pl-scroll">
        <div className="pl-empty" data-testid="pl-unauthorized-gate">
          <h2>尚未授权 Google 表格</h2>
          <p>
            {props.authError ||
              '请先在主工作台「Google 表格」完成授权。为保护隐私，未授权或切换账号后不会展示旧账号缓存。'}
          </p>
          <div style={{ display: 'flex', justifyContent: 'center', gap: 8 }}>
            <button type="button" className="pl-btn pl-btn-primary" onClick={props.onRetry}>
              重新检查授权
            </button>
            <button type="button" className="pl-btn" onClick={props.onSwitchToLegacy}>
              切回旧版
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
