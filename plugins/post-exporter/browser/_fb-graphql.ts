import { asRecord, fetchWithoutIntercept, isRecord, numVal, strVal } from './_common.js';
import { compactCapturedText, MAX_PACKET_CHARS } from './_filters.js';

export type FbGraphqlFeedKind = 'timeline' | 'reels' | 'group';

export interface FbTimelineTemplate {
  readonly kind?: FbGraphqlFeedKind;
  readonly friendlyName?: string;
  readonly docId: string;
  readonly variablesTemplate: Record<string, unknown>;
  readonly pageId: string;
  readonly capturedAtMs: number;
}
export interface FbTimelinePageInfo {
  readonly hasNextPage: boolean;
  readonly endCursor: string | null;
}
export interface FbTimelineCursorPageResponse {
  readonly ok: boolean;
  readonly packets: ReadonlyArray<{
    readonly seq: number;
    readonly url: string;
    readonly status: number;
    readonly rawText: string;
  }>;
  readonly pageInfo: FbTimelinePageInfo;
  readonly empty200?: boolean;
  readonly error?: string;
}
const FRIENDLY_TIMELINE = 'ProfileCometTimelineFeedRefetchQuery';
const FRIENDLY_REELS = 'ProfileCometAppCollectionReelsRendererPaginationQuery';
const FRIENDLY_GROUP = 'GroupsCometFeedRegularStoriesPaginationQuery';

const FRIENDLY_TO_KIND: Readonly<Record<string, FbGraphqlFeedKind>> = {
  ProfileCometTimelineFeedRefetchQuery: 'timeline',
  ProfileCometAppCollectionReelsRendererPaginationQuery: 'reels',
  ProfileCometAppCollectionReelsGridRefetchQuery: 'reels',
  GroupsCometFeedRegularStoriesPaginationQuery: 'group',
};

const DEFAULT_FRIENDLY_BY_KIND: Readonly<Record<FbGraphqlFeedKind, string>> = {
  timeline: FRIENDLY_TIMELINE,
  reels: FRIENDLY_REELS,
  group: FRIENDLY_GROUP,
};

const FEED_HINT_RE =
  /ProfileCometTimelineFeedRefetchQuery|ProfileCometAppCollectionReels|GroupsCometFeedRegularStories|timeline_list_feed_units|timeline_feed_units|group_feed|app_collection|profile_reels|page_items|items|aggregated_stories/;
const COMMENT_NOISE_RE = /comment|feedback|\bufi\b/i;
const EMPTY_PI: FbTimelinePageInfo = { hasNextPage: false, endCursor: null };
const fail = (error: string): FbTimelineCursorPageResponse => ({
  ok: false,
  packets: [],
  pageInfo: EMPTY_PI,
  error,
});
const strOrNum = (v: unknown): string =>
  typeof v === 'string' || typeof v === 'number' ? String(v) : '';

function readBodyForm(body: unknown): URLSearchParams | FormData | null {
  if (typeof body === 'string') return new URLSearchParams(body);
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return body;
  if (typeof FormData !== 'undefined' && body instanceof FormData) return body;
  return null;
}

export function resolveFbFriendlyKind(friendlyName: string): FbGraphqlFeedKind | null {
  return FRIENDLY_TO_KIND[friendlyName.trim()] ?? null;
}

export function captureFbTimelineTemplateFromBody(
  url: string,
  body: unknown,
): FbTimelineTemplate | null {
  if (!url.toLowerCase().includes('/api/graphql')) return null;
  const form = readBodyForm(body);
  if (!form) return null;
  const get = (k: string): string => {
    const v = form.get(k);
    return typeof v === 'string' ? v.trim() : '';
  };
  const friendlyName = get('fb_api_req_friendly_name');
  const kind = resolveFbFriendlyKind(friendlyName);
  if (!kind) return null;
  const docId = get('doc_id');
  const varsRaw = get('variables');
  if (!docId || !varsRaw) return null;
  try {
    const parsed: unknown = JSON.parse(varsRaw);
    if (!isRecord(parsed)) return null;
    const pageId = strVal(parsed['id']).trim() || strVal(parsed['groupID']).trim();
    return {
      kind,
      friendlyName,
      docId,
      variablesTemplate: parsed,
      pageId,
      capturedAtMs: Date.now(),
    };
  } catch {
    return null;
  }
}

