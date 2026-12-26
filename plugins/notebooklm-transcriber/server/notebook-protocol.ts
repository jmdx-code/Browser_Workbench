export const NOTEBOOK_RPC = {
  createSource: 'o4cbdc',
  addYoutubeSource: 'izAoDd',
  pollNotebook: 'rLM1Ne',
  getTranscript: 'hizoJc',
  deleteSource: 'tGMBJ',
} as const;

export type NotebookRpcId = (typeof NOTEBOOK_RPC)[keyof typeof NOTEBOOK_RPC];

export function sourceOptionsPayload(): unknown[] {
  return [2, null, null, [1, null, null, null, null, null, null, null, null, null, [1]]];
}

export function buildCreateSourcePayload(fileName: string, projectId: string): unknown[] {
  return [[[fileName]], projectId, sourceOptionsPayload()];
}

const YOUTUBE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

export function normalizeYoutubeDirectUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    let videoId = '';
    if (host === 'youtu.be') {
      videoId = parsed.pathname.split('/').filter(Boolean)[0] ?? '';
    } else if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com') {
      if (parsed.pathname === '/watch') {
        videoId = parsed.searchParams.get('v') ?? '';
      } else {
        const match = /^\/(?:shorts|live|embed)\/([A-Za-z0-9_-]{11})(?:[/?#]|$)/.exec(
          parsed.pathname,
        );
        videoId = match?.[1] ?? '';
      }
    }
    if (!YOUTUBE_VIDEO_ID_RE.test(videoId)) return null;
    return `https://www.youtube.com/watch?v=${videoId}`;
  } catch {
    return null;
  }
}

export function buildAddYoutubeSourcePayload(youtubeUrl: string, projectId: string): unknown[] {
  return [
    [[null, null, null, null, null, null, null, [youtubeUrl], null, null, 1]],
    projectId,
    [2],
    [1, null, null, null, null, null, null, null, null, null, [1]],
  ];
}

export function buildPollNotebookPayload(projectId: string): unknown[] {
  return [projectId, null, sourceOptionsPayload(), null, 1, [[null, null, []]]];
}

export function buildGetTranscriptPayload(sourceId: string): unknown[] {
  return [[sourceId], [2], sourceOptionsPayload()];
}

export function buildDeleteSourcePayload(sourceId: string): unknown[] {
  return [[[sourceId]], [2]];
}

export function buildBatchExecuteQuery(params: {
  rpcId: NotebookRpcId;
  projectId: string;
  bl: string;
  fsid: string;
  hl: string;
  reqId: number;
}): string {
  const qs = new URLSearchParams({
    rpcids: params.rpcId,
    'source-path': `/notebook/${params.projectId}`,
    bl: params.bl,
    'f.sid': params.fsid,
    hl: params.hl,
    _reqid: String(params.reqId),
    rt: 'c',
  });
  return `/_/LabsTailwindUi/data/batchexecute?${qs.toString()}`;
}

export function buildBatchExecuteFormBody(
  rpcId: NotebookRpcId,
  payload: unknown[],
  atToken: string,
): string {
  const inner = JSON.stringify([[[rpcId, JSON.stringify(payload), null, 'generic']]]);
  const params = new URLSearchParams();
  params.set('f.req', inner);
  params.set('at', atToken);
  return params.toString();
}

export function stripAntiXssiPrefix(rawText: string): string {
  const trimmed = rawText.trimStart();
  if (trimmed.startsWith(")]}'")) {
    const firstNewline = trimmed.indexOf('\n');
    return firstNewline >= 0 ? trimmed.slice(firstNewline + 1) : '';
  }
  return trimmed;
}

export function parseBatchExecuteEnvelope(rawText: string): unknown[] {
  const stripped = stripAntiXssiPrefix(rawText);
  if (!stripped) {
    return [];
  }
  const results: unknown[] = [];
  const lines = stripped.split('\n');
  for (const line of lines) {
    const clean = line.trim();
    if (!clean || /^[0-9]+$/.test(clean)) {
      continue;
    }
    if (clean.startsWith('[') || clean.startsWith('{')) {
      try {
        results.push(JSON.parse(clean) as unknown);
      } catch {
        // Ignore partial chunk header lines
      }
    }
  }
  return results;
}

export function extractWrbPayload(rawText: string, rpcId: NotebookRpcId): unknown {
  const chunks = parseBatchExecuteEnvelope(rawText);
  for (const chunk of chunks) {
    if (!Array.isArray(chunk)) {
      continue;
    }
    for (const item of chunk) {
      if (!Array.isArray(item)) {
        continue;
      }
      if (item[0] === 'wrb.fr' && item[1] === rpcId && typeof item[2] === 'string') {
        try {
          return JSON.parse(item[2]) as unknown;
        } catch {
          return item[2];
        }
      }
    }
  }
  return null;
}

export function extractCreatedSourceId(wrbData: unknown): string | null {
  const found: string[] = [];
  const uuidLike = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  function walk(node: unknown, depth: number): void {
    if (depth > 8 || node === null || node === undefined) {
      return;
    }
    if (typeof node === 'string') {
      if (uuidLike.test(node)) {
        found.push(node);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const child of node) {
        walk(child, depth + 1);
      }
    }
  }
  walk(wrbData, 0);
  return found[0] ?? null;
}

export interface PolledSourceStatus {
  sourceId: string;
  statusCode: number;
  ready: boolean;
  failed: boolean;
  title: string;
}

