import type {
  PostEditedStatus,
  PostOriginType,
  PostTypeLabel,
  UnifiedPostRecord,
} from '../../../../src/shared/plugin-sdk.js';
import {
  extractFacebookPageNumericId,
  extractFacebookPageVanitySlug,
  normalizeFacebookNumericId,
} from '../../shared/fb-page-attribution.js';
import type { ExportMode } from '../types.js';
import {
  asArray,
  asNonEmptyString,
  asNonNegInt,
  asString,
  decodeFeedbackPfbid,
  extractAttachmentsDetails,
  extractFbMediaHintFromNode,
  extractMediaHints,
  isRecord,
  parseTrackingJson,
  pushUniqueUrl,
  sanitizeFbMediaHintUrl,
  walkFeedbacks,
  type FeedbackAggregate,
  type JsonRecord,
} from './fb-packet-extractors.js';
export type { FeedbackAggregate };

export interface ParsedFbPost extends UnifiedPostRecord {
  readonly isPinned: boolean;
  readonly feedbackId: string | null;
  readonly aliasIds: readonly string[];
  readonly ephemeralMediaHintUrl?: string | null;
}

const EPHEMERAL_MEDIA_HINT_TTL_MS = 30 * 60_000;
const EPHEMERAL_MEDIA_HINT_MAX_ENTRIES = 2000;

interface EphemeralMediaHintEntry {
  readonly hintUrl: string;
  readonly expiresAtMs: number;
}

const ephemeralMediaHintCache = new Map<string, EphemeralMediaHintEntry>();

function buildEphemeralHintLookupKeys(rawPostUrl: string): string[] {
  const trimmed = rawPostUrl.trim();
  if (!trimmed) return [];
  const keys = [trimmed];
  try {
    const parsed = new URL(trimmed);
    const origin = parsed.origin.toLowerCase();
    const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    const keepParams = new URLSearchParams();
    for (const k of ['story_fbid', 'v', 'id', 'fbid', 'multi_permalinks'] as const) {
      const val = parsed.searchParams.get(k);
      if (val) keepParams.set(k, val);
    }
    const qs = keepParams.toString();
    const canonical = `${origin}${pathname}${qs ? `?${qs}` : ''}`;
    if (!keys.includes(canonical)) keys.push(canonical);
  } catch {
    // Non-URL key: exact trimmed form only
  }
  return keys;
}

function pruneExpiredEphemeralHints(nowMs: number): void {
  for (const [k, v] of ephemeralMediaHintCache.entries()) {
    if (v.expiresAtMs <= nowMs) {
      ephemeralMediaHintCache.delete(k);
    }
  }
  while (ephemeralMediaHintCache.size > EPHEMERAL_MEDIA_HINT_MAX_ENTRIES) {
    const oldestKey = ephemeralMediaHintCache.keys().next().value;
    if (!oldestKey) break;
    ephemeralMediaHintCache.delete(oldestKey);
  }
}

export function rememberEphemeralMediaHint(
  postUrl: string,
  hintUrl: string | null | undefined,
  nowMs = Date.now(),
): boolean {
  const safeHint = sanitizeFbMediaHintUrl(hintUrl);
  if (!safeHint) return false;
  const keys = buildEphemeralHintLookupKeys(postUrl);
  if (keys.length === 0) return false;
  pruneExpiredEphemeralHints(nowMs);
  const entry: EphemeralMediaHintEntry = {
    hintUrl: safeHint,
    expiresAtMs: nowMs + EPHEMERAL_MEDIA_HINT_TTL_MS,
  };
  for (const key of keys) {
    ephemeralMediaHintCache.delete(key);
    ephemeralMediaHintCache.set(key, entry);
  }
  pruneExpiredEphemeralHints(nowMs);
  return true;
}

export function lookupEphemeralMediaHint(postUrl: string, nowMs = Date.now()): string | null {
  const keys = buildEphemeralHintLookupKeys(postUrl);
  for (const key of keys) {
    const entry = ephemeralMediaHintCache.get(key);
    if (!entry) continue;
    if (entry.expiresAtMs <= nowMs) {
      ephemeralMediaHintCache.delete(key);
      continue;
    }
    return entry.hintUrl;
  }
  return null;
}

export function clearEphemeralMediaHintCache(): void {
  ephemeralMediaHintCache.clear();
}

export interface DateWindowState {
  readonly consecutiveOlderNonPinned: number;
}

export interface DateWindowEvalResult<T extends ParsedFbPost = ParsedFbPost> {
  readonly accepted: T[];
  readonly shouldStopEarly: boolean;
  readonly state: DateWindowState;
}

export interface FinalizedFbPostEntry {
  readonly recordKey: string;
  readonly post: ParsedFbPost;
}

export interface FbStreamAccumulator {
  ingestJsonObject(payload: unknown, rawPacketSource: string): void;
  ingestSsrScriptText(scriptText: string): number;
  ingestNdjsonText(ndjsonText: string): number;
  finalize(): ParsedFbPost[];
  finalizeEntries(): FinalizedFbPostEntry[];
  getFeedbackMap(): ReadonlyMap<string, FeedbackAggregate>;
  getResolvedTargetOwnerId(): string | null;
  getTargetOwnerResolutionStatus(): 'explicit' | 'resolved' | 'conflict' | 'unresolved';
}

interface InternalMutableStory {
  mergeKey: string;
  explicitPostId: string | null;
  postId: string | null;
  postUrl: string | null;
  hasOuterDisplayUrl: boolean;
  publishedAtEpochMs: number | null;
  imageUrls: string[];
  mediaHintUrl: string | null;
  feedbackId: string | null;
  likesCount: number | null;
  commentsCount: number | null;
  sharesCount: number | null;
  viewsCount: number | null;
  contentText: string;
  postType: PostTypeLabel | null;
  originType: PostOriginType;
  editedStatus: PostEditedStatus;
  explicitOuterAuthorIds: Set<string>;
  fallbackOwnerId: string | null;
  fallbackOwnerName: string | null;
  outerAttributionUrls: Set<string>;
  authorName: string;
  isPinned: boolean;
  aliasIds: Set<string>;
  rawPacketSource: string;
  orderIndex: number;
}

