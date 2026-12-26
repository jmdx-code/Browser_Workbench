import {
  validateFieldSelectionSlice,
  type CollectionCopyFieldKey,
} from '../shared/library-collections-shared.js';

export type FieldSelectionState =
  | { readonly kind: 'none' }
  | { readonly kind: 'cross_field'; readonly message: string }
  | {
      readonly kind: 'whitespace_only';
      readonly field: CollectionCopyFieldKey;
      readonly message: string;
    }
  | {
      readonly kind: 'invalid';
      readonly field?: CollectionCopyFieldKey;
      readonly message: string;
    }
  | {
      readonly kind: 'valid';
      readonly field: CollectionCopyFieldKey;
      readonly startOffset: number;
      readonly endOffset: number;
      readonly selectedText: string;
      readonly charCount: number;
    };

const VALID_FIELD_KEYS = new Set<string>([
  'content_zh',
  'content_orig',
  'audio_orig',
  'audio_zh',
  'ocr_orig',
  'ocr_zh',
]);

function closestFieldBody(node: Node | null): HTMLElement | null {
  let cur: Node | null = node;
  while (cur) {
    if (cur.nodeType === 1) {
      const el = cur as HTMLElement;
      const key = el.getAttribute('data-copy-field-body');
      if (key && VALID_FIELD_KEYS.has(key)) return el;
    }
    cur = cur.parentNode;
  }
  return null;
}

function sumTextLength(node: Node): number {
  if (node.nodeType === 3) {
    return (node.nodeValue ?? '').length;
  }
  let total = 0;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    total += sumTextLength(child);
  }
  return total;
}

/**
 * Resolves a DOM Range boundary (container + offset) to a UTF-16 code-unit offset
 * inside `root` by traversing descendant nodes in document order.
 * Supports Text nodes inside nested <mark> elements as well as Element boundary offsets.
 */
function resolveBoundaryOffsetInRoot(
  root: HTMLElement,
  container: Node,
  offset: number,
): number | null {
  let acc = 0;
  let found: number | null = null;

  const walk = (node: Node): boolean => {
    if (node === container) {
      if (node.nodeType === 3) {
        const len = (node.nodeValue ?? '').length;
        found = acc + Math.max(0, Math.min(offset, len));
        return true;
      }
      const children = node.childNodes;
      const clamped = Math.max(0, Math.min(offset, children.length));
      for (let i = 0; i < clamped; i += 1) {
        const ch = children[i];
        if (ch) acc += sumTextLength(ch);
      }
      found = acc;
      return true;
    }
    if (node.nodeType === 3) {
      acc += (node.nodeValue ?? '').length;
      return false;
    }
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (walk(child)) return true;
    }
    return false;
  };

  walk(root);
  return found;
}

/**
 * Inspects the active DOM Selection inside `scopeContainer` (e.g., Lightbox or Detail Modal copy pane)
 * and computes exact UTF-16 offsets against `fieldTexts[field]` without ever using `indexOf`.
 */
export function captureScopedFieldSelection(
  scopeContainer: HTMLElement | null,
  fieldTexts: Partial<Record<CollectionCopyFieldKey, string>>,
  selOverride?: Selection | null,
): FieldSelectionState {
  if (!scopeContainer) return { kind: 'none' };
  const sel = selOverride !== undefined ? selOverride : window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
    return { kind: 'none' };
  }
  const range = sel.getRangeAt(0);
  if (range.collapsed) return { kind: 'none' };

  const startEl = closestFieldBody(range.startContainer);
  const endEl = closestFieldBody(range.endContainer);

  const startInsideScope = Boolean(startEl && scopeContainer.contains(startEl));
  const endInsideScope = Boolean(endEl && scopeContainer.contains(endEl));

  if (!startInsideScope && !endInsideScope) {
    // Check if selection wraps across multiple fields inside scopeContainer
    const common = range.commonAncestorContainer;
    if (common && scopeContainer.contains(common)) {
      const fieldsInScope = scopeContainer.querySelectorAll('[data-copy-field-body]');
      let intersected = 0;
      for (const el of Array.from(fieldsInScope)) {
        try {
          if (range.intersectsNode(el)) intersected += 1;
        } catch {
          // ignore
        }
      }
      if (intersected >= 2) {
        return {
          kind: 'cross_field',
          message: '一次只能收藏同一字段内的选段，请重新在单个字段内划选',
        };
      }
    }
    return { kind: 'none' };
  }

  if (!startInsideScope || !endInsideScope || startEl !== endEl) {
    return {
      kind: 'cross_field',
      message: '一次只能收藏同一字段内的选段，请重新在单个字段内划选',
    };
  }

  if (!startEl) return { kind: 'none' };
  const fieldKey = startEl.getAttribute('data-copy-field-body') as CollectionCopyFieldKey | null;
  if (!fieldKey || !VALID_FIELD_KEYS.has(fieldKey)) return { kind: 'none' };
  const fullText = fieldTexts[fieldKey] ?? '';
  if (!fullText) return { kind: 'none' };

  const startOffset = resolveBoundaryOffsetInRoot(startEl, range.startContainer, range.startOffset);
  const endOffset = resolveBoundaryOffsetInRoot(startEl, range.endContainer, range.endOffset);
  if (startOffset === null || endOffset === null || startOffset >= endOffset) {
    return {
      kind: 'invalid',
      field: fieldKey,
      message: '当前选区位置无效，请重新划选后再收藏',
    };
  }

  const slice = fullText.slice(startOffset, endOffset);
  // Case 16: whitespace-only non-collapsed selection MUST NOT degrade to 'none' (full-field clip)!
  if (!slice.trim()) {
    return {
      kind: 'whitespace_only',
      field: fieldKey,
      message: '当前选中的仅为空白字符，无法收藏选段；请重新划选有效文字或先取消选区再收藏全文',
    };
  }

  const validated = validateFieldSelectionSlice({
    fullText,
    startOffset,
    endOffset,
    selectedText: slice,
  });
  if (!validated.ok) {
    return {
      kind: 'invalid',
      field: fieldKey,
      message: validated.reason || '当前选区无效，请重新划选后再收藏',
    };
  }

  // Count user-visible characters (Unicode code points) for display badge
  const charCount = Array.from(slice).length;
  return {
    kind: 'valid',
    field: fieldKey,
    startOffset,
    endOffset,
    selectedText: slice,
    charCount,
  };
}

/**
 * Pure synchronous UTF-8 SHA-256 hex digest matching Node `crypto.createHash('sha256')`.
 * Works identically in Chrome webview and Happy-DOM without subtle-crypto async races.
 */
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256HexUtf8(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  const hi = Math.floor(bitLen / 0x100000000);
  const lo = bitLen >>> 0;
  view.setUint32(paddedLen - 8, hi, false);
  view.setUint32(paddedLen - 4, lo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15] ?? 0;
      const w2 = w[i - 2] ?? 0;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = ((w[i - 16] ?? 0) + s0 + (w[i - 7] ?? 0) + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + (SHA256_K[i] ?? 0) + (w[i] ?? 0)) >>> 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((n) => n.toString(16).padStart(8, '0')).join('');
}