export function parsePollNotebookSources(wrbData: unknown): PolledSourceStatus[] {
  const out: PolledSourceStatus[] = [];
  const uuidLike = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  function findUuidInSubtree(node: unknown, depth: number): string | null {
    if (depth > 4 || node === null || node === undefined) {
      return null;
    }
    if (typeof node === 'string' && uuidLike.test(node)) {
      return node;
    }
    if (Array.isArray(node)) {
      for (const child of node) {
        const hit = findUuidInSubtree(child, depth + 1);
        if (hit) {
          return hit;
        }
      }
    }
    return null;
  }

  function inspectNode(node: unknown, depth: number): void {
    if (depth > 6 || !Array.isArray(node)) {
      return;
    }
    if (Array.isArray(node[0]) && typeof node[0][0] === 'string' && uuidLike.test(node[0][0])) {
      const sourceId = node[0][0];
      const title = typeof node[1] === 'string' ? node[1] : '';
      let statusCode = 0;
      const meta = node[3];
      if (Array.isArray(meta) && typeof meta[1] === 'number') {
        statusCode = meta[1];
      } else {
        for (const el of node) {
          if (Array.isArray(el) && typeof el[1] === 'number' && el[1] >= 0 && el[1] <= 10) {
            statusCode = el[1];
            break;
          }
        }
      }
      // In NotebookLM rLM1Ne, statusCode 2 = ready/indexed, 3 = failed/error, 1 = processing
      out.push({
        sourceId,
        statusCode,
        ready: statusCode === 2,
        failed: statusCode === 3 || statusCode === 4,
        title,
      });
      return;
    }

    for (const child of node) {
      if (Array.isArray(child) && findUuidInSubtree(child, 0)) {
        inspectNode(child, depth + 1);
      }
    }
  }

  inspectNode(wrbData, 0);
  return out;
}

export function flattenTranscriptFromHizoJc(wrbData: unknown): string {
  const segments: string[] = [];

  function collectStrings(node: unknown, depth: number): void {
    if (depth > 12 || node === null || node === undefined) {
      return;
    }
    if (typeof node === 'string') {
      const cleaned = node.trim();
      if (
        cleaned.length >= 2 &&
        !/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(cleaned) &&
        !/^https?:\/\//i.test(cleaned) &&
        !/^\d+(\.\d+)?$/.test(cleaned)
      ) {
        segments.push(cleaned);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const child of node) {
        collectStrings(child, depth + 1);
      }
    }
  }

  // NotebookLM hizoJc usually returns transcript paragraphs at node[3] or nested text blocks
  if (Array.isArray(wrbData) && Array.isArray(wrbData[3])) {
    collectStrings(wrbData[3], 0);
  }
  if (segments.length === 0) {
    collectStrings(wrbData, 0);
  }

  const deduped: string[] = [];
  let prev = '';
  for (const seg of segments) {
    if (seg === prev) {
      continue;
    }
    prev = seg;
    deduped.push(seg);
  }
  return deduped
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function buildResumableUploadStartHeaders(params: {
  authUser: string;
  fileSizeBytes: number;
  mimeType: string;
}): Record<string, string> {
  const headers: Record<string, string> = {
    'X-Goog-AuthUser': params.authUser,
    'X-Goog-Upload-Command': 'start',
    'X-Goog-Upload-Header-Content-Type': params.mimeType,
    'X-Goog-Upload-Protocol': 'resumable',
    'Content-Type': 'application/json;charset=UTF-8',
  };
  if (params.fileSizeBytes > 0) {
    headers['X-Goog-Upload-Header-Content-Length'] = String(params.fileSizeBytes);
  }
  return headers;
}

export function buildTranslationPrompt(params: {
  marker: string;
  sourceName: string;
  sourceId: string;
  targetLang: string;
  customPrompt: string;
  transcriptText: string;
}): string {
  const header = `[NLM:${params.marker}]`;
  const instruction = params.customPrompt.trim();
  return [
    header,
    `目标语言：${params.targetLang}`,
    `来源名称：${params.sourceName}`,
    instruction,
    '--- 待翻译原文 ---',
    params.transcriptText,
    '--- 输出要求 ---',
    `首行保留标记 ${header}，下一行起直接给出完整译文，不要附加解释或客套语。`,
  ].join('\n');
}

export function extractTaggedTranslationResponse(rawResponse: string, marker: string): string {
  const tag = `[NLM:${marker}]`;
  let cleaned = rawResponse.trim();
  const idx = cleaned.indexOf(tag);
  if (idx >= 0) {
    cleaned = cleaned.slice(idx + tag.length).trim();
  }
  return cleaned.replace(/^[:：\s-]+/, '').trim();
}

export function extractStreamChatText(rawText: string): string {
  const chunks = parseBatchExecuteEnvelope(rawText);
  let bestText = '';

  const pickAnswerText = (node: unknown): string => {
    if (!Array.isArray(node)) return '';
    const first = node[0];
    if (typeof first === 'string') return first.trim();
    if (Array.isArray(first) && typeof first[0] === 'string') {
      return first[0].trim();
    }
    return '';
  };

  for (const chunk of chunks) {
    if (!Array.isArray(chunk)) continue;
    for (const item of chunk) {
      if (!Array.isArray(item) || item[0] !== 'wrb.fr' || typeof item[2] !== 'string') {
        continue;
      }
      try {
        const inner = JSON.parse(item[2]) as unknown;
        const candidate = pickAnswerText(inner);
        if (candidate && candidate.length >= bestText.length) {
          bestText = candidate;
        }
      } catch {
        // Ignore non-JSON chunk payloads
      }
    }
  }
  return bestText;
}