function findDeepText(obj: unknown, key: string, maxDepth = 5): string | null {
  if (maxDepth < 0 || !isRecord(obj)) return null;
  const direct = obj[key];
  if (isRecord(direct)) {
    const txt = asNonEmptyString(direct.text);
    if (txt) return txt;
  }
  for (const val of Object.values(obj)) {
    if (isRecord(val)) {
      const found = findDeepText(val, key, maxDepth - 1);
      if (found) return found;
    }
  }
  return null;
}

function findFeedbackIdInStory(story: JsonRecord): string | null {
  if (isRecord(story.feedback)) {
    const direct = asNonEmptyString(story.feedback.id);
    if (direct) return direct;
  }
  const sections = isRecord(story.comet_sections) ? story.comet_sections : null;
  if (sections && isRecord(sections.feedback) && isRecord(sections.feedback.story)) {
    const fbStory = sections.feedback.story;
    if (isRecord(fbStory.feedback)) {
      const id = asNonEmptyString(fbStory.feedback.id);
      if (id) return id;
    }
    if (
      isRecord(fbStory.feedback_context) &&
      isRecord(fbStory.feedback_context.feedback_target_with_context)
    ) {
      const id = asNonEmptyString(fbStory.feedback_context.feedback_target_with_context.id);
      if (id) return id;
    }
  }
  if (isRecord(story.fb_reel_react_button) && isRecord(story.fb_reel_react_button.story)) {
    const btnStory = story.fb_reel_react_button.story;
    if (isRecord(btnStory.feedback)) {
      const id = asNonEmptyString(btnStory.feedback.id);
      if (id) return id;
    }
  }
  return null;
}

function extractCreationTimeSec(story: JsonRecord): number | null {
  const direct = asNonNegInt(story.creation_time);
  if (direct !== null) return direct;

  const sections = isRecord(story.comet_sections) ? story.comet_sections : null;
  if (sections) {
    if (isRecord(sections.timestamp) && isRecord(sections.timestamp.story)) {
      const ts = asNonNegInt(sections.timestamp.story.creation_time);
      if (ts !== null) return ts;
    }
    if (
      isRecord(sections.context_layout) &&
      isRecord(sections.context_layout.story) &&
      isRecord(sections.context_layout.story.comet_sections)
    ) {
      const metas = asArray(sections.context_layout.story.comet_sections.metadata);
      for (const m of metas) {
        if (isRecord(m) && isRecord(m.story)) {
          const ts = asNonNegInt(m.story.creation_time);
          if (ts !== null) return ts;
        }
      }
    }
  }

  const tracking = parseTrackingJson(story.tracking);
  if (tracking && isRecord(tracking.page_insights)) {
    for (const insight of Object.values(tracking.page_insights)) {
      if (isRecord(insight) && isRecord(insight.post_context)) {
        const ts = asNonNegInt(insight.post_context.publish_time);
        if (ts !== null) return ts;
      }
    }
  }

  return null;
}

function extractMessageText(story: JsonRecord): string | null {
  if (isRecord(story.message)) {
    const direct = asNonEmptyString(story.message.text);
    if (direct) return direct;
  }
  const sections = isRecord(story.comet_sections) ? story.comet_sections : null;
  if (sections && isRecord(sections.content) && isRecord(sections.content.story)) {
    const contentStory = sections.content.story;
    if (isRecord(contentStory.message)) {
      const t = asNonEmptyString(contentStory.message.text);
      if (t) return t;
    }
    if (
      isRecord(contentStory.comet_sections) &&
      isRecord(contentStory.comet_sections.message) &&
      isRecord(contentStory.comet_sections.message.story) &&
      isRecord(contentStory.comet_sections.message.story.message)
    ) {
      const t = asNonEmptyString(contentStory.comet_sections.message.story.message.text);
      if (t) return t;
    }
  }
  if (sections && isRecord(sections.message)) {
    const deep = findDeepText(sections.message, 'message', 3);
    if (deep) return deep;
  }
  return null;
}

function extractOriginType(story: JsonRecord, fallbackIsReshare: boolean | null): PostOriginType {
  const sections = isRecord(story.comet_sections) ? story.comet_sections : null;
  const contentStory =
    sections && isRecord(sections.content) && isRecord(sections.content.story)
      ? sections.content.story
      : null;
  const contentSections =
    contentStory && isRecord(contentStory.comet_sections) ? contentStory.comet_sections : null;

  const hasAttached =
    isRecord(story.attached_story) ||
    Boolean(sections && isRecord(sections.attached_story)) ||
    Boolean(contentStory && isRecord(contentStory.attached_story)) ||
    Boolean(contentSections && isRecord(contentSections.attached_story));
  if (hasAttached) return '转贴';
  if (story.is_reshare === true) return '转贴';
  if (story.is_reshare === false) return '原创贴';
  if (fallbackIsReshare === true) return '转贴';
  if (fallbackIsReshare === false) return '原创贴';

  // Explicit Relay GraphQL negative evidence: attached_story key was queried and returned null
  const hasExplicitNullAttached =
    (Object.prototype.hasOwnProperty.call(story, 'attached_story') &&
      story.attached_story === null) ||
    (contentStory !== null &&
      Object.prototype.hasOwnProperty.call(contentStory, 'attached_story') &&
      contentStory.attached_story === null) ||
    (contentSections !== null &&
      Object.prototype.hasOwnProperty.call(contentSections, 'attached_story') &&
      contentSections.attached_story === null);
  if (hasExplicitNullAttached) return '原创贴';

  return '无法识别';
}

function extractEditStatus(story: JsonRecord): PostEditedStatus {
  const candidates: unknown[] = [story.edit_history];
  const sections = isRecord(story.comet_sections) ? story.comet_sections : null;
  if (sections && isRecord(sections.content) && isRecord(sections.content.story)) {
    candidates.push(sections.content.story.edit_history);
  }
  if (sections && isRecord(sections.context_layout) && isRecord(sections.context_layout.story)) {
    candidates.push(sections.context_layout.story.edit_history);
  }
  for (const eh of candidates) {
    if (isRecord(eh)) {
      const cnt = asNonNegInt(eh.count);
      if (cnt !== null) {
        return cnt > 0 ? '已改贴' : '未改贴';
      }
    }
  }
  return '无法识别';
}

