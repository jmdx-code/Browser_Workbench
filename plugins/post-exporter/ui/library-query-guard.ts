import type { BackfillFieldGroup } from './library-backfill-api.js';

export interface PostsViewKeyParams {
  readonly accountScopePrefix: string | null;
  readonly directoryId: string | null;
  readonly route: 'directory' | 'page' | 'all' | 'bookmarks';
  readonly pageId: string | null;
  readonly filter: string;
  readonly sort: string;
  readonly platform: string;
  readonly search: string;
  readonly searchField?: string;
  readonly pageIds?: readonly string[];
  readonly followedOnly?: boolean;
  readonly datePreset?: string;
  readonly dateFromYmd?: string;
  readonly dateToYmd?: string;
  readonly minLikes?: number | null;
  readonly minComments?: number | null;
  readonly hasZh?: boolean;
  readonly hasAudioZh?: boolean;
  readonly hasOcrZh?: boolean;
  readonly offset: number;
  readonly batchId?: string | null;
  readonly backfillBatchId?: string | null;
  readonly groupJobId?: string | null;
}

export function buildPostsViewKey(p: PostsViewKeyParams): string {
  const scope = p.accountScopePrefix ?? '';
  const dir = p.directoryId ?? '';
  if (p.route === 'directory') {
    return `${scope}|${dir}|directory`;
  }
  const pagePart = p.route === 'page' ? (p.pageId ?? '') : '';
  const filterPart = p.route === 'bookmarks' ? 'bookmarked' : p.filter;
  const platPart = p.route === 'page' ? '' : p.platform;
  const searchFieldPart = p.searchField && p.searchField !== 'all' ? p.searchField : 'all';
  const pageIdsPart =
    p.route === 'page' || !p.pageIds || p.pageIds.length === 0
      ? ''
      : [...p.pageIds].sort().join(',');
  const followPart = p.route !== 'page' && p.followedOnly ? '1' : '0';
  const datePart =
    p.datePreset && p.datePreset !== 'all'
      ? `${p.datePreset}:${p.dateFromYmd ?? ''}:${p.dateToYmd ?? ''}`
      : 'all';
  const likesPart = p.minLikes !== undefined && p.minLikes !== null ? String(p.minLikes) : '';
  const commentsPart =
    p.minComments !== undefined && p.minComments !== null ? String(p.minComments) : '';
  const flagsPart = `${p.hasZh ? '1' : '0'}${p.hasAudioZh ? '1' : '0'}${p.hasOcrZh ? '1' : '0'}`;
  const batchPart = p.batchId ? `|b:${p.batchId}` : '';
  const backfillPart = p.backfillBatchId ? `|bf:${p.backfillBatchId}` : '';
  const groupJobPart = p.groupJobId ? `|gj:${p.groupJobId}` : '';
  return `${scope}|${dir}|${p.route}|${pagePart}|${filterPart}|${p.sort}|${platPart}|${p.search.trim()}|${searchFieldPart}|${pageIdsPart}|${followPart}|${datePart}|${likesPart}|${commentsPart}|${flagsPart}|${p.offset}${batchPart}${backfillPart}${groupJobPart}`;
}

export interface QueryGuardToken {
  readonly seq: number;
  readonly viewKey: string;
}

export interface ViewQueryGuard {
  setActiveView(viewKey: string): void;
  beginRequest(viewKey: string): QueryGuardToken;
  isCurrent(token: QueryGuardToken): boolean;
  getCurrentViewKey(): string;
}

/**
 * Monotonic generation + canonical view-key guard ensuring delayed async responses
 * from an earlier page, directory, filter, sort, search, or pagination offset can
 * NEVER overwrite state, header, loading indicators, or notifications of the current view.
 */
