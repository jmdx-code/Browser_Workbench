import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { COLAB_BRIDGE_PY } from './colab-bridge-script.js';
import { COLAB_MEDIA_DOWNLOAD_WORKER_PY } from './colab-worker-script.js';

export { COLAB_BRIDGE_PY, COLAB_MEDIA_DOWNLOAD_WORKER_PY };

export function buildColabBootstrapBundle(
  sessionId: string,
  bridgeToken: string,
): { code: string; marker: string } {
  const combinedSource = `${COLAB_MEDIA_DOWNLOAD_WORKER_PY}\n${COLAB_BRIDGE_PY}`;
  const compressed = gzipSync(Buffer.from(combinedSource, 'utf-8'));
  const b64 = compressed.toString('base64');
  const sha256 = createHash('sha256').update(compressed).digest('hex');
  const chunks = b64.match(/.{1,480}/g) ?? [b64];
  const marker = `NLM_BOOTSTRAP_END_${sha256.slice(0, 16)}`;

  const code = [
    `NLM_SESSION_ID=${JSON.stringify(sessionId)}`,
    `NLM_BRIDGE_TOKEN=${JSON.stringify(bridgeToken)}`,
    'import base64,gzip,hashlib,os',
    '_nlm_chunks=[]',
    ...chunks.map((chunk) => `_nlm_chunks.append(${JSON.stringify(chunk)})`),
    '_nlm_bytes=base64.b64decode("".join(_nlm_chunks))',
    `_nlm_expected=${JSON.stringify(sha256)}`,
    'assert hashlib.sha256(_nlm_bytes).hexdigest()==_nlm_expected,"NotebookLM bridge checksum mismatch"',
    '_nlm_source=gzip.decompress(_nlm_bytes).decode("utf-8")',
    'os.makedirs("/content/nlm_bridge",exist_ok=True)',
    'open("/content/nlm_bridge/facebook_notebooklm_bridge.py","w",encoding="utf-8").write(_nlm_source)',
    'exec(compile(_nlm_source,"facebook_notebooklm_bridge.py","exec"),{"__name__":"__main__","NLM_SESSION_ID":NLM_SESSION_ID,"NLM_BRIDGE_TOKEN":NLM_BRIDGE_TOKEN})',
    `# ${marker}`,
  ].join('\n');

  return { code, marker };
}

export function buildColabBootstrapCode(sessionId: string, bridgeToken: string): string {
  return buildColabBootstrapBundle(sessionId, bridgeToken).code;
}

export interface BridgeControlMessage {
  sessionId?: string;
  bridgeUrl?: string;
  bridgeToken?: string;
  tunnelType?: 'cloudflared' | 'localtunnel' | 'direct' | 'native-callback' | 'none';
  status?: string;
  error?: string;
}

function extractBalancedJson(text: string, marker: string): Record<string, unknown> | null {
  let searchFrom = 0;
  let lastParsed: Record<string, unknown> | null = null;
  while (searchFrom < text.length) {
    const idx = text.indexOf(marker, searchFrom);
    if (idx < 0) break;
    const startBrace = text.indexOf('{', idx + marker.length);
    if (startBrace < 0) break;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let endBrace = -1;
    for (let i = startBrace; i < text.length; i += 1) {
      const ch = text[i] ?? '';
      if (escaped) {
        escaped = false;
      } else if (ch === '\\' && inString) {
        escaped = true;
      } else if (ch === '"') {
        inString = !inString;
      } else if (!inString) {
        if (ch === '{') depth += 1;
        else if (ch === '}') {
          depth -= 1;
          if (depth === 0) {
            endBrace = i;
            break;
          }
        }
      }
    }
    if (endBrace > startBrace) {
      try {
        lastParsed = JSON.parse(text.slice(startBrace, endBrace + 1)) as Record<string, unknown>;
      } catch {
        // Ignore partial JSON candidate
      }
      searchFrom = endBrace + 1;
    } else {
      searchFrom = idx + marker.length;
    }
  }
  return lastParsed;
}

export function parseBridgeControlLine(text: string): BridgeControlMessage | null {
  const parsed = extractBalancedJson(text, 'NLM_BRIDGE:control');
  return parsed && typeof parsed['bridgeUrl'] === 'string'
    ? (parsed as unknown as BridgeControlMessage)
    : null;
}

export function parseBridgeFatalLine(text: string): string | null {
  const parsed = extractBalancedJson(text, 'NLM_BRIDGE:fatal');
  return parsed && typeof parsed['error'] === 'string' && parsed['error'].trim()
    ? parsed['error'].trim()
    : null;
}