function detectPinned(story: JsonRecord): boolean {
  if (story.is_pinned === true || story.is_featured === true) return true;
  const pinnedState = asString(story.pinned_post_state);
  if (
    pinnedState &&
    pinnedState.toUpperCase() !== 'NONE' &&
    pinnedState.toUpperCase() !== 'UNPINNED'
  ) {
    return true;
  }
  const sections = isRecord(story.comet_sections) ? story.comet_sections : null;
  if (sections && isRecord(sections.context_layout) && isRecord(sections.context_layout.story)) {
    const cl = sections.context_layout.story;
    if (cl.is_pinned === true || cl.is_featured === true) return true;
    const clState = asString(cl.pinned_post_state);
    if (clState && clState.toUpperCase() !== 'NONE' && clState.toUpperCase() !== 'UNPINNED') {
      return true;
    }
    if (isRecord(cl.comet_sections) && Array.isArray(cl.comet_sections.metadata)) {
      for (const m of cl.comet_sections.metadata) {
        if (!isRecord(m)) continue;
        const t = asString(m.__typename)?.toLowerCase() ?? '';
        if (t.includes('pinned') || t.includes('featured') || t.includes('highlight')) {
          return true;
        }
      }
    }
  }
  if (Array.isArray(story.highlight_units) && story.highlight_units.length > 0) {
    return true;
  }
  return false;
}

function inferPostType(
  postUrl: string | null,
  att: ReturnType<typeof extractAttachmentsDetails>,
  contentText: string,
): PostTypeLabel {
  if (att.hasLive) return '直播';
  const isReelUrl = Boolean(postUrl?.includes('/reel/'));
  const isRegularVideoUrl = Boolean(postUrl?.includes('/videos/')) && !isReelUrl;
  if (isReelUrl || (att.hasReel && !isRegularVideoUrl)) return '短视频';
  if (att.hasVideo || isRegularVideoUrl) return '视频';
  if (att.hasPhoto || att.imageUrls.length > 0) return '图文';
  if (att.hasExternalLink) return '链接';
  if (contentText.trim().length > 0) return '纯文本';
  return '其他';
}

function extractActor(
  story: JsonRecord,
  fallbackOwnerId: string | null,
  fallbackOwnerName: string | null,
  isReshare: boolean,
): {
  explicitAuthorIds: string[];
  authorName: string;
  fallbackOwnerId: string | null;
  fallbackOwnerName: string | null;
} {
  const actorSources: unknown[] = [story.actors];
  const sections = isRecord(story.comet_sections) ? story.comet_sections : null;
  if (sections && isRecord(sections.content) && isRecord(sections.content.story)) {
    actorSources.push(sections.content.story.actors);
  }
  const contextStory =
    sections && isRecord(sections.context_layout) && isRecord(sections.context_layout.story)
      ? sections.context_layout.story
      : null;
  if (contextStory) {
    actorSources.push(contextStory.actors);
  }
  const contextSections =
    contextStory && isRecord(contextStory.comet_sections) ? contextStory.comet_sections : null;
  if (contextSections && isRecord(contextSections.title) && isRecord(contextSections.title.story)) {
    actorSources.push(contextSections.title.story.actors);
  }
  if (
    contextSections &&
    isRecord(contextSections.actor_photo) &&
    isRecord(contextSections.actor_photo.story)
  ) {
    actorSources.push(contextSections.actor_photo.story.actors);
  }

  const explicitAuthorIds: string[] = [];
  const seenIds = new Set<string>();
  let authorName = '';

  for (const list of actorSources) {
    for (const actor of asArray(list)) {
      if (!isRecord(actor)) continue;
      const id = asNonEmptyString(actor.id);
      const name = asNonEmptyString(actor.name);
      if (id && !seenIds.has(id)) {
        seenIds.add(id);
        explicitAuthorIds.push(id);
      }
      if (!authorName && name) {
        authorName = name;
      }
    }
  }

  if (isReshare) {
    return {
      explicitAuthorIds,
      authorName,
      fallbackOwnerId: null,
      fallbackOwnerName: null,
    };
  }
  const tracking = parseTrackingJson(story.tracking);
  const trackingActor =
    asNonEmptyString(tracking?.content_owner_id_new) ?? asNonEmptyString(tracking?.profile_id);
  return {
    explicitAuthorIds,
    authorName,
    fallbackOwnerId: fallbackOwnerId ?? trackingActor ?? null,
    fallbackOwnerName: fallbackOwnerName ?? null,
  };
}

function normalizeFbStoryUrl(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    return trimmed;
  }
  if (trimmed.startsWith('/')) {
    return `https://www.facebook.com${trimmed}`;
  }
  return null;
}

function extractPostUrl(
  story: JsonRecord,
  attCandidateUrls: readonly string[],
  isReshare: boolean,
): {
  displayUrl: string | null;
  isOuterDisplayUrl: boolean;
  outerAttributionUrls: string[];
} {
  const sections = isRecord(story.comet_sections) ? story.comet_sections : null;
  const contentStory =
    sections && isRecord(sections.content) && isRecord(sections.content.story)
      ? sections.content.story
      : null;

  const rawOuterCandidates = [
    asNonEmptyString(story.wwwURL),
    asNonEmptyString(contentStory?.wwwURL),
    asNonEmptyString(story.permalink_url),
    asNonEmptyString(contentStory?.permalink_url),
    asNonEmptyString(story.url),
    asNonEmptyString(contentStory?.url),
  ];

  const outerAttributionUrls: string[] = [];
  const seenOuter = new Set<string>();
  let outerDisplayUrl: string | null = null;
  for (const raw of rawOuterCandidates) {
    const normalized = normalizeFbStoryUrl(raw);
    if (!normalized) continue;
    if (!outerDisplayUrl) outerDisplayUrl = normalized;
    if (!seenOuter.has(normalized)) {
      seenOuter.add(normalized);
      outerAttributionUrls.push(normalized);
    }
  }

  if (outerDisplayUrl) {
    return {
      displayUrl: outerDisplayUrl,
      isOuterDisplayUrl: true,
      outerAttributionUrls,
    };
  }

  if (isReshare) {
    return {
      displayUrl: null,
      isOuterDisplayUrl: false,
      outerAttributionUrls,
    };
  }

  const reelUrl = attCandidateUrls.find((u) => u.includes('/reel/')) ?? null;
  const fallbackMediaUrl = normalizeFbStoryUrl(reelUrl ?? attCandidateUrls[0] ?? null);
  return {
    displayUrl: fallbackMediaUrl,
    isOuterDisplayUrl: false,
    outerAttributionUrls,
  };
}