function parseNdjsonObjects(rawText: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of rawText.replace(/^\s*for\s*\(\s*;\s*;\s*\)\s*;\s*/, '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      const parsed: unknown = JSON.parse(t);
      if (isRecord(parsed)) out.push(parsed);
    } catch {
      // Skip non-JSON chunk
    }
  }
  return out;
}

function findPageInfoInNode(
  value: unknown,
  depth: number,
  inFeedContainer: boolean,
): FbTimelinePageInfo | null {
  if (depth > 14 || value === null || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findPageInfoInNode(item, depth + 1, inFeedContainer);
      if (hit) return hit;
    }
    return null;
  }
  const rec = value as Record<string, unknown>;
  const pi = rec['page_info'];
  if (
    inFeedContainer &&
    isRecord(pi) &&
    (typeof pi['has_next_page'] === 'boolean' || typeof pi['end_cursor'] === 'string')
  ) {
    const ec = pi['end_cursor'];
    return {
      hasNextPage: pi['has_next_page'] === true,
      endCursor: typeof ec === 'string' && ec ? ec : null,
    };
  }
  for (const k of Object.keys(rec)) {
    if (COMMENT_NOISE_RE.test(k)) continue;
    const hit = findPageInfoInNode(rec[k], depth + 1, inFeedContainer || FEED_HINT_RE.test(k));
    if (hit) return hit;
  }
  return null;
}

export function extractFbPageInfoFromRawNdjson(rawText: string): FbTimelinePageInfo {
  let best = EMPTY_PI;
  for (const obj of parseNdjsonObjects(rawText)) {
    const pathHint = Array.isArray(obj['path']) ? obj['path'].map(String).join('.') : '';
    const meta = `${strVal(obj['label'])} ${pathHint}`;
    if (COMMENT_NOISE_RE.test(meta)) continue;
    const found = findPageInfoInNode(obj, 0, FEED_HINT_RE.test(meta));
    if (found) best = found;
  }
  return best;
}

export function checkFbGraphqlErrors(rawText: string): string | null {
  for (const obj of parseNdjsonObjects(rawText)) {
    if (obj['error'] !== undefined && obj['error'] !== null && obj['error'] !== 0) {
      return (
        strVal(obj['errorSummary']) ||
        strVal(obj['errorDescription']) ||
        `FB_GRAPHQL_ERROR_${String(obj['error'])}`
      );
    }
    if (Array.isArray(obj['errors']) && obj['errors'].length > 0) {
      const first = asRecord(obj['errors'][0]);
      return strVal(first['message']) || strVal(first['summary']) || 'FB_GRAPHQL_ERRORS_NONEMPTY';
    }
  }
  return null;
}

function resolveLiveRelayHelpers() {
  const win = window as Window & { require?: (name: string) => unknown };
  if (typeof win.require !== 'function') return null;
  const safeReq = (name: string): unknown => {
    try {
      return win.require?.(name) ?? null;
    } catch {
      return null;
    }
  };
  const getAsyncParams = safeReq('getAsyncParams');
  if (typeof getAsyncParams !== 'function') return null;
  const lsdToken = strVal(asRecord(safeReq('LSD'))['token']).trim();
  if (!lsdToken) return null;
  const cu = safeReq('CurrentUser') as { getID?: () => unknown } | null;
  const uid = cu && typeof cu.getID === 'function' ? cu.getID() : '';
  return {
    getAsyncParams: getAsyncParams as (method: string) => Record<string, unknown>,
    userId: strOrNum(uid),
    lsdToken,
    asbdId: strOrNum(asRecord(safeReq('BDHeaderConfig'))['ASBD_ID']),
  };
}