export function createViewQueryGuard(initialViewKey = ''): ViewQueryGuard {
  let seq = 0;
  let currentViewKey = initialViewKey;
  return {
    setActiveView(viewKey: string): void {
      if (viewKey !== currentViewKey) {
        currentViewKey = viewKey;
        seq += 1;
      }
    },
    beginRequest(viewKey: string): QueryGuardToken {
      currentViewKey = viewKey;
      seq += 1;
      return { seq, viewKey };
    },
    isCurrent(token: QueryGuardToken): boolean {
      return token.seq === seq && token.viewKey === currentViewKey;
    },
    getCurrentViewKey(): string {
      return currentViewKey;
    },
  };
}

export type PluginSseAction = 'ignore' | 'tasks' | 'library' | 'preindex';

/**
 * Classifies incoming Workbench SSE events so workspace heartbeats, other plugins,
 * and read-only plugin POSTs (like /library/precheck or /library/pages/visit) NEVER
 * trigger idle request storms, while real task and library mutations stay live.
 */
export function classifyPluginSseEvent(ev: unknown, pluginId: string): PluginSseAction {
  if (!ev || typeof ev !== 'object') return 'ignore';
  const rec = ev as { reason?: unknown; topics?: unknown };
  const reason = typeof rec.reason === 'string' ? rec.reason.trim() : '';
  const topics = Array.isArray(rec.topics)
    ? rec.topics.filter((t): t is string => typeof t === 'string')
    : [];

  if (topics.length > 0 && !topics.includes('plugins')) {
    return 'ignore';
  }
  if (!reason) {
    return 'ignore';
  }

  const pluginPrefix = `plugin:${pluginId}:`;
  if (reason === `plugin:${pluginId}`) {
    return 'tasks';
  }
  if (reason.startsWith(pluginPrefix)) {
    const suffix = reason.slice(pluginPrefix.length);
    if (suffix === 'post-exporter-library-updated') return 'library';
    if (suffix === 'post-exporter-preindex-updated') return 'preindex';
    return 'tasks';
  }
  if (reason.startsWith('plugin:')) {
    return 'ignore';
  }

  if (
    reason === `plugins:enable:${pluginId}` ||
    reason === `plugins:disable:${pluginId}` ||
    reason === `plugins:reload:${pluginId}`
  ) {
    return 'library';
  }

  const apiPrefix = `/api/plugins/${pluginId}/`;
  if (reason.startsWith(apiPrefix)) {
    const sub = reason.slice(apiPrefix.length);
    // Library routes emit explicit semantic plugin:* events when persisted state changes;
    // ignoring raw HTTP route echoes prevents feedback loops on read-only POSTs and double fetches.
    if (sub.startsWith('library/')) {
      return 'ignore';
    }
    if (sub.startsWith('jobs') || sub.startsWith('sheets/')) {
      return 'tasks';
    }
    return 'ignore';
  }

  return 'ignore';
}

export function buildPrecheckRequestKey(params: {
  readonly pageId: string;
  readonly mode: 'selected' | 'spec';
  readonly selectedPostRowIds: readonly string[];
  readonly rowSpec: string;
  readonly fieldGroup: BackfillFieldGroup;
}): string {
  if (params.mode === 'selected') {
    const sorted = [...params.selectedPostRowIds].sort().join(',');
    return `${params.pageId}|selected|${params.fieldGroup}|${sorted}`;
  }
  return `${params.pageId}|spec|${params.fieldGroup}|${params.rowSpec.trim()}`;
}

export function applyBookmarkStateToPayload<
  TPost extends { readonly id: string; readonly bookmarked: boolean },
  TPayload extends {
    readonly posts: readonly TPost[];
    readonly facets: { readonly bookmarked: number };
  },
>(payload: TPayload, postId: string, nextBookmarked: boolean): TPayload {
  const existing = payload.posts.find((p) => p.id === postId);
  if (!existing || existing.bookmarked === nextBookmarked) {
    return payload;
  }
  const delta = nextBookmarked ? 1 : -1;
  return {
    ...payload,
    posts: payload.posts.map((p) => (p.id === postId ? { ...p, bookmarked: nextBookmarked } : p)),
    facets: {
      ...payload.facets,
      bookmarked: Math.max(0, payload.facets.bookmarked + delta),
    },
  };
}