function normalizeOriginPrecedence(prev: PostOriginType, next: PostOriginType): PostOriginType {
  if (prev === '转贴' || next === '转贴') return '转贴';
  if (prev === '原创贴' || next === '原创贴') return '原创贴';
  return '无法识别';
}

function normalizeEditPrecedence(prev: PostEditedStatus, next: PostEditedStatus): PostEditedStatus {
  if (prev === '已改贴' || next === '已改贴') return '已改贴';
  if (prev === '未改贴' || next === '未改贴') return '未改贴';
  return '无法识别';
}

export function createFbStreamAccumulator(
  sourceUrl: string,
  mode: ExportMode,
): FbStreamAccumulator {
  const feedbackMap = new Map<string, FeedbackAggregate>();
  const storiesByKey = new Map<string, InternalMutableStory>();
  const aliasToKey = new Map<string, string>();
  const sharedVideoIds = new Set<string>();
  const explicitTargetNumericId = extractFacebookPageNumericId(sourceUrl);
  const targetVanitySlug = explicitTargetNumericId
    ? null
    : extractFacebookPageVanitySlug(sourceUrl);
  const resolvedPrimaryOwnerIds = new Set<string>();
  const resolvedDelegatePageIds = new Set<string>();
  let orderCounter = 0;

  const matchesTargetVanity = (raw: string | null): boolean => {
    if (!targetVanitySlug || !raw) return false;
    const trimmed = raw.trim();
    if (!trimmed) return false;
    if (trimmed.toLowerCase() === targetVanitySlug) return true;
    const slugFromUrl = extractFacebookPageVanitySlug(trimmed);
    return slugFromUrl !== null && slugFromUrl === targetVanitySlug;
  };

  const tryRecordVanityEntityBinding = (rec: JsonRecord): void => {
    if (!targetVanitySlug) return;
    const vanitySignals = [
      asNonEmptyString(rec.vanity),
      asNonEmptyString(rec.username),
      asNonEmptyString(rec.url),
      asNonEmptyString(rec.profile_url),
      asNonEmptyString(rec.canonical_url),
      asNonEmptyString(rec.wwwURL),
    ];
    if (!vanitySignals.some(matchesTargetVanity)) return;

    // On Facebook New Pages Experience (NPE), a single page entity carries BOTH a primary profile/actor ID
    // (`rec.id` / `userID` / `profile_id` / `entity_id` / `pageID`) AND a distinct legacy `delegate_page.id`.
    // Keep them strictly separated so NPE's dual IDs never falsely collapse into ambiguity, while two distinct
    // primary profile/actor IDs still surface as an explicit conflict.
    const primaryCandidates = [
      asNonEmptyString(rec.id),
      asNonEmptyString(rec.userID),
      asNonEmptyString(rec.profile_id),
      asNonEmptyString(rec.entity_id),
      asNonEmptyString(rec.pageID),
    ];
    let recordedPrimary = false;
    for (const rawId of primaryCandidates) {
      const numeric = normalizeFacebookNumericId(rawId);
      if (numeric) {
        resolvedPrimaryOwnerIds.add(numeric);
        recordedPrimary = true;
        break;
      }
    }
    const delegatePage = isRecord(rec.delegate_page) ? rec.delegate_page : null;
    const delegateCandidates = [
      asNonEmptyString(rec.delegate_page_id),
      delegatePage ? asNonEmptyString(delegatePage.id) : null,
    ];
    for (const rawId of delegateCandidates) {
      const numeric = normalizeFacebookNumericId(rawId);
      if (numeric && (!recordedPrimary || !resolvedPrimaryOwnerIds.has(numeric))) {
        resolvedDelegatePageIds.add(numeric);
      }
    }
  };

  const isCompatibleMergeTarget = (
    existingKey: string,
    incomingExplicitPostId: string | null,
    allowSameStoryNodeOrFeedback = false,
  ): boolean => {
    if (allowSameStoryNodeOrFeedback || !incomingExplicitPostId) return true;
    const existing = storiesByKey.get(existingKey);
    if (!existing || !existing.explicitPostId) return true;
    return existing.explicitPostId === incomingExplicitPostId;
  };

  const resolveMergeKey = (
    strongCandidates: readonly string[],
    videoCandidates: readonly string[],
    incomingExplicitPostId: string | null,
  ): string | null => {
    for (const c of strongCandidates) {
      const existing = aliasToKey.get(c);
      const isNodeOrFb = c.startsWith('node:') || c.startsWith('fb:');
      if (existing && isCompatibleMergeTarget(existing, incomingExplicitPostId, isNodeOrFb)) {
        return existing;
      }
    }
    for (const c of videoCandidates) {
      if (c.startsWith('video:') && sharedVideoIds.has(c.slice('video:'.length))) {
        continue;
      }
      const existing = aliasToKey.get(c);
      if (existing && isCompatibleMergeTarget(existing, incomingExplicitPostId, false)) {
        return existing;
      }
    }
    return null;
  };

  const registerAliases = (
    key: string,
    strongAliases: readonly string[],
    videoIds: readonly string[],
    rawExtras: readonly string[],
  ) => {
    const target = storiesByKey.get(key);
    for (const alias of strongAliases) {
      if (!alias) continue;
      aliasToKey.set(alias, key);
      target?.aliasIds.add(alias);
    }
    for (const vid of videoIds) {
      if (!vid) continue;
      const vAlias = `video:${vid}`;
      target?.aliasIds.add(vAlias);
      target?.aliasIds.add(vid);
      const existingOwnerKey = aliasToKey.get(vAlias);
      if (existingOwnerKey && existingOwnerKey !== key) {
        const existingOwner = storiesByKey.get(existingOwnerKey);
        if (
          existingOwner?.explicitPostId &&
          target?.explicitPostId &&
          existingOwner.explicitPostId !== target.explicitPostId
        ) {
          sharedVideoIds.add(vid);
          continue;
        }
      }
      if (!sharedVideoIds.has(vid)) {
        aliasToKey.set(vAlias, key);
      }
    }
    for (const extra of rawExtras) {
      if (!extra) continue;
      target?.aliasIds.add(extra);
    }
  };

  const mergeStoryCandidate = (
    story: JsonRecord,
    rawPacketSource: string,
    extraVideoId?: string | null,
  ) => {
    const tracking = parseTrackingJson(story.tracking);
    const att = extractAttachmentsDetails(story.attachments);
    if (isRecord(story.comet_sections) && isRecord(story.comet_sections.content)) {
      const cs = story.comet_sections.content.story;
      if (isRecord(cs)) {
        const innerAtt = extractAttachmentsDetails(cs.attachments);
        for (const u of innerAtt.imageUrls) pushUniqueUrl(att.imageUrls, u);
        for (const u of innerAtt.candidateUrls) pushUniqueUrl(att.candidateUrls, u);
        for (const vid of innerAtt.videoIds) {
          if (!att.videoIds.includes(vid)) att.videoIds.push(vid);
        }
        att.hasReel = att.hasReel || innerAtt.hasReel;
        att.hasLive = att.hasLive || innerAtt.hasLive;
        att.hasVideo = att.hasVideo || innerAtt.hasVideo;
        att.hasPhoto = att.hasPhoto || innerAtt.hasPhoto;
        att.hasExternalLink = att.hasExternalLink || innerAtt.hasExternalLink;
        if (!att.fallbackText && innerAtt.fallbackText) att.fallbackText = innerAtt.fallbackText;
        if (att.fallbackIsReshare === null && innerAtt.fallbackIsReshare !== null) {
          att.fallbackIsReshare = innerAtt.fallbackIsReshare;
        }
        if (!att.fallbackOwnerId && innerAtt.fallbackOwnerId) {
          att.fallbackOwnerId = innerAtt.fallbackOwnerId;
        }
        if (!att.fallbackOwnerName && innerAtt.fallbackOwnerName) {
          att.fallbackOwnerName = innerAtt.fallbackOwnerName;
        }
        if (att.fallbackCreationTimeSec === null && innerAtt.fallbackCreationTimeSec !== null) {
          att.fallbackCreationTimeSec = innerAtt.fallbackCreationTimeSec;
        }
        if (!att.fallbackFeedbackId && innerAtt.fallbackFeedbackId) {
          att.fallbackFeedbackId = innerAtt.fallbackFeedbackId;
        }
        if (!att.mediaHintUrl && innerAtt.mediaHintUrl) {
          att.mediaHintUrl = innerAtt.mediaHintUrl;
        }
      }
    }

    const videoIds: string[] = [];
    if (extraVideoId) videoIds.push(extraVideoId);
    for (const vid of att.videoIds) {
      if (!videoIds.includes(vid)) videoIds.push(vid);
    }
    const rawExplicitPostId =
      asNonEmptyString(story.post_id) ?? asNonEmptyString(tracking?.top_level_post_id) ?? null;
    // Facebook Video.creation_story SSR blocks often populate `post_id === videoId` before the full
    // outer Story packet supplies the true top-level `post_id`. Treat video-equal IDs as non-distinct
    // placeholders so the full Story merges cleanly, while two distinct outer `post_id`s sharing a
    // video ID NEVER merge.
    const explicitPostId =
      rawExplicitPostId && !videoIds.includes(rawExplicitPostId) ? rawExplicitPostId : null;
    const postId = rawExplicitPostId ?? extraVideoId ?? att.videoIds[0] ?? null;
    const feedbackId = findFeedbackIdInStory(story) ?? att.fallbackFeedbackId;
    const creationTimeSec = extractCreationTimeSec(story) ?? att.fallbackCreationTimeSec;
    const messageText = extractMessageText(story) ?? att.fallbackText ?? '';
    const originType = extractOriginType(story, att.fallbackIsReshare);
    const isReshare = originType === '转贴';
    const urlInfo = extractPostUrl(story, att.candidateUrls, isReshare);
    const editedStatus = extractEditStatus(story);
    const isPinned = detectPinned(story);
    const actor = extractActor(story, att.fallbackOwnerId, att.fallbackOwnerName, isReshare);
    const postType = inferPostType(urlInfo.displayUrl, att, messageText);
    const mediaHintUrl = att.mediaHintUrl ?? extractFbMediaHintFromNode(story);

    const strongAliases: string[] = [];
    if (explicitPostId) strongAliases.push(`post:${explicitPostId}`);
    if (feedbackId) strongAliases.push(`fb:${feedbackId}`);
    const storyNodeId = asNonEmptyString(story.id);
    if (storyNodeId) strongAliases.push(`node:${storyNodeId}`);

    const videoAliases: string[] = videoIds.map((vid) => `video:${vid}`);
    if (!explicitPostId && postId) {
      videoAliases.push(`post:${postId}`);
    }

    if (strongAliases.length === 0 && videoAliases.length === 0) return;

    const existingKey = resolveMergeKey(strongAliases, videoAliases, explicitPostId);
    const mergeKey =
      existingKey ??
      (explicitPostId ? `post:${explicitPostId}` : null) ??
      strongAliases[0] ??
      videoAliases[0] ??
      `seq:${orderCounter}`;
    let entry = storiesByKey.get(mergeKey);
    if (!entry) {
      entry = {
        mergeKey,
        explicitPostId,
        postId,
        postUrl: urlInfo.displayUrl,
        hasOuterDisplayUrl: urlInfo.isOuterDisplayUrl,
        publishedAtEpochMs: creationTimeSec !== null ? creationTimeSec * 1000 : null,
        imageUrls: [],
        mediaHintUrl,
        feedbackId,
        likesCount: null,
        commentsCount: null,
        sharesCount: null,
        viewsCount: att.fallbackViewsCount,
        contentText: messageText,
        postType,
        originType,
        editedStatus,
        explicitOuterAuthorIds: new Set<string>(actor.explicitAuthorIds),
        fallbackOwnerId: actor.fallbackOwnerId,
        fallbackOwnerName: actor.fallbackOwnerName,
        outerAttributionUrls: new Set<string>(urlInfo.outerAttributionUrls),
        authorName: actor.authorName,
        isPinned,
        aliasIds: new Set<string>(),
        rawPacketSource,
        orderIndex: orderCounter++,
      };
      storiesByKey.set(mergeKey, entry);
    } else {
      if (explicitPostId && !entry.explicitPostId) {
        entry.explicitPostId = explicitPostId;
      }
      if (
        explicitPostId &&
        (!entry.postId || entry.postId === extraVideoId || entry.postId === att.videoIds[0])
      ) {
        entry.postId = explicitPostId;
      } else if (!entry.postId && postId) {
        entry.postId = postId;
      }

      for (const u of urlInfo.outerAttributionUrls) {
        entry.outerAttributionUrls.add(u);
      }
      if (urlInfo.displayUrl) {
        if (!entry.postUrl) {
          entry.postUrl = urlInfo.displayUrl;
          entry.hasOuterDisplayUrl = urlInfo.isOuterDisplayUrl;
        } else if (!entry.hasOuterDisplayUrl && urlInfo.isOuterDisplayUrl) {
          entry.postUrl = urlInfo.displayUrl;
          entry.hasOuterDisplayUrl = true;
        } else if (urlInfo.displayUrl.includes('/reel/') && !entry.postUrl.includes('/reel/')) {
          entry.postUrl = urlInfo.displayUrl;
          entry.hasOuterDisplayUrl = entry.hasOuterDisplayUrl || urlInfo.isOuterDisplayUrl;
        }
      }

      if (entry.publishedAtEpochMs === null && creationTimeSec !== null) {
        entry.publishedAtEpochMs = creationTimeSec * 1000;
      }
      if (!entry.feedbackId && feedbackId) {
        entry.feedbackId = feedbackId;
      }
      if (
        att.fallbackViewsCount !== null &&
        (entry.viewsCount === null || att.fallbackViewsCount > entry.viewsCount)
      ) {
        entry.viewsCount = att.fallbackViewsCount;
      }
      if (!entry.contentText && messageText) {
        entry.contentText = messageText;
      }
      for (const id of actor.explicitAuthorIds) {
        entry.explicitOuterAuthorIds.add(id);
      }
      if (!entry.authorName && actor.authorName) {
        entry.authorName = actor.authorName;
      }
      if (!entry.fallbackOwnerId && actor.fallbackOwnerId) {
        entry.fallbackOwnerId = actor.fallbackOwnerId;
      }
      if (!entry.fallbackOwnerName && actor.fallbackOwnerName) {
        entry.fallbackOwnerName = actor.fallbackOwnerName;
      }
      entry.originType = normalizeOriginPrecedence(entry.originType, originType);
      if (entry.originType === '转贴' && !entry.hasOuterDisplayUrl) {
        entry.postUrl = null;
      }
      entry.editedStatus = normalizeEditPrecedence(entry.editedStatus, editedStatus);
      entry.isPinned = entry.isPinned || isPinned;
      if (postType === '短视频' || entry.postType === null || entry.postType === '其他') {
        entry.postType = postType;
      }
      if (!entry.mediaHintUrl && mediaHintUrl) {
        entry.mediaHintUrl = mediaHintUrl;
      }
    }

    for (const img of att.imageUrls) {
      pushUniqueUrl(entry.imageUrls, img);
    }
    const rawExtras: string[] = [];
    if (postId) rawExtras.push(postId);
    const pfbid = decodeFeedbackPfbid(feedbackId);
    if (pfbid) rawExtras.push(pfbid);
    registerAliases(mergeKey, strongAliases, videoIds, rawExtras);
  };

  const mergeVideoNode = (video: JsonRecord, rawPacketSource: string) => {
    const videoId = asNonEmptyString(video.id);
    if (!videoId) return;

    const images: string[] = [];
    const urls: string[] = [];
    const vids: string[] = [];
    const hints = extractMediaHints(video, images, urls, vids);

    if (isRecord(video.creation_story)) {
      mergeStoryCandidate(video.creation_story, rawPacketSource, videoId);
    }

    if (sharedVideoIds.has(videoId)) return;

    const mergeKey =
      resolveMergeKey([], [`video:${videoId}`, `post:${videoId}`], null) ?? `video:${videoId}`;
    let entry = storiesByKey.get(mergeKey);
    if (!entry) {
      const fallbackUrl = urls[0] ?? `https://www.facebook.com/reel/${videoId}/`;
      entry = {
        mergeKey,
        explicitPostId: null,
        postId: videoId,
        postUrl: fallbackUrl,
        hasOuterDisplayUrl: false,
        publishedAtEpochMs: null,
        imageUrls: [],
        mediaHintUrl: hints.mediaHintUrl,
        feedbackId: null,
        likesCount: null,
        commentsCount: null,
        sharesCount: null,
        viewsCount: hints.viewsCount,
        contentText: '',
        postType: hints.isLive ? '直播' : hints.isReel ? '短视频' : '视频',
        originType: '无法识别',
        editedStatus: '无法识别',
        explicitOuterAuthorIds: new Set<string>(),
        fallbackOwnerId: hints.ownerId ?? null,
        fallbackOwnerName: hints.ownerName ?? null,
        outerAttributionUrls: new Set<string>(),
        authorName: '',
        isPinned: false,
        aliasIds: new Set<string>(),
        rawPacketSource,
        orderIndex: orderCounter++,
      };
      storiesByKey.set(mergeKey, entry);
    }
    const isReshareEntry = entry.originType === '转贴';
    if (!isReshareEntry && urls[0] && (!entry.postUrl || urls[0].includes('/reel/'))) {
      entry.postUrl = urls[0];
    }
    for (const img of images) pushUniqueUrl(entry.imageUrls, img);
    if (!isReshareEntry && !entry.fallbackOwnerId && hints.ownerId) {
      entry.fallbackOwnerId = hints.ownerId;
    }
    if (!isReshareEntry && !entry.fallbackOwnerName && hints.ownerName) {
      entry.fallbackOwnerName = hints.ownerName;
    }
    if (
      hints.viewsCount !== null &&
      (entry.viewsCount === null || hints.viewsCount > entry.viewsCount)
    ) {
      entry.viewsCount = hints.viewsCount;
    }
    if (hints.isReel) entry.postType = '短视频';
    if (!entry.mediaHintUrl && hints.mediaHintUrl) {
      entry.mediaHintUrl = hints.mediaHintUrl;
    }
    registerAliases(mergeKey, [], [videoId], [videoId]);
  };

  const EMBEDDED_STORY_KEYS = new Set([
    'attached_story',
    'attached_story_layout',
    'shared_story',
    'original_story',
    'substory',
  ]);

  const pathTargetsEmbeddedStory = (rawPath: unknown): boolean =>
    asArray(rawPath).some((seg) => typeof seg === 'string' && EMBEDDED_STORY_KEYS.has(seg));

  const walkTopLevelUnits = (node: unknown, rawPacketSource: string, parentKey?: string) => {
    if (Array.isArray(node)) {
      for (const item of node) walkTopLevelUnits(item, rawPacketSource, parentKey);
      return;
    }
    if (!isRecord(node)) return;

    // 0. Relay streaming fragment targeting an embedded reshare (`attached_story`): NEVER emit as a standalone outer post
    if (isRecord(node.data) && Array.isArray(node.path) && pathTargetsEmbeddedStory(node.path)) {
      return;
    }

    if (targetVanitySlug) {
      tryRecordVanityEntityBinding(node);
    }

    // 1. Relay deferred result envelope: { __bbox: { result: { data, path } } }
    if (isRecord(node.result) && isRecord(node.result.data)) {
      const resultData = node.result.data;
      const resultPath = asArray(node.result.path);
      if (pathTargetsEmbeddedStory(resultPath)) {
        return;
      }
      const isVideoCreationStory =
        resultPath.length === 2 && resultPath[0] === 'video' && resultPath[1] === 'creation_story';
      if (isVideoCreationStory) {
        mergeStoryCandidate(resultData, rawPacketSource);
        return;
      }
      walkTopLevelUnits(resultData, rawPacketSource, 'result.data');
      return;
    }

    // 2. Video object (e.g. result.data.video on Reel page)
    if (
      (node.__typename === 'Video' || parentKey === 'video') &&
      asNonEmptyString(node.id) &&
      (isRecord(node.creation_story) ||
        node.shareable_url !== undefined ||
        node.permalink_url !== undefined ||
        node.__wb_media_hint_url !== undefined)
    ) {
      mergeVideoNode(node, rawPacketSource);
      return;
    }

    // 3. Feed edge node / Story object
    const isStoryLike =
      node.__typename === 'Story' ||
      (asNonEmptyString(node.post_id) !== null &&
        (node.creation_time !== undefined ||
          node.attachments !== undefined ||
          node.comet_sections !== undefined ||
          node.message !== undefined ||
          node.feedback !== undefined));

    if (isStoryLike) {
      if (targetVanitySlug) {
        for (const a of asArray(node.actors)) {
          if (isRecord(a)) tryRecordVanityEntityBinding(a);
        }
        const cs = isRecord(node.comet_sections) ? node.comet_sections : null;
        const contentStory =
          cs && isRecord(cs.content) && isRecord(cs.content.story) ? cs.content.story : null;
        if (contentStory) {
          for (const a of asArray(contentStory.actors)) {
            if (isRecord(a)) tryRecordVanityEntityBinding(a);
          }
        }
      }
      mergeStoryCandidate(node, rawPacketSource);
      return;
    }

    for (const [k, val] of Object.entries(node)) {
      if (
        EMBEDDED_STORY_KEYS.has(k) ||
        k === 'comet_sections' ||
        k === 'feedback' ||
        k === 'fb_reel_react_button'
      ) {
        continue;
      }
      if (val !== null && typeof val === 'object') {
        walkTopLevelUnits(val, rawPacketSource, k);
      }
    }
  };

  return {
    ingestJsonObject(payload: unknown, rawPacketSource: string): void {
      walkFeedbacks(payload, feedbackMap);
      walkTopLevelUnits(payload, rawPacketSource);
    },

    ingestSsrScriptText(scriptText: string): number {
      const trimmed = scriptText.trim();
      if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) {
        return 0;
      }
      try {
        const parsed: unknown = JSON.parse(trimmed);
        this.ingestJsonObject(parsed, 'fb_ssr_script');
        return 1;
      } catch {
        return 0;
      }
    },

    ingestNdjsonText(ndjsonText: string): number {
      const cleaned = ndjsonText.replace(/^for\s*\(\s*;\s*;\s*\)\s*;\s*/, '');
      const lines = cleaned.split(/\r?\n/);
      let parsedCount = 0;
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) continue;
        try {
          const parsed: unknown = JSON.parse(trimmed);
          this.ingestJsonObject(parsed, 'fb_graphql_ndjson');
          parsedCount += 1;
        } catch {
          // Ignore malformed partial chunk lines
        }
      }
      return parsedCount;
    },

    finalizeEntries(): FinalizedFbPostEntry[] {
      const nowMs = Date.now();
      const ordered = [...storiesByKey.values()].sort((a, b) => a.orderIndex - b.orderIndex);
      const result: FinalizedFbPostEntry[] = [];
      for (const item of ordered) {
        if (!item.postId) continue;
        const fb = item.feedbackId ? feedbackMap.get(item.feedbackId) : undefined;
        const likesCount = fb?.likesCount ?? item.likesCount;
        const commentsCount = fb?.commentsCount ?? item.commentsCount;
        const sharesCount = fb?.sharesCount ?? item.sharesCount;
        const viewsCount = fb?.viewsCount ?? item.viewsCount;
        const postUrl = item.postUrl ?? `https://www.facebook.com/posts/${item.postId}`;
        const publishedAtIso =
          item.publishedAtEpochMs !== null ? new Date(item.publishedAtEpochMs).toISOString() : null;
        const explicitAuthorIds = [...item.explicitOuterAuthorIds];
        const isReshare = item.originType === '转贴';
        const authorId = explicitAuthorIds[0] ?? (isReshare ? '' : (item.fallbackOwnerId ?? ''));
        const authorName = item.authorName || (isReshare ? '' : (item.fallbackOwnerName ?? ''));
        const attributionAuthorIds = explicitAuthorIds.length > 0 ? explicitAuthorIds : undefined;
        const attributionUrls =
          item.outerAttributionUrls.size > 0 ? [...item.outerAttributionUrls] : undefined;
        if (item.mediaHintUrl) {
          rememberEphemeralMediaHint(postUrl, item.mediaHintUrl, nowMs);
        }
        result.push({
          recordKey: item.mergeKey,
          post: {
            platform: 'facebook',
            postId: item.postId,
            postUrl,
            publishedAtIso,
            publishedAtEpochMs: item.publishedAtEpochMs,
            imageUrls: item.imageUrls,
            hostedImageUrl: null,
            likesCount,
            commentsCount,
            sharesCount,
            viewsCount,
            contentText: item.contentText,
            contentTextTranslated: '',
            ocrText: '',
            ocrTextTranslated: '',
            audioText: '',
            audioTextTranslated: '',
            postType: item.postType ?? '其他',
            originType: item.originType,
            editedStatus: item.editedStatus,
            authorId,
            authorName,
            ...(attributionAuthorIds ? { attributionAuthorIds } : {}),
            ...(attributionUrls ? { attributionUrls } : {}),
            sourceType: mode,
            sourceUrl,
            rawPacketSource: item.rawPacketSource,
            capturedAtMs: nowMs,
            isPinned: item.isPinned,
            feedbackId: item.feedbackId,
            aliasIds: [...item.aliasIds],
            ...(item.mediaHintUrl ? { ephemeralMediaHintUrl: item.mediaHintUrl } : {}),
          },
        });
      }
      return result;
    },

    finalize(): ParsedFbPost[] {
      return this.finalizeEntries().map((e) => e.post);
    },

    getFeedbackMap(): ReadonlyMap<string, FeedbackAggregate> {
      return feedbackMap;
    },

    getTargetOwnerResolutionStatus(): 'explicit' | 'resolved' | 'conflict' | 'unresolved' {
      if (explicitTargetNumericId) return 'explicit';
      if (resolvedPrimaryOwnerIds.size === 1) return 'resolved';
      if (resolvedPrimaryOwnerIds.size > 1) return 'conflict';
      if (resolvedDelegatePageIds.size === 1) return 'resolved';
      if (resolvedDelegatePageIds.size > 1) return 'conflict';
      return 'unresolved';
    },

    getResolvedTargetOwnerId(): string | null {
      if (explicitTargetNumericId) return explicitTargetNumericId;
      if (resolvedPrimaryOwnerIds.size === 1) {
        return [...resolvedPrimaryOwnerIds][0] ?? null;
      }
      if (resolvedPrimaryOwnerIds.size > 1) {
        return null;
      }
      if (resolvedDelegatePageIds.size === 1) {
        return [...resolvedDelegatePageIds][0] ?? null;
      }
      return null;
    },
  };
}