export function handleReadFbTimelineTemplate(template: FbTimelineTemplate | null): {
  readonly ready: boolean;
  readonly docId?: string;
  readonly pageId?: string;
} {
  if (!template || !resolveLiveRelayHelpers()) return { ready: false };
  return {
    ready: true,
    docId: template.docId,
    ...(template.pageId ? { pageId: template.pageId } : {}),
  };
}

export async function handleFetchFbTimelineCursorPage(input: {
  readonly template: FbTimelineTemplate | null;
  readonly rawParams: unknown;
}): Promise<FbTimelineCursorPageResponse> {
  if (!input.template) return fail('FB_TIMELINE_TEMPLATE_MISSING');
  const helpers = resolveLiveRelayHelpers();
  if (!helpers) return fail('FB_RELAY_HELPERS_UNAVAILABLE');
  const kind: FbGraphqlFeedKind = input.template.kind ?? 'timeline';
  const friendlyName =
    input.template.friendlyName?.trim() || DEFAULT_FRIENDLY_BY_KIND[kind] || FRIENDLY_TIMELINE;
  const p = asRecord(input.rawParams);
  const vars = asRecord(JSON.parse(JSON.stringify(input.template.variablesTemplate)));
  const optSec = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : null;
  vars['cursor'] = typeof p['cursor'] === 'string' && p['cursor'] ? p['cursor'] : null;

  if (kind === 'timeline') {
    vars['count'] = Math.max(1, Math.min(20, Math.trunc(numVal(p['count'], 5))));
    vars['beforeTime'] = optSec(p['beforeTimeSec']);
    vars['afterTime'] = optSec(p['afterTimeSec']);
    vars['omitPinnedPost'] = true;
    vars['postedBy'] = { group: 'OWNER' };
  } else if (kind === 'reels') {
    vars['count'] = Math.max(1, Math.min(20, Math.trunc(numVal(p['count'], 10))));
    if (!('scale' in vars)) vars['scale'] = 1;
    if (!('useDefaultActor' in vars)) vars['useDefaultActor'] = false;
    if (!('renderLocation' in vars)) vars['renderLocation'] = null;
  } else {
    vars['count'] = Math.max(1, Math.min(10, Math.trunc(numVal(p['count'], 3))));
    if (!('feedLocation' in vars)) vars['feedLocation'] = 'GROUP';
    if (!('feedType' in vars)) vars['feedType'] = 'DISCUSSION';
    if (!('sortingSetting' in vars)) vars['sortingSetting'] = 'CHRONOLOGICAL';
  }

  const form = new URLSearchParams();
  try {
    for (const [k, v] of Object.entries(asRecord(helpers.getAsyncParams('POST')))) {
      if (v !== undefined && v !== null) form.set(k, typeof v === 'string' ? v : String(v));
    }
  } catch {}
  if (helpers.userId) form.set('av', helpers.userId);
  form.set('server_timestamps', 'true');
  form.set('fb_api_caller_class', 'RelayModern');
  form.set('fb_api_req_friendly_name', friendlyName);
  form.set('variables', JSON.stringify(vars));
  form.set('doc_id', input.template.docId);

  try {
    const resp = await fetchWithoutIntercept('/api/graphql/', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-fb-friendly-name': friendlyName,
        'x-fb-lsd': helpers.lsdToken,
        ...(helpers.asbdId ? { 'x-asbd-id': helpers.asbdId } : {}),
      },
      body: form.toString(),
    });
    if (!resp.ok) return fail(`FB_GRAPHQL_HTTP_${resp.status}`);
    const rawText = await resp.text();
    const gqlErr = checkFbGraphqlErrors(rawText);
    if (gqlErr) return fail(gqlErr);
    const pageInfo = extractFbPageInfoFromRawNdjson(rawText);
    const compact = compactCapturedText('facebook', rawText, MAX_PACKET_CHARS);
    const url = resp.url || 'https://www.facebook.com/api/graphql/';
    const packets = compact ? [{ seq: 0, url, status: resp.status, rawText: compact }] : [];
    const empty200 = packets.length === 0 && !pageInfo.endCursor;
    return { ok: true, packets, pageInfo, ...(empty200 ? { empty200: true } : {}) };
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}
