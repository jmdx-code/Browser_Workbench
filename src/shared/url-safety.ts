const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function isPrivateIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function parseMappedIpv4(hexTail: string): [number, number, number, number] | null {
  const dotted = IPV4_RE.exec(hexTail);
  if (dotted) {
    return [Number(dotted[1]), Number(dotted[2]), Number(dotted[3]), Number(dotted[4])];
  }
  const hexPair = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(hexTail);
  if (!hexPair) return null;
  const hi = parseInt(hexPair[1] ?? '', 16);
  const lo = parseInt(hexPair[2] ?? '', 16);
  if (!Number.isFinite(hi) || !Number.isFinite(lo)) return null;
  return [(hi >>> 8) & 0xff, hi & 0xff, (lo >>> 8) & 0xff, lo & 0xff];
}

export function isPrivateNetworkHost(rawHostname: string): boolean {
  const stripped = rawHostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (!stripped) return true;
  if (
    stripped === 'localhost' ||
    stripped.endsWith('.localhost') ||
    stripped.endsWith('.local') ||
    stripped.endsWith('.internal')
  ) {
    return true;
  }
  const v4 = IPV4_RE.exec(stripped);
  if (v4) {
    return isPrivateIpv4Octets(Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4]));
  }
  if (stripped.includes(':')) {
    const clean = stripped.split('%')[0] ?? stripped;
    if (
      clean === '::1' ||
      clean === '::' ||
      clean === '0:0:0:0:0:0:0:1' ||
      clean === '0:0:0:0:0:0:0:0'
    ) {
      return true;
    }
    if (/^(?:fc|fd)[0-9a-f]{2}:/i.test(clean) || /^fe[89ab][0-9a-f]:/i.test(clean)) {
      return true;
    }
    const mapped = /^(?:(?:0:){0,5}0*:)?::ffff:(.+)$/i.exec(clean);
    if (mapped?.[1]) {
      const octets = parseMappedIpv4(mapped[1]);
      return octets ? isPrivateIpv4Octets(octets[0], octets[1], octets[2], octets[3]) : true;
    }
  }
  return false;
}

export function parseSafeRemoteHttpUrl(rawUrl: string): URL | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('-')) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;
  if (isPrivateNetworkHost(parsed.hostname)) return null;
  return parsed;
}