export function parseFbPayloads(
  payloads: readonly unknown[],
  sourceUrl: string,
  mode: ExportMode,
  rawPacketSource = 'fb_packet',
): ParsedFbPost[] {
  const acc = createFbStreamAccumulator(sourceUrl, mode);
  for (const payload of payloads) {
    acc.ingestJsonObject(payload, rawPacketSource);
  }
  return acc.finalize();
}

export function extractTargetIdsFromFbUrl(targetUrl: string): string[] {
  const tokens: string[] = [];
  const push = (t: string | null | undefined) => {
    if (!t) return;
    const clean = t.trim();
    if (clean && !tokens.includes(clean)) tokens.push(clean);
  };

  try {
    const parsed = new URL(targetUrl);
    for (const key of ['story_fbid', 'v', 'fbid', 'multi_permalinks']) {
      push(parsed.searchParams.get(key));
    }
    const pathMatches = [
      /\/reel\/(\d+)/i,
      /\/videos\/(\d+)/i,
      /\/posts\/([^/?#]+)/i,
      /\/permalink\/([^/?#]+)/i,
    ];
    for (const re of pathMatches) {
      const m = re.exec(parsed.pathname);
      if (m?.[1]) push(m[1]);
    }
    const pfbidMatches = parsed.href.match(/pfbid[0-9A-Za-z]+/g);
    if (pfbidMatches) {
      for (const m of pfbidMatches) push(m);
    }
  } catch {
    const pfbidMatches = targetUrl.match(/pfbid[0-9A-Za-z]+/g);
    if (pfbidMatches) {
      for (const m of pfbidMatches) push(m);
    }
    const numMatches = targetUrl.match(/\d{8,}/g);
    if (numMatches) {
      for (const m of numMatches) push(m);
    }
  }
  return tokens;
}

export function filterPostsForTargetUrl<T extends ParsedFbPost>(
  posts: readonly T[],
  targetUrl: string,
): T[] {
  if (posts.length <= 1) return [...posts];
  const tokens = extractTargetIdsFromFbUrl(targetUrl);
  if (tokens.length > 0) {
    const matched = posts.filter((post) => {
      for (const token of tokens) {
        if (post.postId === token) return true;
        if (post.postUrl.includes(token)) return true;
        if (post.aliasIds.includes(token)) return true;
        if (post.aliasIds.includes(`post:${token}`) || post.aliasIds.includes(`video:${token}`)) {
          return true;
        }
      }
      return false;
    });
    if (matched.length > 0) {
      return matched;
    }
  }
  const first = posts[0];
  return first ? [first] : [];
}

export function evaluateDateWindowAndEarlyStop<T extends ParsedFbPost>(
  postsBatch: readonly T[],
  dateFromMs: number | null,
  dateToMs: number | null,
  state: DateWindowState = { consecutiveOlderNonPinned: 0 },
): DateWindowEvalResult<T> {
  const accepted: T[] = [];
  let consecutiveOlderNonPinned = state.consecutiveOlderNonPinned;
  let shouldStopEarly = false;

  const hasDateWindow = dateFromMs !== null || dateToMs !== null;
  for (const post of postsBatch) {
    const ts = post.publishedAtEpochMs;
    if (hasDateWindow && ts === null) {
      continue;
    }
    if (dateToMs !== null && ts !== null && ts > dateToMs) {
      continue;
    }
    if (dateFromMs !== null && ts !== null && ts < dateFromMs) {
      if (!post.isPinned) {
        consecutiveOlderNonPinned += 1;
        if (consecutiveOlderNonPinned >= 5) {
          shouldStopEarly = true;
          break;
        }
      }
      continue;
    }
    consecutiveOlderNonPinned = 0;
    accepted.push(post);
  }

  return {
    accepted,
    shouldStopEarly,
    state: { consecutiveOlderNonPinned },
  };
}
