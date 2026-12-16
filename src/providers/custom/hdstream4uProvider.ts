import * as cheerio from 'cheerio';
import axios from 'axios';
import vm from 'vm';
import { createDecipheriv } from 'crypto';
import { extractPlaybackWithPlaywright, getCachedHlsManifest, setCachedHlsManifest, acquireSharedBrowser, releaseSharedBrowser } from '../../utils/browserRuntimeExtractor';

let BASE_URL = 'https://new18.hdhub4u.cl';
let baseUrlExpiresAt = 0;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
// Routes import this module before main.ts loads dotenv. Read credentials at
// request time so numeric TMDB IDs resolve under both npm start and PM2.
const getTmdbKey = () => String(process.env.TMDB_KEY || '').trim();

const unsealPlay4uUrl = (value: unknown): string => {
  const raw = String(value || '').trim();
  if (!raw.startsWith('pa!~')) return raw;
  try {
    const encoded = raw.slice(4).replace(/-/g, '+').replace(/_/g, '/');
    const padded = encoded + '='.repeat((4 - (encoded.length % 4)) % 4);
    const bytes = Buffer.from(padded, 'base64');
    const key = Buffer.from('pa4u-stream-seal-v1', 'utf8');
    for (let i = 0; i < bytes.length; i += 1) bytes[i] ^= key[i % key.length];
    return bytes.toString('utf8');
  } catch {
    return '';
  }
};

const STREAM_HOSTS = [
  'play4u.org',
  'playdrive.vip',
  'vidaraa.cc',
  'hubstream.art',
  'hubstream.pw',
  'hubstream.cc',
  'tpead.net',
  'watchhd.upns.live',
  'hdstream4u.com',
  'hdstream4u.in',
  'morencius.com',
  'hubcloud.foo',
  'hubcloud.boo',
  'hubcloud.ink',
  'hubdrive.space',
  'gadgetsweb.xyz',
  'gamerxyt.com',
  'callistanise.com',
];

const GATE_HOSTS = [
  ...STREAM_HOSTS,
  'hubdrive.fit',
  'hubdrive.art',
  'hubdrive.foo',
  'hubdrive.space',
  'hblinks.co',
  'tech.unblockedgames.world',
  'greenmountmotors.com',
  'greenmountmotors.co',
  'greenmountmotors.xyz',
  'gamerxyt.com',
];

const RAW_FILE_HOSTS = ['r2.dev', 'googleusercontent.com', 'acek-cdn.com', 'mindbodywellness.space'];

// HDHub4u occasionally numbers a standalone special inside the season's episode
// list (e.g. India's Got Latent S2 labels the Netflix-only "Varun Dhawan" episode
// as EPISODE 6, which shifts the real EP6/Rakhi episode down to EPISODE 7 on the
// page). These overrides move such rows out of the numbered list into a dedicated
// bonus category so TMDB SxEy numbering stays intact. Key: hdstream page media-id.
const HDSTREAM_SPECIAL_BONUS_OVERRIDES: Record<string, { token: string; label: string; seasonName: string; category: string; youtubeToken?: string; youtubeLabel?: string }> = {
  'indias-got-latent-season-2-hindi-webrip-all-episodes': {
    token: 'ucp5r8',
    label: 'Netflix Special: Varun Dhawan',
    seasonName: 'Netflix Special',
    category: 'netflix-special',
    youtubeToken: 's32iukrdsw48',
    youtubeLabel: 'YouTube Exclusive: Episode 8',
  },
};

class SimpleCache<T> {
  private map = new Map<string, { value: T; expires: number }>();

  get(key: string) {
    const entry = this.map.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expires) {
      this.map.delete(key);
      return null;
    }
    return entry.value;
  }

  set(key: string, value: T, ttlMs: number) {
    this.map.set(key, { value, expires: Date.now() + ttlMs });
  }
}

const cache = new SimpleCache<any>();
const pending = new Map<string, Promise<any>>();

// Share only in-flight work; failures must remain retryable and keep no new TTL.
const singleFlight = <T>(key: string, load: () => Promise<T>): Promise<T> => {
  const existing = pending.get(key);
  if (existing) return existing;
  const promise = Promise.resolve().then(load).finally(() => pending.delete(key));
  pending.set(key, promise);
  return promise;
};

const requestConfig = {
  timeout: 20000,
  maxRedirects: 5,
  validateStatus: (status: number) => status >= 200 && status < 400,
  headers: {
    'User-Agent': USER_AGENT,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
  },
};

const cleanText = (value: unknown): string =>
  String(value || '')
    .replace(/\s+/g, ' ')
    .replace(/\[[^\]]*]/g, '')
    .trim();

const dedupe = <T>(items: T[], keyFn: (item: T) => string): T[] => {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = keyFn(item);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

const normalizeText = (value: string): string =>
  String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const titleMatchScore = (candidateTitle: string, queries: string[]): number => {
  const candidate = normalizeText(candidateTitle);
  if (!candidate) return -1;
  let score = 0;
  for (const query of queries) {
    const normQuery = normalizeText(query);
    if (!normQuery) continue;
    if (candidate === normQuery) score = Math.max(score, 1000);
    else if (candidate.includes(normQuery) || normQuery.includes(candidate)) score = Math.max(score, 700);
  }
  return score;
};

const hasStrictTitleMatch = (candidateTitle: string, queries: string[]): boolean => {
  const candidate = normalizeText(candidateTitle);
  if (!candidate) return false;
  const candidateTokens = candidate.split(' ').filter(Boolean);
  const candidateCompact = candidate.replace(/\s+/g, '');

  for (const query of queries) {
    const normalizedQuery = normalizeText(query);
    if (!normalizedQuery) continue;
    const queryTokens = normalizedQuery.split(' ').filter(Boolean);
    const queryCompact = normalizedQuery.replace(/\s+/g, '');

    if (candidate === normalizedQuery || candidateCompact === queryCompact) return true;

    if (queryTokens.length === 1) {
      if (candidateTokens.includes(queryTokens[0])) return true;
      continue;
    }

    const joined = candidateTokens.join(' ');
    if (joined.includes(normalizedQuery)) return true;
  }

  return false;
};

const parseMaybeJsonString = (value: string): string => {
  try {
    return JSON.parse(`"${value.replace(/"/g, '\\"')}"`);
  } catch {
    return value;
  }
};

const absoluteUrl = (url: string, base = BASE_URL): string => {
  const raw = String(url || '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw, base);
    return parsed.toString();
  } catch {
    return raw;
  }
};

const setBaseUrlFromInput = (value: string): void => {
  try {
    const hostname = new URL(value).hostname;
    if (/^new\d+\.hdhub4u\.[a-z]{2,}$/i.test(hostname)) {
      BASE_URL = `https://${hostname}`;
      baseUrlExpiresAt = Date.now() + 15 * 60 * 1000;
    }
  } catch {
    // Keep the last known working domain.
  }
};

const discoverBaseUrl = async (): Promise<string> => {
  if (Date.now() < baseUrlExpiresAt) return BASE_URL;
  const candidates = Array.from({ length: 40 }, (_, index) => `https://new${40 - index}.hdhub4u.cl`);
  const results = await Promise.all(candidates.map(async (candidate) => {
    try {
      const response = await axios.get(`${candidate}/`, {
        ...requestConfig,
        timeout: 2500,
        responseType: 'text',
      });
      const body = String(response.data || '');
      if (response.status < 400 && /hdhub|hdstream|indias\s*got/i.test(body)) return candidate;
    } catch {
      // Try the next rotated domain.
    }
    return '';
  }));
  const found = results.find(Boolean);
  if (found) BASE_URL = found;
  baseUrlExpiresAt = Date.now() + 15 * 60 * 1000;
  return BASE_URL;
};

const mediaIdFromUrl = (url: string): string => {
  const absolute = absoluteUrl(url);
  try {
    const parsed = new URL(absolute);
    const baseHost = new URL(BASE_URL).hostname.toLowerCase();
    // Search results can point at a rotated/dead HDHub hostname (for
    // example new2.hdhub4u.free). Keep only the path so the current
    // discovered working base domain is used for the follow-up request.
    if (/^new\d+\.hdhub4u\.[a-z]{2,}$/i.test(parsed.hostname)) {
      return `${parsed.pathname.replace(/^\/+|\/+$/g, '')}${parsed.search || ''}`;
    }
    if (parsed.hostname.toLowerCase() !== baseHost) return absolute;
    return `${parsed.pathname.replace(/^\/+|\/+$/g, '')}${parsed.search || ''}`;
  } catch {
    return String(url || '').replace(/^\/+|\/+$/g, '');
  }
};

const mediaUrlFromId = (mediaId: string): string => {
  const raw = String(mediaId || '').trim();
  if (/^https?:\/\//i.test(raw)) return absoluteUrl(raw);
  return absoluteUrl(`/${raw.replace(/^\/+/, '')}`);
};

const fetchText = async (url: string, referer = BASE_URL, timeout = requestConfig.timeout): Promise<string> => {
  const response = await axios.get(url, {
    ...requestConfig,
    timeout,
    responseType: 'text',
    headers: {
      ...(requestConfig.headers || {}),
      Referer: referer,
    },
  });
  return String(response.data || '');
};

// These players expose structured playback data; no browser or ad scripts are
// needed. Play4u deliberately serves HLS under image-looking URL extensions.
const extractStructuredPlayer = async (url: string, server: string): Promise<any | null> => {
  const parsed = new URL(url);
  if (!['play4u.org', 'playdrive.vip', 'vidaraa.cc'].includes(parsed.hostname)) return null;
  try {
    let urls: string[] = [];
    let subtitles: Array<{ url: string; lang: string }> = [];
    if (parsed.hostname === 'play4u.org' || parsed.hostname === 'playdrive.vip') {
      const html = await fetchText(url, BASE_URL, 8000);
      const json = /window\.__PA_PLAY__\s*=\s*(\{[^\n]+\})\s*;/.exec(html)?.[1];
      if (!json) return null;
      const payload = JSON.parse(json);
      if (!payload.ok || !Array.isArray(payload.streams)) return null;
      urls = payload.streams
        .map((stream: any) => unsealPlay4uUrl(stream?.m3u8_url))
        .filter(Boolean);
       subtitles = normalizeDecodedSubtitlePayload(payload, url);
       subtitles.push(...extractSubtitles(html, url));
    } else {
      const filecode = /^\/e\/([A-Za-z0-9_-]+)\/?$/.exec(parsed.pathname)?.[1];
      if (!filecode) return null;
      const response = await axios.post(`${parsed.origin}/api/stream`, {
        filecode, device: 'web', codecs: [],
      }, { ...requestConfig, timeout: 8000, headers: {
        ...requestConfig.headers, Referer: url, Origin: parsed.origin,
        'Content-Type': 'application/json',
      } });
      if (typeof response.data?.streaming_url === 'string') urls = [response.data.streaming_url];
       subtitles = (Array.isArray(response.data?.subtitles) ? response.data.subtitles : [])
         .filter((track: any) => (track.type === 0 || track.type === '0' || /subtitle|caption/i.test(String(track.type || ''))) && typeof track.file_path === 'string')
         .map((track: any) => ({ url: absoluteUrl(track.file_path, url), lang: cleanTrackLabel(track.language) }));
    }
    const sources = await Promise.all(urls.map(async (value) => {
      const streamUrl = new URL(value, url).href;
      if (!/^https?:\/\//i.test(streamUrl)) return null;
      const manifest = await fetchText(streamUrl, url, 4000);
      if (!manifest.trimStart().startsWith('#EXTM3U')) return null;
      if (parsed.hostname === 'play4u.org') {
        // These VOD subtitle playlists contain one full-length WebVTT file.
        // Expose it directly so the external caption renderer can load cues
        // independently of HLS fragment scheduling.
        const tracks = manifest.split('\n').filter(line => /^#EXT-X-MEDIA:.*TYPE=SUBTITLES/i.test(line));
        const resolved = await Promise.all(tracks.map(async line => {
          const uri = /URI="([^"]+)"/.exec(line)?.[1];
          if (!uri) return null;
          const playlistUrl = new URL(uri, streamUrl).href;
          const playlist = await fetchText(playlistUrl, url, 8000);
          const files = playlist.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'));
          if (!playlist.trimStart().startsWith('#EXTM3U') || files.length !== 1) return null;
          return { url: new URL(files[0], playlistUrl).href, lang: /NAME="([^"]+)"/.exec(line)?.[1] || 'English', referer: url };
        }).map(promise => promise.catch(() => null)));
        subtitles.push(...resolved.filter((track): track is NonNullable<typeof track> => track !== null));
      }
      return { url: streamUrl, quality: 'auto', isM3U8: true, server };
    }).map((promise) => promise.catch(() => null)));
    const valid = sources.filter(Boolean);
     return valid.length ? {
       headers: { Referer: url, Origin: parsed.origin, 'User-Agent': USER_AGENT },
       sources: valid, subtitles,
    } : null;
  } catch {
    return null;
  }
};

// The morencius/embed player ships a Dean Edwards p.a.c.k.e.r script:
//   eval(function(p,a,c,k,e,d){...}(...));
// The inner IIFE RETURNS the fully-decoded JS payload (var links=...), which
// we capture by evaluating it in a sandbox instead of a real browser. This is
// what makes the hdstream4u/morencius extraction instant (~0.5s, no Playwright).
const PACKER_MARKER = 'eval(function(p,a,c,k,e,d)';
const extractPackedScripts = (text: string): string[] => {
  const scripts: string[] = [];
  let start = text.indexOf(PACKER_MARKER);
  while (start !== -1) {
    const bodyEnd = text.indexOf('}', start);
    if (bodyEnd === -1) break;
    const openParen = text.indexOf('(', bodyEnd);
    if (openParen === -1) break;
    let i = openParen + 1;
    let depth = 1;
    let inStr = false;
    let quote = '';
    while (i < text.length && depth > 0) {
      const ch = text[i];
      if (inStr) {
        if (ch === '\\') { i += 2; continue; }
        if (ch === quote) inStr = false;
      } else {
        if (ch === "'" || ch === '"') { inStr = true; quote = ch; }
        else if (ch === '(') depth++;
        else if (ch === ')') depth--;
      }
      i++;
    }
    scripts.push(text.slice(start, i));
    start = text.indexOf(PACKER_MARKER, i);
  }
  return scripts;
};

const decodePackerViaVm = (script: string): string | null => {
  const m = script.match(/function\(p,a,c,k,e,d\)\{(.*)\}\((.*)\)\)?;?$/s);
  if (!m) return null;
  const expression = `(function(p,a,c,k,e,d){\n${m[1]}\n})(${m[2]})`;
  try {
    const result = vm.runInNewContext(expression, {}, { timeout: 5000 });
    return typeof result === 'string' ? result : null;
  } catch {
    return null;
  }
};

const decodeEmbedLinks = (html: string): { hls2: string; hls3: string; hls4: string; subtitles: Array<{ url: string; label: string }> } | null => {
  for (const script of extractPackedScripts(html)) {
    const decoded = decodePackerViaVm(script);
    if (!decoded || !decoded.includes('var links')) continue;
    const hls2 = (decoded.match(/["']hls2["']\s*:\s*["']([^"']+)["']/) || [])[1] || '';
    const hls3 = (decoded.match(/["']hls3["']\s*:\s*["']([^"']+)["']/) || [])[1] || '';
    const hls4 = (decoded.match(/["']hls4["']\s*:\s*["']([^"']+)["']/) || [])[1] || '';
    const subtitles: Array<{ url: string; label: string }> = [];
    const trackRe = /\{([^{}]*?)\}/g;
    let tm: RegExpExecArray | null;
    while ((tm = trackRe.exec(decoded)) !== null) {
      const block = tm[1];
      const fileM = block.match(/(?:["']?file["']?|["']url["'])\s*:\s*["']([^"']+\.(?:vtt|srt|ass))["']/i);
      const labelM = block.match(/label\s*:\s*["']([^"']+)["']/i);
      if (fileM && labelM && !/thumbnail|slides/i.test(fileM[1])) {
        subtitles.push({ url: fileM[1], label: labelM[1] });
      }
    }
    if (hls2 || hls3 || hls4) return { hls2, hls3, hls4, subtitles };
  }
  return null;
};

// Fast liveness probe for an extracted source. HLS streams from hubstream's
// morencius CDN carry long-lived signed URLs, so a 200/#EXTM3U check lets us
// skip the expensive hubstream Playwright fallback when the source is fine.
// HubStream signs its CDN resources with expiry timestamps (?v= / ?kx=).
// Extraction can capture stale tokens (from cached payloads or rotated
// sessions), and the proxy returns 502/403 for them while the player wastes
// seconds failing over. Drop sources whose token has already expired.
const isHubstreamSignedUrl = (url: string): boolean => {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (/(?:^|\.)hubstream\.(?:art|pw|cc|ink|foo|boo)$/.test(host)) return true;
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) && /^\/v4\//.test(parsed.pathname);
  } catch {
    return false;
  }
};

const hubstreamTokenIsExpired = (url: string, nowSec = Math.floor(Date.now() / 1000)): boolean => {
  if (!isHubstreamSignedUrl(url)) return false;
  try {
    const parsed = new URL(url);
    for (const key of ['v', 'kx', 'e', 'expires', 'exp']) {
      // hlsmod's v is a content version, not a token expiration timestamp.
      if (key === 'v' && parsed.pathname.startsWith('/hlsmod/')) continue;
      const value = Number(parsed.searchParams.get(key) || '');
      if (Number.isFinite(value) && value >= 1_500_000_000 && value <= 2_200_000_000) {
        if (value < nowSec - 120) return true;
      }
    }
  } catch {
    // Fall through and keep the source if the URL cannot be parsed.
  }
  return false;
};

const filterStaleHubstreamSources = (result: any): any => {
  if (!result || !Array.isArray(result.sources) || !result.sources.length) return result;
  const fresh = result.sources.filter(
    (source: any) => !hubstreamTokenIsExpired(String(source?.url || '')),
  );
  if (fresh.length) {
    return { ...result, sources: fresh };
  }
  return result;
};

const verifySourcePlayable = async (
  url: string,
  referer: string,
  timeoutMs = 4000,
): Promise<boolean> => {
  if (!url) return false;
  try {
    const response = await axios.get(url, {
      timeout: timeoutMs,
      maxRedirects: 5,
      validateStatus: (status) => status >= 200 && status < 400,
      headers: {
        'User-Agent': USER_AGENT,
        Referer: referer,
      },
    });
    const data = String(response.data || '');
    if (/\.m3u8(?:[?#]|$)/i.test(url)) {
      return data.trim().startsWith('#EXTM3U');
    }
    return data.length > 0;
  } catch {
    return false;
  }
};

// Tri-state liveness probe for hubstream master manifests. A hubstream signed
// URL can look fresh (a k= token with no kx= expiry param passes
// hubstreamTokenIsExpired) yet already 403 everywhere because hubstream rotates
// between config variants (ads-only vs real payload) and the extraction caught
// the dead variant. Only a live fetch distinguishes a working token from a dead
// one. Like verifySourcePlayableState, a mere timeout returns 'unknown' (the
// source is kept) — only a definitive 4xx/5xx or non-HLS payload is 'dead'.
const verifyHubstreamSourceState = async (
  url: string,
  timeoutMs = 4000,
): Promise<'ok' | 'dead' | 'unknown'> => {
  // The extractor has just fetched this exact signed URL in its browser
  // session. Reuse that evidence instead of repeating a cookie-less request.
  if (!hubstreamTokenIsExpired(url) && getCachedHlsManifest(url)?.body.trim().startsWith('#EXTM3U')) {
    return 'ok';
  }
  try {
    const response = await axios.get(url, {
      timeout: timeoutMs,
      maxRedirects: 5,
      validateStatus: (status) => status >= 200 && status < 500,
      headers: {
        'User-Agent': USER_AGENT,
        Referer: 'https://hubstream.art/',
      },
    });
    // 403/404 = expired/revoked token or missing resource (definitively dead).
    // 429 and 5xx are transient node throttling windows and must NOT kill a
    // source — the proxy node rotation exists precisely for those bursts.
    if (response.status === 403 || response.status === 404) return 'dead';
    if (response.status >= 400) return 'unknown';
    const data = String(response.data || '').trim();
    if (/\.m3u8(?:[?#]|$)/i.test(url)) {
      // Some hubstream nodes serve the manifest content numeric-encoded
      // (each byte as a decimal). Accept either plain "#EXTM3U" or a body
      // that deobfuscates to it.
      if (data.startsWith('#EXTM3U')) return 'ok';
      const tokens = data.split(/\s+/);
      const decoded =
        tokens.length >= 20 && tokens.every((token) => /^\d{1,3}$/.test(token))
          ? tokens.map((token) => String.fromCharCode(Number(token))).join('')
          : data;
      return decoded.startsWith('#EXTM3U') ? 'ok' : 'dead';
    }
    return data.length > 0 ? 'ok' : 'dead';
  } catch (error: any) {
    const statusCode = Number(error?.response?.status || 0);
    if (statusCode === 403 || statusCode === 404) return 'dead';
    return statusCode >= 400 ? 'unknown' : 'unknown';
  }
};

// Probe every hubstream source in a watch result and drop the definitively dead
// ones (hard 4xx/5xx or a body that is not an HLS manifest). Timeouts are kept.
// Returns the filtered result plus a flag indicating that hubstream sources
// existed and ALL of them were dead (i.e. the extraction likely caught the
// ads-only/rotated config variant).
const verifyHubstreamSourcesLive = async (result: any): Promise<any> => {
  if (!result || !Array.isArray(result.sources) || !result.sources.length) return result;
  const hubIdx: number[] = [];
  result.sources.forEach((source: any, index: number) => {
    if (isHubstreamSignedUrl(String(source?.url || ''))) hubIdx.push(index);
  });
  if (!hubIdx.length) return result;
  const states = await Promise.all(
    hubIdx.map((index) =>
      verifyHubstreamSourceState(String(result.sources[index]?.url || '')),
    ),
  );
  const deadIdx = new Map<number, string>();
  hubIdx.forEach((index, i) => {
    if (states[i] === 'dead') deadIdx.set(index, states[i]);
  });
  if (!deadIdx.size) {
    return { ...result, hubstreamProbed: true };
  }
  const alive = result.sources.filter((_s: any, i: number) => !deadIdx.has(i));
  return {
    ...result,
    sources: alive,
    hubstreamProbed: true,
    hubstreamAllDead: alive.length === 0,
  };
};

// Tri-state liveness probe: 'ok' (valid response), 'dead' (hard 4xx/5xx or
// invalid payload), or 'unknown' (timeout/network error). The acek CDN behind
// hdstream4u is slow and flaky, so a probe that merely times out must NOT
// disqualify a source — only a definitive failure should.
const verifySourcePlayableState = async (
  url: string,
  referer: string,
  timeoutMs = 4000,
): Promise<'ok' | 'dead' | 'unknown'> => {
  if (!url) return 'dead';
  // HubStream wraps the real TikTok CDN host in `/hlsmod/<host>/...`.
  // Probing the wrapper only proves that HubStream responds, not that the
  // signed CDN manifest is usable by the player.
  try {
    const wrapped = new URL(url);
    const match = /^\/hlsmod\/([^/]+)\/(.+)$/i.exec(wrapped.pathname);
    if (match && /hubstream\./i.test(wrapped.hostname)) {
      wrapped.hostname = match[1];
      wrapped.pathname = `/${match[2]}`;
      url = wrapped.toString();
    }
  } catch { return 'dead'; }
  try {
    const response = await axios.get(url, {
      timeout: timeoutMs,
      maxRedirects: 5,
      validateStatus: (status) => status >= 200 && status < 500,
      headers: {
        'User-Agent': USER_AGENT,
        Referer: referer,
      },
    });
    if (response.status >= 400) return 'dead';
    const data = String(response.data || '');
    if (/\.m3u8(?:[?#]|$)/i.test(url)) {
      return data.trim().startsWith('#EXTM3U') ? 'ok' : 'dead';
    }
    return data.length > 0 ? 'ok' : 'dead';
  } catch (error: any) {
    const statusCode = Number(error?.response?.status || 0);
    return statusCode >= 400 ? 'dead' : 'unknown';
  }
};

const extractYear = (title: string): string | undefined =>
  String(title || '').match(/\b(19|20)\d{2}\b/)?.[0];

const cleanDisplayTitle = (title: string): string =>
  String(title || '')
    .replace(/^\s*[^ -]+\s*/g, '')
    .replace(/^\s*[^ -]?\s*/g, '')
    .replace(/\s*\|\s*Full Movie.*$/i, '')
    .replace(/\s*\|\s*ALL Episodes.*$/i, '')
    .replace(/\s+\d{3,4}p.*$/i, '')
    .replace(/\s+4K.*$/i, '')
    .replace(/\s+WEB-?DL.*$/i, '')
    .replace(/\s+BluRay.*$/i, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

const extractSeasonNumber = (value: string): number => {
  const match = String(value || '').match(/season[\s-]*(\d+)/i) ||
    String(value || '').match(/(?:^|[^a-z])s(\d+)(?:[^a-z]|$)/i);
  const season = Number(match?.[1] || 0);
  return Number.isFinite(season) && season > 0 ? season : 1;
};

const isStreamHost = (url: string): boolean => {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return STREAM_HOSTS.some((streamHost) => host === streamHost || host.endsWith(`.${streamHost}`));
  } catch {
    return false;
  }
};

const isGateUrl = (url: string): boolean => {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return GATE_HOSTS.some((gateHost) => host === gateHost || host.endsWith(`.${gateHost}`));
  } catch {
    return false;
  }
};

const isRawVideoUrl = (url: string): boolean => {
  const raw = String(url || '');
  if (/\.(m3u8|mp4|mkv)(?:[?#]|$)/i.test(raw)) return true;
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return RAW_FILE_HOSTS.some((rawHost) => host === rawHost || host.endsWith(`.${rawHost}`));
  } catch {
    return false;
  }
};

const safeOrigin = (url: string): string | undefined => {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
};

const qualityFromUrl = (url: string): string => {
  const quality = String(url || '').match(/(?:^|[^\d])([1-9]\d{2,3})p(?:[^\d]|$)/i)?.[1];
  if (quality) return `${quality}p`;
  if (/master\.m3u8/i.test(url)) return 'auto';
  if (/\.mkv(?:[?#]|$)/i.test(url)) return 'mkv';
  return /\.m3u8/i.test(url) ? 'default' : 'default';
};

const cleanQualityLabel = (label?: string): string => {
  const raw = cleanText(label);
  const quality = raw.match(/([1-9]\d{2,3})p/i)?.[1];
  if (quality) return `${quality}p`;
  if (/hindi/i.test(raw)) return 'Hindi';
  if (/english/i.test(raw)) return 'English';
  if (/auto|default|hls|m3u8/i.test(raw)) return 'default';
  return raw || 'default';
};

const cleanTrackLabel = (label?: string): string => {
  const raw = cleanText(label).toLowerCase();
  if (/hin|hindi/.test(raw)) return 'Hindi';
  if (/eng|english/.test(raw)) return 'English';
  if (/tam|tamil/.test(raw)) return 'Tamil';
  if (/tel|telugu/.test(raw)) return 'Telugu';
  if (/mal|malayalam/.test(raw)) return 'Malayalam';
  if (/kan|kannada/.test(raw)) return 'Kannada';
  return cleanText(label) || 'English';
};

const extractWatchLinks = ($: cheerio.CheerioAPI, pageUrl: string, html = ''): string[] => {
  const links: string[] = [];
  const contentRoot = $('.entry-content, .post-content, article, main').first();
  const root = contentRoot.length ? contentRoot : $('body');
  root.find('a[href]').each((_, el) => {
    const href = absoluteUrl($(el).attr('href') || '', pageUrl);
    const text = cleanText($(el).text()).toLowerCase();
    if (!href) return;
    if (isGateUrl(href) || /watch\s*online|download|480p|720p|1080p|2160p|player/i.test(text)) {
      links.push(href);
    }
  });

  for (const match of String(html || '').matchAll(/href=["']([^"']+)["']/gi)) {
    const href = absoluteUrl(String(match[1] || ''), pageUrl);
    if (!href) continue;
    if (isGateUrl(href) || isStreamHost(href)) links.push(href);
  }

  return dedupe(links, (item) => item);
};

const extractEpisodes = ($: cheerio.CheerioAPI, pageUrl: string) => {
  const links = extractWatchLinks($, pageUrl, $.html());
  const episodes: Array<{ id: string; title: string; number: number; url: string }> = [];
  for (const href of links) {
    const label = cleanText($(`a[href="${href}"]`).first().text()) || href;
    if (!isGateUrl(href)) continue;
    const episodeMatch = label.match(/(?:episode|ep)\s*(\d+)/i) || href.match(/(?:episode|ep)[-/]?(\d+)/i);
    if (!episodeMatch && !/episode|season|web[\s-]*series/i.test(label + href)) continue;
    const number = Number(episodeMatch?.[1] || episodes.length + 1);
    episodes.push({
      id: mediaIdFromUrl(href),
      title: label || `Episode ${number}`,
      number,
      url: href,
    });
  }
  return dedupe(episodes, (item) => item.id).sort((a, b) => a.number - b.number);
};

const extractEpisodeWatchEntries = (
  html: string,
): Array<{ number: number; url: string; title: string }> => {
  const entries: Array<{ number: number; url: string; title: string }> = [];
  const sectionPattern = /EPiSODE\s*(\d+)[\s\S]*?(?=EPiSODE\s*\d+|<h2[^>]*>Download|<div class="wpra-reactions-wrap|$)/gi;
  for (const match of html.matchAll(sectionPattern)) {
    const episodeNo = Number(match[1] || 0);
    const block = String(match[0] || '');
    if (!Number.isFinite(episodeNo) || episodeNo <= 0) continue;
    const playdriveCandidate = block.match(/https:\/\/playdrive\.vip\/e\/[A-Za-z0-9_-]+(?:\/s-\d+\/ep-\d+)?/i)?.[0] || '';
    const candidates = [...block.matchAll(/https:\/\/(?:hdstream4u(?:\.com|\.in)\/file\/[A-Za-z0-9_-]+|morencius\.com\/file\/[A-Za-z0-9_-]+|watchhd\.upns\.live\/#[A-Za-z0-9_-]+|hubstream\.art\/#[A-Za-z0-9_-]+|greenmountmotors\.com\/\?id=[^"'\s<>]+|callistanise\.com\/file\/[A-Za-z0-9_-]+|gadgetsweb\.xyz\/\?id=[^"'\s<>]+|hubcdn\.sbs\/file\/[A-Za-z0-9_-]+)/gi)]
      .map((row) => String(row[0] || '').trim())
      .filter(Boolean);
    // Prefer the current direct HDStream/Morencius file. HDHub often leaves an
    // older HubStream link in the same episode block after a new upload lands;
    // choosing HubStream first makes the episode appear stuck on stale content.
    const preferred =
      candidates.find((url) => /(?:hdstream4u|morencius)\.com\/(?:file|embed)\//i.test(url)) ||
      candidates.find((url) => /watchhd\.upns\.live\/#/i.test(url)) ||
      candidates.find((url) => /hubstream\.(?:art|pw|cc|ink|foo|boo)\/#/i.test(url)) ||
      candidates.find((url) => /greenmountmotors\.com\/\?id=/i.test(url)) ||
      candidates.find((url) => /gadgetsweb\.xyz\/\?id=/i.test(url)) ||
      candidates[0];
     if (playdriveCandidate) candidates.unshift(playdriveCandidate);
     if (!preferred && !playdriveCandidate) continue;
    entries.push({
      number: episodeNo,
      url: playdriveCandidate || preferred,
      title: cleanText(cheerio.load(block).text()) || `Episode ${episodeNo}`,
    });
  }
  return dedupe(entries, (item) => `${item.number}:${item.url}`).sort((a, b) => a.number - b.number);
};

const extractBonusEpisodeWatchEntries = (
  html: string,
): Array<{ number: number; url: string; title: string }> => {
  const entries: Array<{ number: number; url: string; title: string }> = [];
  const bonusBlocks = String(html || '').match(/BONUS\s*EP(?:ISODE)?S?[\s\S]*?(?=EPiSODE\s*\d+|BONUS\s*EP(?:ISODE)?S?|<h2[^>]*>Download|$)/gi) || [];
  for (const block of bonusBlocks) {
    const number = Number(block.match(/BONUS\s*EP(?:ISODE)?\s*(\d+)/i)?.[1] || 0);
    if (!Number.isFinite(number) || number <= 0) continue;
    const candidates = [...block.matchAll(/https:\/\/(?:hdstream4u(?:\.com|\.in)\/file\/[A-Za-z0-9_-]+|morencius\.com\/file\/[A-Za-z0-9_-]+|watchhd\.upns\.live\/[#A-Za-z0-9_-]+|hubstream\.[A-Za-z0-9.-]+\/[#A-Za-z0-9_-]+)/gi)].map((match) => String(match[0] || '').trim()).filter(Boolean);
    const url = candidates[0];
    if (!url) continue;
    entries.push({ number, url, title: `Bonus EP ${number}` });
  }
  return dedupe(entries, (item) => `${item.number}:${item.url}`).sort((a, b) => a.number - b.number);
};

const rot13 = (value: string): string =>
  String(value || '').replace(/[a-zA-Z]/g, (char) => {
    const code = char.charCodeAt(0) + 13;
    const limit = char <= 'Z' ? 90 : 122;
    return String.fromCharCode(limit >= code ? code : code - 26);
  });

const base64Decode = (value: string): string => Buffer.from(String(value || ''), 'base64').toString('utf8');

const extractEncodedGateUrl = (html: string, baseUrl: string): string => {
  const token = html.match(/s\(['"]o['"]\s*,\s*['"]([^'"]+)['"]/i)?.[1];
  if (!token) return '';
  try {
    let payload = base64Decode(token);
    payload = base64Decode(payload);
    payload = rot13(payload);
    payload = base64Decode(payload);
    const parsed = JSON.parse(payload);
    const next = parsed?.o ? base64Decode(String(parsed.o)) : '';
    return next ? absoluteUrl(next, baseUrl) : '';
  } catch {
    return '';
  }
};

const extractCandidateUrls = (html: string, baseUrl: string): string[] => {
  const urls: string[] = [];
  const $ = cheerio.load(html);
  $('a[href], iframe[src], source[src], video[src], button[data-href], button[onclick]').each((_, el) => {
    const raw =
      $(el).attr('href') ||
      $(el).attr('src') ||
      $(el).attr('data-href') ||
      $(el).attr('onclick')?.match(/https?:\/\/[^'"\s)]+/i)?.[0] ||
      '';
    const absolute = absoluteUrl(raw, baseUrl);
    if (absolute) urls.push(absolute);
  });

  const patterns = [
    /https?:\\?\/\\?\/[^"'\\\s<>]+/gi,
    /(?:file|sources?|hls|playlist|url|target|redirect)\s*[:=]\s*["']([^"']+)["']/gi,
  ];

  for (const pattern of patterns) {
    for (const match of html.matchAll(pattern)) {
      const raw = parseMaybeJsonString(String(match[1] || match[0] || '').replace(/\\\//g, '/'));
      urls.push(absoluteUrl(raw, baseUrl));
    }
  }

  const decodedGate = extractEncodedGateUrl(html, baseUrl);
  if (decodedGate) urls.push(decodedGate);
  return dedupe(urls.filter((url) => /^https?:\/\//i.test(url)), (item) => item);
};

const extractScriptBodies = (html: string): string[] => {
  const scripts: string[] = [];
  const $ = cheerio.load(html);
  $('script').each((_, el) => {
    const body = $(el).html();
    if (body) scripts.push(body);
  });
  scripts.push(html);
  return scripts;
};

const extractObjectString = (objectBody: string, key: string): string | undefined => {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = objectBody.match(new RegExp(`["']?${escaped}["']?\\s*:\\s*["']([^"']+)["']`, 'i'));
  return match?.[1];
};

const extractSourceArrays = (script: string, playerUrl: string) => {
  const found: Array<{ url: string; quality?: string }> = [];
  const arrayPatterns = [/sources\s*:\s*\[([\s\S]*?)]/gi, /"sources"\s*:\s*\[([\s\S]*?)]/gi, /source\s*:\s*\[([\s\S]*?)]/gi];
  for (const pattern of arrayPatterns) {
    for (const match of script.matchAll(pattern)) {
      const block = match[1] || '';
      for (const item of block.matchAll(/\{([\s\S]*?)}/g)) {
        const objectBody = item[1] || '';
        const file = extractObjectString(objectBody, 'file') || extractObjectString(objectBody, 'url') || extractObjectString(objectBody, 'src');
        if (!file) continue;
        found.push({
          url: absoluteUrl(file.replace(/\\\//g, '/'), playerUrl),
          quality: extractObjectString(objectBody, 'label') || extractObjectString(objectBody, 'quality') || extractObjectString(objectBody, 'type'),
        });
      }
    }
  }
  return found;
};

const extractPlayerSetupFiles = (script: string, playerUrl: string) => {
  const found: Array<{ url: string }> = [];
  const filePatterns = [
    /(?:window\.)?playerSetup\s*=\s*\{[\s\S]*?(?:file|url|src)\s*:\s*["']([^"']+)["'][\s\S]*?}/gi,
    /(?:file|url|src)\s*:\s*["']([^"']+\.(?:m3u8|mp4|mkv)(?:\?[^"']*)?)["']/gi,
    /["']file["']\s*:\s*["']([^"']+\.(?:m3u8|mp4|mkv)(?:\?[^"']*)?)["']/gi,
  ];
  for (const pattern of filePatterns) {
    for (const match of script.matchAll(pattern)) {
      found.push({ url: absoluteUrl(String(match[1] || '').replace(/\\\//g, '/'), playerUrl) });
    }
  }
  return found;
};

const extractHeaders = (html: string, playerUrl: string) => {
  const headers: Record<string, string> = {};
  const origin = html.match(/(?:origin|Origin)\s*[:=]\s*["']([^"']+)["']/)?.[1] || safeOrigin(playerUrl);
  const referer = html.match(/(?:referer|referrer|Referer)\s*[:=]\s*["']([^"']+)["']/)?.[1];
  if (origin) headers.Origin = origin;
  if (referer) headers.Referer = absoluteUrl(referer, playerUrl);
  return headers;
};

const extractSubtitles = (html: string, playerUrl: string) => {
  const subtitles: Array<{ url: string; lang: string }> = [];
  const add = (url: string, label = 'English') => {
    const absolute = absoluteUrl(url.replace(/\\\//g, '/'), playerUrl);
    if (!/\.(vtt|srt)(?:[?#]|$)/i.test(absolute)) return;
    subtitles.push({ url: absolute, lang: cleanTrackLabel(label) });
  };
  for (const match of html.matchAll(/tracks?\s*:\s*\[([\s\S]*?)]/gi)) {
    const block = match[1];
    for (const track of block.matchAll(/\{([\s\S]*?)}/g)) {
      const file = track[1].match(/file\s*:\s*["']([^"']+)["']/i)?.[1];
      const label = track[1].match(/(?:label|kind|srclang)\s*:\s*["']([^"']+)["']/i)?.[1];
      if (file) add(file, label || 'English');
    }
  }
  for (const match of html.matchAll(/["']([^"']+\.(?:vtt|srt)(?:\?[^"']*)?)["']/gi)) {
    add(match[1], 'English');
  }
  return dedupe(subtitles, (item) => `${item.lang}:${item.url}`);
};

const normalizeDecodedSubtitlePayload = (payload: any, baseUrl: string) => {
  const subtitles: Array<{ url: string; lang: string }> = [];
  const add = (url?: string, label?: string) => {
    const absolute = absoluteUrl(String(url || ''), baseUrl);
    if (!/\.(vtt|srt)(?:[?#]|$)/i.test(absolute)) return;
    subtitles.push({ url: absolute, lang: cleanTrackLabel(label || 'English') });
  };

  const visit = (value: any, parentKey = '', depth = 0) => {
    if (!value || depth > 4) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, parentKey, depth + 1);
      return;
    }
    if (typeof value === 'string') {
      if (/subtitle|caption|track|cc/i.test(parentKey)) add(value, parentKey);
      return;
    }
    if (typeof value !== 'object') return;

    const direct = value.src || value.url || value.file || value.link;
    if (direct) add(direct, value.label || value.lang || value.language || value.title || value.name);

    for (const key of ['subtitle', 'subtitles', 'tracks', 'captions', 'caption', 'cc']) {
      visit(value[key], key, depth + 1);
    }

    if (/subtitle|caption|track|cc/i.test(parentKey)) {
      for (const [key, child] of Object.entries(value)) {
        if (typeof child === 'string') add(child, key);
      }
    }
  };

  visit(payload);
  return dedupe(subtitles, (item) => `${item.lang}:${item.url}`);
};

const extractStreams = (html: string, playerUrl: string) => {
  const candidates = extractCandidateUrls(html, playerUrl);
  const streams: Array<{ url: string; quality: string; isM3U8: boolean }> = [];
  const addRawSource = (rawUrl: string, label?: string, baseUrl = BASE_URL) => {
    const url = absoluteUrl(String(rawUrl || '').replace(/\\\//g, '/'), baseUrl);
    if (!isRawVideoUrl(url)) return;
    streams.push({
      url,
      quality: cleanQualityLabel(label || qualityFromUrl(url)),
      isM3U8: /\.m3u8(?:[?#]|$)/i.test(url),
    });
  };

  for (const url of candidates) addRawSource(url, undefined, playerUrl);
  for (const script of extractScriptBodies(html)) {
    extractSourceArrays(script, playerUrl).forEach((source) => addRawSource(source.url, source.quality, playerUrl));
    extractPlayerSetupFiles(script, playerUrl).forEach((source) => addRawSource(source.url, undefined, playerUrl));
  }
  return dedupe(streams, (item) => item.url);
};

const extractTpeadGetVideoUrls = (html: string, pageUrl: string): string[] => {
  const candidates = [
    ...String(html || '').matchAll(/(?:https?:)?\/\/tpead\.net\/get_video\?[^"'<>\s]+/gi),
    ...String(html || '').matchAll(/['"](\/tpead\.net\/get_video\?[^"'<>]+)['"]/gi),
    ...String(html || '').matchAll(/['"](\/\/tpead\.net\/get_video\?[^"'<>]+)['"]/gi),
  ]
    .map((match) => String(match[1] || match[0] || '').trim())
    .filter(Boolean);

  return dedupe(
    candidates
      .map((candidate) => absoluteUrl(candidate, pageUrl))
      .filter(Boolean)
      .map((url) =>
        /[?&]stream=1(?:&|$)/i.test(String(url || ''))
          ? String(url)
          : `${url}${String(url).includes('?') ? '&' : '?'}stream=1`,
      )
      .reverse(),
    (url) => url,
  );
};

const resolveTpeadPlayback = async (
  playerUrl: string,
  referer: string,
): Promise<{ sources: any[]; subtitles: any[] }> => {
  let chromium: any;
  try {
    ({ chromium } = await import('playwright'));
  } catch {
    return { sources: [], subtitles: [] };
  }

  let browser: any;
  try {
    browser = await acquireSharedBrowser();
    if (!browser) return { sources: [], subtitles: [] };
    const context = await browser.newContext({
      userAgent: USER_AGENT,
    });
    const page = await context.newPage();
    await page.route('**/*', (route: any) => {
      const type = route.request().resourceType?.() || '';
      const url = route.request().url() || '';
      if (['image', 'font', 'stylesheet'].includes(type) || url.includes('google-analytics') || url.includes('googletagmanager') || url.includes('doubleclick')) {
        route.abort().catch(() => {});
      } else {
        route.continue().catch(() => {});
      }
    });
    page.on('console', () => {});
    page.on('pageerror', () => {});
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => false });
      Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
      Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
      (window as any).chrome = { runtime: {} };
    });

    await page.goto(playerUrl, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => undefined);
    await page.waitForTimeout(2000).catch(() => undefined);
    const hiddenLink = await page
      .evaluate(() => {
        const hiddenLinkEl =
          document.querySelector('#captchalink') ||
          document.querySelector('#norobotlink') ||
          document.querySelector('#ideoooolink');
        return String(hiddenLinkEl?.textContent || hiddenLinkEl?.innerHTML || '').trim();
      })
      .catch(() => '');
    await context.close().catch(() => undefined);

    let getVideoUrl = String(hiddenLink || '').trim();
    if (!getVideoUrl) return { sources: [], subtitles: [] };
    if (getVideoUrl.startsWith('//')) getVideoUrl = `https:${getVideoUrl}`;
    else if (getVideoUrl.startsWith('/')) getVideoUrl = absoluteUrl(getVideoUrl, playerUrl);
    if (!/[?&]stream=1(?:&|$)/i.test(getVideoUrl)) {
      getVideoUrl += `${getVideoUrl.includes('?') ? '&' : '?'}stream=1`;
    }

    const response = await axios.get(getVideoUrl, {
      ...requestConfig,
      responseType: 'stream',
      maxRedirects: 5,
      headers: {
        ...(requestConfig.headers || {}),
        Referer: playerUrl,
        Range: 'bytes=0-1',
      },
    });
    const finalUrl = String(
      response.request?.res?.responseUrl ||
        response.request?._redirectable?._currentUrl ||
        getVideoUrl,
    ).trim();
    try {
      response.data?.destroy?.();
    } catch {
      // ignore stream cleanup failures
    }
    if (!isRawVideoUrl(finalUrl)) return { sources: [], subtitles: [] };
    return {
      sources: [
        {
          url: finalUrl,
          quality: cleanQualityLabel(qualityFromUrl(finalUrl)),
          isM3U8: /\.m3u8(?:[?#]|$)/i.test(finalUrl),
        },
      ],
      subtitles: [],
    };
  } catch {
    return { sources: [], subtitles: [] };
  } finally {
    releaseSharedBrowser();
  }
};

const resolveToPlayer = async (startUrl: string, referer: string) => {
  let currentUrl = startUrl;
  let currentReferer = referer;
  for (let i = 0; i < 6; i++) {
    if (isRawVideoUrl(currentUrl)) {
      return { playerUrl: currentUrl, referer: currentReferer, origin: safeOrigin(currentReferer) };
    }
    if (/\/v\/[^/?#]+/i.test(currentUrl) && /hubstream|watchhd/i.test(currentUrl)) {
      return { playerUrl: currentUrl, referer: currentReferer, origin: safeOrigin(currentReferer) };
    }
    const html = await fetchText(currentUrl, currentReferer);
    const candidates = extractCandidateUrls(html, currentUrl);
    const player =
      candidates.find((url) => isRawVideoUrl(url)) ||
      candidates.find((url) => /(?:hubstream|watchhd)\.[^/]+\/(?:v\/|#)/i.test(url)) ||
      candidates.find((url) => /(?:hdstream4u|morencius)\.[^/]+\/(?:file|embed)\//i.test(url)) ||
      candidates.find((url) => isGateUrl(url)) ||
      candidates.find((url) => isStreamHost(url));
    if (!player || player === currentUrl) {
      return { playerUrl: currentUrl, referer: currentReferer, origin: safeOrigin(currentReferer), html };
    }
    currentReferer = currentUrl;
    currentUrl = player;
  }
  return { playerUrl: currentUrl, referer: currentReferer, origin: safeOrigin(currentReferer) };
};

const preferBrowserCompatibleCdn = (result: any): any => {
  if (!Array.isArray(result?.sources)) return result;
  const sourcesWithDirectHubstreamV4 = result.sources;
  const score = (source: any) => {
    const url = String(source?.url || '').toLowerCase();
    if (url.includes('/hlsmod/p16-ad-site-sign-sg.tiktokcdn.com')) return -100;
    return url.includes('/v4/') ? 90 : url.includes('hdstream4u.com') ? 100 : url.includes('acek-cdn.com') ? 80 : url.includes('morencius.com') ? 50 : 0;
  };
  const sources = sourcesWithDirectHubstreamV4.filter((source: any) => !/https?:\/\/[^/]*\.97bf1\.com(?:\/|$)/i.test(String(source?.url || '')));
  return { ...result, sources: [...(sources.length ? sources : result.sources)].sort((a, b) => score(b) - score(a)) };
};

const resolveGateWithPlaywright = async (
  startUrl: string,
  referer: string,
  timeoutMs = 15000,
): Promise<{ playerUrl?: string; sources?: any[] }> => {
  let chromium: any;
  try {
    ({ chromium } = await import('playwright'));
  } catch {
    return {};
  }

  const discovered = new Set<string>();
  let browser: any;
  try {
    browser = await acquireSharedBrowser();
    if (!browser) return {};
    const context = await browser.newContext({
      extraHTTPHeaders: referer ? { Referer: referer } : undefined,
      userAgent: USER_AGENT,
    });
    const page = await context.newPage();
    await page.route('**/*', (route: any) => {
      const type = route.request().resourceType?.() || '';
      const url = route.request().url() || '';
      if (['image', 'font', 'stylesheet'].includes(type) || url.includes('google-analytics') || url.includes('googletagmanager') || url.includes('doubleclick')) {
        route.abort().catch(() => {});
      } else {
        route.continue().catch(() => {});
      }
    });
    page.on('console', () => {});
    page.on('pageerror', () => {});
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => false });
      Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
      Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4] });
    });

    const remember = (value?: string) => {
      const url = absoluteUrl(String(value || '').trim(), page.url() || startUrl);
      if (!/^https?:\/\//i.test(url)) return;
      if (isRawVideoUrl(url) || isStreamHost(url) || isGateUrl(url) || /\/(?:file|embed|v)\//i.test(url)) {
        discovered.add(url);
      }
    };

    const attachListeners = (targetPage: any) => {
      targetPage.on('request', (request: any) => remember(request.url()));
      targetPage.on('response', async (response: any) => {
        remember(response.url());
        try {
          const contentType = String(response.headers()?.['content-type'] || '').toLowerCase();
          if (contentType.includes('html') || contentType.includes('javascript') || contentType.includes('json')) {
            const body = await response.text();
            extractCandidateUrls(String(body || ''), response.url()).forEach((url) => remember(url));
          }
        } catch {
          // ignore parse failures
        }
      });
    };

    attachListeners(page);
    context.on('page', (popup: any) => {
      remember(popup.url());
      attachListeners(popup);
    });

    await page.goto(startUrl, { waitUntil: 'commit', timeout: 8000 }).catch(() => undefined);

    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
      await page
        .evaluate(() => {
          const clickables = Array.from(document.querySelectorAll('button, a, div, [role="button"], input[type="button"], input[type="submit"], #player-button, #downloadButton')) as HTMLElement[];
          const wanted = [/continue/i, /get\s*links?/i, /watch\s*online/i, /click\s*to\s*continue/i, /proceed/i, /unlock/i, /^ready$/i, /get\s*video/i, /start from beginning/i];
          for (const el of clickables) {
            const text = String(el.innerText || el.textContent || el.getAttribute('value') || '').trim();
            if (!text) continue;
            if (!wanted.some((pattern) => pattern.test(text))) continue;
            try {
              el.scrollIntoView({ block: 'center', inline: 'center' });
              el.click();
            } catch {
              // ignore
            }
          }
        })
        .catch(() => undefined);

      const domUrls = await page
        .evaluate(() => {
          const urls = new Set<string>();
          const elements = Array.from(document.querySelectorAll('[href], [src], [data-href], [onclick], #player-button, #downloadButton')) as HTMLElement[];
          for (const el of elements) {
            const href = el.getAttribute('href') || el.getAttribute('src') || el.getAttribute('data-href') || '';
            if (href) urls.add(href);
            const onclick = el.getAttribute('onclick') || '';
            const match = onclick.match(/https?:\/\/[^'"\s)]+/i);
            if (match?.[0]) urls.add(match[0]);
          }
          return [...urls];
        })
        .catch(() => [] as string[]);
      domUrls.forEach((url: string) => remember(url));

      remember(page.url());
      if ([...discovered].some((url) => isRawVideoUrl(url))) {
        break;
      }

      await page.waitForTimeout(350).catch(() => undefined);
    }

    const sources = [...discovered]
      .filter((url) => isRawVideoUrl(url))
      .map((url) => ({
        url,
        quality: cleanQualityLabel(qualityFromUrl(url)),
        isM3U8: /\.m3u8(?:[?#]|$)/i.test(url),
      }));
    if (sources.length) {
      await context.close().catch(() => undefined);
      return { sources };
    }

    const playerUrl = [...discovered].find((url) => /(?:watchhd|hubstream)\.[^/]+\/(?:v\/|#)/i.test(url)) ||
      [...discovered].find((url) => /tpead\.net\/(?:v|e)\//i.test(url)) ||
      [...discovered].find((url) => /hdstream4u\.[^/]+\/(?:file|embed)\//i.test(url)) ||
      [...discovered].find((url) => isStreamHost(url));
    await context.close().catch(() => undefined);
    return playerUrl ? { playerUrl } : {};
  } catch {
    return {};
  } finally {
    releaseSharedBrowser();
  }
};

const extractWatchhdSourcesWithPlaywright = async (
  startUrl: string,
  referer: string,
): Promise<{ sources: any[]; subtitles: any[] }> => {
  let chromium: any;
  try {
    ({ chromium } = await import('playwright'));
  } catch {
    return { sources: [], subtitles: [] };
  }

  let browser: any;
  try {
    browser = await acquireSharedBrowser();
    if (!browser) return { sources: [], subtitles: [] };
    const context = await browser.newContext({
      extraHTTPHeaders: referer ? { Referer: referer } : undefined,
      userAgent: USER_AGENT,
    });
    const page = await context.newPage();
    await page.route('**/*', (route: any) => {
      const type = route.request().resourceType?.() || '';
      const url = route.request().url() || '';
      if (['image', 'font', 'stylesheet'].includes(type) || url.includes('google-analytics') || url.includes('googletagmanager') || url.includes('doubleclick')) {
        route.abort().catch(() => {});
      } else {
        route.continue().catch(() => {});
      }
    });
    page.on('console', () => {});
    page.on('pageerror', () => {});
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => false });
      Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
      Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4] });

      const OriginalTextDecoder = window.TextDecoder;
      const originalDecode = OriginalTextDecoder.prototype.decode;
      OriginalTextDecoder.prototype.decode = function (...args) {
        const out = originalDecode.apply(this, args as any);
        try {
          if (typeof out === 'string' && (out.trim().startsWith('{') || out.includes('"source"') || out.includes('m3u8'))) {
            (window as any).__watchhdDecodedPayloads = (window as any).__watchhdDecodedPayloads || [];
            (window as any).__watchhdDecodedPayloads.push(out);
          }
        } catch {
          // ignore hook failures
        }
        return out;
      };
    });

    await page.goto(startUrl, { waitUntil: 'commit', timeout: 8000 }).catch(() => undefined);
    for (let i = 0; i < 8; i++) {
      await page
        .evaluate(() => {
          const clickables = Array.from(document.querySelectorAll('button, a, div, [role="button"], #player-button, #downloadButton, .jw-icon-playback, .jw-display-icon-container, video')) as HTMLElement[];
          for (const el of clickables) {
            try { el.click(); } catch {}
          }
          const video = document.querySelector('video') as HTMLVideoElement | null;
          if (video) {
            video.muted = true;
            video.play().catch(() => undefined);
          }
        })
        .catch(() => undefined);
      await page.waitForTimeout(350).catch(() => undefined);
    }

    const decodedPayloads = await page
      .evaluate(() => (window as any).__watchhdDecodedPayloads || [])
      .catch(() => [] as string[]);
    await context.close().catch(() => undefined);

    const payload = [...decodedPayloads]
      .reverse()
      .map((value: string) => {
        try {
          return JSON.parse(value);
        } catch {
          return null;
        }
      })
      .find(Boolean) as any;

    if (!payload) return { sources: [], subtitles: [] };

    const sources = [payload.cf, payload.hlsVideoTiktok, payload.google, payload.source]
      .filter((value) => typeof value === 'string' && value.trim())
      .map((value: string) => ({
        url: absoluteUrl(value, startUrl),
        quality: cleanQualityLabel(qualityFromUrl(value)),
        isM3U8: /\.m3u8(?:[?#]|$)/i.test(value),
      }))
      .filter((source) => isRawVideoUrl(source.url));

    const subtitles = normalizeDecodedSubtitlePayload(payload, startUrl);

    return { sources: dedupe(sources, (item) => item.url), subtitles: dedupe(subtitles, (item) => `${item.lang}:${item.url}`) };
  } catch {
    return { sources: [], subtitles: [] };
  } finally {
    releaseSharedBrowser();
  }
};

const fetchTmdbMetadata = (id: string, mediaType: string): Promise<any> => {
  const key = `hdstream4u:tmdb:${mediaType}:${id}`;
  return singleFlight(key, async () => {
    const cached = cache.get(key);
    if (cached) return cached;
    const response = await axios.get(`https://api.themoviedb.org/3/${mediaType}/${id}?api_key=${getTmdbKey()}`, {
      timeout: 15000,
      headers: { 'User-Agent': USER_AGENT },
    });
    if (response.data?.id) cache.set(key, response.data, 10 * 60 * 1000);
    return response.data || {};
  });
};

const resolveTmdbNumericIdToPage = async (id: string, type = 'movie'): Promise<string> => {
  if (!/^\d+$/.test(String(id || '')) || !getTmdbKey()) return '';
  const mediaTypes = Array.from(new Set([type === 'tv' ? 'tv' : 'movie', type === 'tv' ? 'movie' : 'tv']));
  for (const mediaType of mediaTypes) {
    try {
      const payload = await fetchTmdbMetadata(id, mediaType);
      const titleCandidates = [payload?.title, payload?.name, payload?.original_title, payload?.original_name]
        .filter((value, index, arr) => typeof value === 'string' && value.trim() && arr.indexOf(value) === index)
        .map((value) => String(value).trim());
      if (!titleCandidates.length) continue;
      const year = Number(String(payload?.release_date || payload?.first_air_date || '').slice(0, 4));
      const searchResults = await HdStream4uProvider.search(titleCandidates[0], 1);
      const results = Array.isArray(searchResults?.results) ? searchResults.results : [];
      const best = results
        .map((item: any) => {
          const tvLike = /season|episode|series|web[\s-]*series/i.test(`${item?.title || ''} ${item?.url || ''}`);
          const typeBonus = mediaType === 'tv' ? (tvLike ? 80 : -40) : tvLike ? -60 : 40;
          const yearBonus = year && new RegExp(`(^|[^\d])${year}([^\d]|$)`, 'i').test(String(item?.title || '')) ? 120 : 0;
          return {
            item,
            score: titleMatchScore(String(item?.title || ''), titleCandidates) + typeBonus + yearBonus,
            strict: hasStrictTitleMatch(String(item?.title || ''), titleCandidates),
          };
        })
        .filter((entry: { score: number; strict: boolean }) => entry.score >= 700 && entry.strict)
        .sort(
          (a: { score: number }, b: { score: number }) => b.score - a.score,
        )[0]?.item;
      if (best?.id) return String(best.id);
    } catch {
      // try next type
    }
  }
  return '';
};

const fetchTmdbBasicInfo = async (id: string, type = 'movie'): Promise<any | null> => {
  if (!/^\d+$/.test(String(id || '')) || !getTmdbKey()) return null;
  const mediaTypes = Array.from(new Set([type === 'tv' ? 'tv' : 'movie', type === 'tv' ? 'movie' : 'tv']));
  for (const mediaType of mediaTypes) {
    try {
      const payload = await fetchTmdbMetadata(id, mediaType);
      if (payload?.id) return { ...payload, media_type: mediaType };
    } catch {
      // try next type
    }
  }
  return null;
};

export class HdStream4uProvider {
  static async search(query: string, page = 1) {
    return singleFlight(JSON.stringify(['search', query, page]), () => this.searchUnshared(query, page));
  }

  private static async searchUnshared(query: string, page: number) {
    if (!query) return { error: 'Query is required' };
    await discoverBaseUrl();
    const cacheKey = `hdstream4u:search:${query}:${page}`;
    const cached = cache.get(cacheKey);
    if (cached) return cached;

    // Pingora index first: it is fast (hundreds of ms) and reliable. The
    // hdhub4u site-search page below is CF-gated and frequently stalls, so it
    // is only used as a fallback when the index returns no results.
    try {
      const apiUrl = new URL('https://search.pingora.fyi/collections/post/documents/search');
      apiUrl.searchParams.set('q', query);
      apiUrl.searchParams.set('query_by', 'post_title,category,stars,director,imdb_id');
      apiUrl.searchParams.set('query_by_weights', '4,2,2,2,4');
      apiUrl.searchParams.set('sort_by', 'sort_by_date:desc');
      apiUrl.searchParams.set('limit', '15');
      apiUrl.searchParams.set('highlight_fields', 'none');
      apiUrl.searchParams.set('use_cache', 'true');
      apiUrl.searchParams.set('page', String(page));
      apiUrl.searchParams.set('analytics_tag', new Date().toISOString().slice(0, 10));

      const response = await axios.get(apiUrl.toString(), {
        ...requestConfig,
        timeout: 8000,
        responseType: 'json',
        headers: {
          ...(requestConfig.headers || {}),
          Accept: 'application/json, text/plain, */*',
          Origin: BASE_URL,
          Referer: `${BASE_URL}/?s=${encodeURIComponent(query)}`,
        },
      });
      const hits = Array.isArray((response.data as any)?.hits) ? (response.data as any).hits : [];
      const pingoraResults = hits
        .map((hit: any) => hit?.document || {})
        .map((doc: any) => {
          const permalink = String(doc.permalink || doc.url || '').trim();
          const title = cleanText(String(doc.post_title || doc.title || ''));
          if (!permalink || !title) return null;
          return {
            id: mediaIdFromUrl(permalink),
            title,
            url: absoluteUrl(permalink),
            image: absoluteUrl(String(doc.post_thumbnail || doc.image || ''), permalink),
            type: /(?:season|episode|series|web[\s-]*series)/i.test(title) ? 'tv' : 'movie',
          };
        })
        .filter(Boolean);
      const found = Number((response.data as any)?.found || pingoraResults.length);
      if (pingoraResults.length > 0) {
        const payload = {
          currentPage: page,
          hasNextPage: page * 15 < found,
          results: dedupe(pingoraResults, (item: any) => String(item.id || item.url || '')),
        };
        cache.set(cacheKey, payload, 10 * 60 * 1000);
        return payload;
      }
    } catch {
      // Index unavailable — continue with the site-search fallback below.
    }

    let domResults: any[] = [];
    let hasNextPage = false;
    try {
      const searchUrl = `${BASE_URL}/${page > 1 ? `page/${page}/` : ''}?s=${encodeURIComponent(query)}`;
      const html = await fetchText(searchUrl, BASE_URL, 5000);
      const $ = cheerio.load(html);
      const results: any[] = [];

      $('article, .post, .latestPost, .gridlove-post, .entry, .blog-entry, li.thumb').each((_, el) => {
        const anchor = $(el).find('h2 a, h3 a, .entry-title a, a[rel="bookmark"], figure a, a').first();
        const href = anchor.attr('href') || '';
        const title = cleanText(anchor.text()) || cleanText($(el).find('img').first().attr('alt')) || cleanText($(el).find('h2, h3, .entry-title, figcaption').first().text());
        if (!href || !title) return;
        // Some mirrors return the homepage for ?s=. Never offer unrelated
        // recent uploads as matches when the search index is unavailable.
        if (!hasStrictTitleMatch(title, [query])) return;
        const image =
          $(el).find('img').first().attr('data-src') ||
          $(el).find('img').first().attr('data-lazy-src') ||
          $(el).find('img').first().attr('src') ||
          '';
        results.push({
          id: mediaIdFromUrl(href),
          title,
          url: absoluteUrl(href),
          image: absoluteUrl(image, href),
          type: /(?:season|episode|series|web[\s-]*series)/i.test(title) ? 'tv' : 'movie',
        });
      });

      domResults = dedupe(results, (item) => String(item.id || item.url || ''));
      hasNextPage = $('a.next, .pagination .next, a[rel="next"]').length > 0;
    } catch {
      // Site search unavailable/slow — return empty results below.
    }
    const payload = {
      currentPage: page,
      hasNextPage,
      results: domResults,
    };
    if (domResults.length) cache.set(cacheKey, payload, 10 * 60 * 1000);
    return payload;
  }

  static async fetchMediaInfo(id: string, type = 'movie') {
    return singleFlight(JSON.stringify(['info', id, type]), () => this.fetchMediaInfoUnshared(id, type));
  }

  private static async fetchMediaInfoUnshared(id: string, type: string) {
    if (!id) return { error: 'id is required' };
    setBaseUrlFromInput(id);
    if (!/^https?:\/\//i.test(id)) await discoverBaseUrl();
    try {
      const originalId = String(id || '').trim();
      const tmdbInfoPromise = /^\d+$/.test(originalId)
        ? fetchTmdbBasicInfo(originalId, type)
        : Promise.resolve(null);
      let mediaId = originalId;
      const tmdbInfo = await tmdbInfoPromise;
      if (/^\d+$/.test(mediaId)) {
        mediaId = (await resolveTmdbNumericIdToPage(mediaId, type)) || mediaId;
        if (/^\d+$/.test(mediaId)) {
          const title = String(tmdbInfo?.title || tmdbInfo?.name || '').trim();
          if (title) {
            const searchResults = await HdStream4uProvider.search(title, 1);
            const match = (searchResults?.results || [])
              .filter((item: any) => item?.id && hasStrictTitleMatch(String(item.title || ''), [title]))
              .sort((a: any, b: any) => titleMatchScore(String(b.title || ''), [title]) - titleMatchScore(String(a.title || ''), [title]))[0];
            if (match?.id) mediaId = String(match.id);
          }
        }
      }

      const cacheKey = `hdstream4u:info:${type}:${mediaId}`;
      const cached = cache.get(cacheKey);
      if (cached) return cached;

      const pageUrl = mediaUrlFromId(mediaId);
      const html = await fetchText(pageUrl);
      const $ = cheerio.load(html);
      const rawTitle =
        cleanText(
          $('h1.entry-title, h1.post-title, .entry-title, h1').first().text() ||
            $('meta[property="og:title"]').attr('content') ||
            mediaId,
        ) || 'Unknown';
      const title = cleanDisplayTitle(String(tmdbInfo?.title || tmdbInfo?.name || rawTitle || 'Unknown'));
      const image = absoluteUrl(
        $('meta[property="og:image"]').attr('content') || $('.entry-content img, article img').first().attr('src') || '',
        pageUrl,
      );
      const description = cleanText(
        String(tmdbInfo?.overview || '') ||
          $('meta[property="og:description"]').attr('content') ||
          $('.entry-content p, .post-content p, article p').first().text(),
      );
      const lateEpisodeWatchEntries = [...html.matchAll(/https:\/\/vidaraa\.cc\/e\/[A-Za-z0-9_-]+/gi)].map((match) => {
        const before = html.slice(0, Number(match.index || 0));
        const episodeMarkers = [...before.matchAll(/EPiSODE\s*(\d+)/gi)];
        const number = Number(episodeMarkers.at(-1)?.[1] || 0);
        return {
          number,
          url: String(match[0] || ''),
          title: `Episode ${number}`,
        };
      }).filter((entry) => entry.number > 0 && entry.url);
      const episodeWatchEntries = dedupe(
        [...extractEpisodeWatchEntries(html), ...lateEpisodeWatchEntries],
        (entry) => `${entry.number}:${entry.url}`,
      );
      const bonusLinkEntries = $('a').toArray().flatMap((anchor) => {
        const label = cleanText($(anchor).text());
        const href = absoluteUrl(String($(anchor).attr('href') || ''), pageUrl);
        const number = Number(label.match(/BONUS\s*EP(?:ISODE)?\s*(\d+)/i)?.[1] || 0);
        if (!number || !href || !isGateUrl(href) || !/bonus\s*ep|ep\s*\d+.*bonus/i.test(label)) return [];
        return [{ number, url: href, title: `Bonus EP ${number}` }];
      });
      const bonusEpisodeWatchEntries = dedupe(
        [...extractBonusEpisodeWatchEntries(html), ...bonusLinkEntries],
        (item) => `${item.number}:${item.url}`,
      );
      const episodes: Array<{
        id: string;
        title: string;
        number: number;
        url: string;
        isBonus: boolean;
        seasonNameOverride?: string;
        categoryOverride?: string;
      }> =
        episodeWatchEntries.length
          ? episodeWatchEntries.map((entry) => ({
              id: mediaIdFromUrl(entry.url),
              title: entry.title,
              number: entry.number,
              url: entry.url,
              isBonus: false,
            }))
          : extractEpisodes($, pageUrl).map((episode) => ({ ...episode, isBonus: false }));
      const bonusEpisodes: Array<{
        id: string;
        title: string;
        number: number;
        url: string;
        isBonus: boolean;
        seasonNameOverride?: string;
        categoryOverride?: string;
      }> = bonusEpisodeWatchEntries.map((entry) => ({
        id: mediaIdFromUrl(entry.url),
        title: entry.title,
        number: entry.number,
        url: entry.url,
        isBonus: true,
      }));
      const specialOverride = HDSTREAM_SPECIAL_BONUS_OVERRIDES[mediaIdFromUrl(pageUrl)];
      if (specialOverride) {
        const tokenIndex = episodes.findIndex((episode) => {
          const tokenCheck = `${episode?.id || ''} ${episode?.url || ''}`;
          return tokenCheck.includes(specialOverride.token);
        });
        if (tokenIndex >= 0) {
          const [specialEpisode] = episodes.splice(tokenIndex, 1);
          if (specialEpisode) {
            bonusEpisodes.push({
              id: specialEpisode.id,
              title: specialOverride.label,
              number: specialEpisode.number,
              url: specialEpisode.url,
              isBonus: true,
              seasonNameOverride: specialOverride.seasonName,
              categoryOverride: specialOverride.category,
            });
          }
        }
        if (specialOverride.youtubeToken) {
          const youtubeIndex = episodes.findIndex((episode) =>
            `${episode?.id || ''} ${episode?.url || ''}`.includes(specialOverride.youtubeToken as string),
          );
          if (youtubeIndex >= 0) {
            const [youtubeEpisode] = episodes.splice(youtubeIndex, 1);
            if (youtubeEpisode) {
              bonusEpisodes.push({
                id: youtubeEpisode.id,
                title: specialOverride.youtubeLabel || `YouTube Exclusive: Episode ${youtubeEpisode.number}`,
                number: youtubeEpisode.number,
                url: youtubeEpisode.url,
                isBonus: true,
                seasonNameOverride: 'YouTube Exclusive',
                categoryOverride: 'youtube-exclusive',
              });
            }
          }
        }
      }
      const watchLinks = extractWatchLinks($, pageUrl, html);
      // Download gateways commonly precede the actual players in the page.
      // Use a direct streaming player for the movie episode, keeping every
      // alternative in servers and leaving numbered TV episodes untouched.
      const movieWatchLink = watchLinks.find((href) => /^https:\/\/play4u\.org\//i.test(href))
        || watchLinks.find((href) => /^https:\/\/vidaraa\.cc\/e\//i.test(href))
        || watchLinks.find((href) => /^https:\/\/(?:hdstream4u|morencius)\.com\/file\//i.test(href))
        || watchLinks.find((href) => /^https:\/\/(?:[^/]+\.)?hubstream\.[^/]+\/#/i.test(href))
        || watchLinks[0] || pageUrl;
      const servers = watchLinks.map((href) => ({
        name: /hubstream|watchhd|hdstream4u\.com\/file|morencius\.com\/file/i.test(href) ? 'Watch Online' : 'HDHub4u',
        url: href,
        fileCode: href.split('/').pop() || '',
      }));

      // HDHub can expose the same file twice: once as a numbered episode and
      // once as Bonus EP 1. Keep the numbered-season row authoritative so a
      // normal TMDB episode can never resolve through the bonus duplicate.
      const numberedEpisodeIds = new Set(
        episodes.map((episode) => String(episode?.id || '').trim().toLowerCase()).filter(Boolean),
      );
      const uniqueBonusEpisodes = bonusEpisodes.filter((episode) =>
        !numberedEpisodeIds.has(String(episode?.id || '').trim().toLowerCase()),
      );

      if (episodes.some((e) => /hubstream\.art\/#[A-Za-z0-9_-]+$/.test(e.url) || /morencius\.com\/file\/[A-Za-z0-9_-]+$/.test(e.url))) {
        const betterFromPage: string[] = [];
        if (betterFromPage.length) {
          let hdIdx = 0;
          for (const ep of episodes) {
            if ((/hubstream\.art\/#[A-Za-z0-9_-]+$/.test(ep.url) || /morencius\.com\/file\/[A-Za-z0-9_-]+$/.test(ep.url)) && betterFromPage[hdIdx]) {
              ep.url = betterFromPage[hdIdx];
              ep.id = mediaIdFromUrl(ep.url);
              hdIdx++;
            }
          }
        }
      }

      const result = {
        id: mediaIdFromUrl(pageUrl),
        title,
        url: pageUrl,
        image,
        description,
        type:
          String(tmdbInfo?.media_type || '').toLowerCase() === 'tv' ||
          /season|episodes?|series|web[\s-]*series/i.test(rawTitle) ||
          episodes.length > 1
            ? 'tv'
            : 'movie',
        releaseDate: String(tmdbInfo?.release_date || tmdbInfo?.first_air_date || extractYear(rawTitle) || ''),
        servers,
        episodes: episodes.length || uniqueBonusEpisodes.length
          ? [...episodes, ...uniqueBonusEpisodes].map((episode) => ({
              episodeId: episode.id,
              title: episode.title,
              episodeNumber: episode.number,
              seasonNumber: episode.isBonus ? 0 : extractSeasonNumber(rawTitle || pageUrl),
              bonusSeasonNumber: episode.isBonus ? extractSeasonNumber(rawTitle || pageUrl) : undefined,
              seasonName: episode.isBonus ? episode.seasonNameOverride || 'Bonus' : `Season ${extractSeasonNumber(rawTitle || pageUrl)}`,
              category: episode.isBonus ? episode.categoryOverride || 'bonus' : 'season',
              url: episode.url,
            }))
          : [
              {
                episodeId: mediaIdFromUrl(movieWatchLink),
                title: title || 'Movie',
                episodeNumber: 1,
                seasonNumber: 0,
                url: movieWatchLink,
              },
            ],
        tmdbId: originalId,
        sourceTitle: rawTitle,
      };

      cache.set(cacheKey, result, 10 * 60 * 1000);
      return result;
    } catch (error: any) {
      return { error: error.message };
    }
  }

  static async extractHdstream4uFileWithManifestPrefetch(
    startUrl: string,
    server: string,
  ): Promise<any | null> {
    let chromium: any;
    try {
      ({ chromium } = await import('playwright'));
    } catch {
      return null;
    }

    let browser: any;
    try {
      browser = await acquireSharedBrowser();
      if (!browser) return null;
      const context = await browser.newContext({
        extraHTTPHeaders: { Referer: BASE_URL },
        userAgent: USER_AGENT,
      });
      const page = await context.newPage();
      await page.route('**/*', (route: any) => {
        const type = route.request().resourceType?.() || '';
        const url = route.request().url() || '';
        if (['image', 'font', 'stylesheet'].includes(type) || url.includes('google-analytics') || url.includes('googletagmanager') || url.includes('doubleclick')) {
          route.abort().catch(() => {});
        } else {
          route.continue().catch(() => {});
        }
      });
      page.on('console', () => {});
      page.on('pageerror', () => {});
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => false });
        Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
        Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4] });

        (window as any).__watchhdDecodedPayloads = [];
        const OriginalTextDecoder = window.TextDecoder;
        const originalDecode = OriginalTextDecoder.prototype.decode;
        OriginalTextDecoder.prototype.decode = function (...args: any[]) {
          const out = originalDecode.apply(this, args as any);
          try {
            if (
              typeof out === 'string' &&
              (out.trim().startsWith('{') || out.includes('"source"') || out.includes('m3u8'))
            ) {
              const store = (window as any).__watchhdDecodedPayloads;
              if (Array.isArray(store) && store.length < 30) store.push(out);
            }
          } catch {
            // ignore
          }
          return out;
        };
      });

      page.on('response', async (response: any) => {
        try {
          const url = response.url();
          const contentType = String(response.headers()?.['content-type'] || '').toLowerCase();
          if (
            url.includes('.m3u8') &&
            (contentType.includes('mpegurl') || contentType.includes('vnd.apple.mpegurl') ||
             contentType.includes('octet-stream') || contentType.includes('text/') ||
             contentType.includes('unknown'))
          ) {
            const body = await response.text().catch(() => null);
            if (body && String(body).trim().startsWith('#EXTM3U')) {
              setCachedHlsManifest(url, String(body), contentType);
            }
          }
        } catch {
          // Best-effort
        }
      });

      await page.goto(startUrl, { waitUntil: 'commit', timeout: 8000 }).catch(() => undefined);

      // Extract decoded payload early, then actively fetch hubstream manifests
      // before token expiry (the v= timestamp rotates quickly).
      const decodedPayloads = await page
        .evaluate(() => (window as any).__watchhdDecodedPayloads || [])
        .catch(() => [] as string[]);

      let payload: any = [...decodedPayloads]
        .reverse()
        .map((value: string) => {
          try { return JSON.parse(value); } catch { return null; }
        })
        .find(Boolean) as any;

      if (payload && [payload.cf, payload.hlsVideoTiktok, payload.google, payload.source].some((v: any) => typeof v === 'string' && v.trim())) {
        const rawSources = [payload.cf, payload.hlsVideoTiktok, payload.google, payload.source]
          .filter((value: any) => typeof value === 'string' && value.trim())
          .map((value: string) => {
            const url = absoluteUrl(value, startUrl);
            return { url, quality: cleanQualityLabel(qualityFromUrl(url)), isM3U8: /\.m3u8(?:[?#]|$)/i.test(url) };
          })
          .filter((source: any) => isRawVideoUrl(source.url));

        // Immediately fetch hubstream manifests while the session is fresh.
        await Promise.all(rawSources.map(async (src) => {
          if (/hubstream\.(?:art|pw|cc|ink|foo|boo)/i.test(src.url) && src.isM3U8) {
            try {
              const body = await page.evaluate(
                async (url: string) => {
                  const controller = new AbortController();
                  const timer = setTimeout(() => controller.abort(), 4000);
                  try {
                    const r = await fetch(url, { signal: controller.signal, credentials: 'include', headers: { Referer: document.location.href } });
                    if (!r.ok) return null;
                    return await r.text();
                  } catch { return null; }
                  finally { clearTimeout(timer); }
                },
                src.url,
              ).catch(() => null);
              if (body && String(body).trim().startsWith('#EXTM3U')) {
                setCachedHlsManifest(src.url, String(body), 'application/vnd.apple.mpegurl');
              }
            } catch {}
          }
        }));
      }

      if (!payload) {
        for (let i = 0; i < 10; i++) {
          await page.evaluate(() => {
            const clickables = Array.from(
              document.querySelectorAll('button, a, div, [role="button"], #player-button, video'),
            ) as HTMLElement[];
            for (const el of clickables) { try { el.click(); } catch {} }
            const video = document.querySelector('video') as HTMLVideoElement | null;
            if (video) { video.muted = true; video.play().catch(() => undefined); }
          }).catch(() => undefined);
          await page.waitForTimeout(1000).catch(() => undefined);
        }
      }

      // Re-extract payload after click loop in case the page re-initializes.
      if (!payload) {
        const retryPayloads = await page
          .evaluate(() => (window as any).__watchhdDecodedPayloads || [])
          .catch(() => [] as string[]);
        payload = [...retryPayloads]
          .reverse()
          .map((value: string) => {
            try { return JSON.parse(value); } catch { return null; }
          })
          .find(Boolean) as any;
      }

      if (!payload) {
        await context.close().catch(() => undefined);
        return null;
      }

      const rawSources = [payload.cf, payload.hlsVideoTiktok, payload.google, payload.source]
        .filter((value: any) => typeof value === 'string' && value.trim())
        .map((value: string) => {
          const url = absoluteUrl(value, startUrl);
          return {
            url,
            quality: cleanQualityLabel(qualityFromUrl(url)),
            isM3U8: /\.m3u8(?:[?#]|$)/i.test(url),
          };
        })
        .filter((source: any) => isRawVideoUrl(source.url));

      if (!rawSources.length) {
        await context.close().catch(() => undefined);
        return null;
      }

      const subtitles = payload.tracks
        ? (Array.isArray(payload.tracks) ? payload.tracks : [])
            .filter((t: any) => {
              const trackUrl = absoluteUrl(t.file || t.url || '', startUrl);
              return /\.(vtt|srt|ass)/i.test(trackUrl) && !/\/thumbnail(?:s)?\.vtt/i.test(trackUrl);
            })
            .map((t: any) => ({
              url: absoluteUrl(t.file || t.url || '', startUrl).replace(/#.*$/, ''),
              lang: cleanTrackLabel(t.label || t.lang),
            }))
            .filter((t: any, i: number, arr: any[]) => arr.findIndex((x: any) => x.url === t.url) === i)
        : [];

      await context.close().catch(() => undefined);

      return {
        headers: {
          Referer: `${startUrl}#`,
          Origin: 'https://hdstream4u.com',
          'User-Agent': USER_AGENT,
        },
        sources: dedupe(rawSources, (s: any) => s.url).map((s: any) => ({
          url: s.url,
          quality: s.quality || 'auto',
          isM3U8: s.isM3U8 || /\.m3u8/i.test(s.url),
          server,
        })),
        subtitles: dedupe(subtitles, (t: any) => `${t.lang}:${t.url}`),
      };
    } catch {
      return null;
    } finally {
      releaseSharedBrowser();
    }
  }

  // Fast path: decode the morencius embed page's p.a.c.k.e.r script directly in
  // Node (no Playwright). Returns the acek-cdn stream (hls2) as primary, the
  // mindbodywellness mirror (hls3) as backup, and the morencius origin (hls4) as
  // last resort, plus any vtt subtitle tracks.
  static async extractMorenciusEmbedFast(
    fileCode: string,
    server: string,
    pageUrl = `https://morencius.com/embed/${fileCode}`,
  ): Promise<any | null> {
    if (!fileCode || !/^[A-Za-z0-9_-]+$/.test(fileCode)) return null;
    try {
      const html = await fetchText(
        pageUrl,
        'https://hdstream4u.com/',
        8000,
      );
      const links = decodeEmbedLinks(html);
      if (!links || (!links.hls2 && !links.hls3 && !links.hls4)) return null;

      const sources: Array<{ url: string; quality: string; isM3U8: boolean; server: string }> = [];
      const pushUrl = (url: string) => {
        const absolute = absoluteUrl(url, pageUrl);
        if (isRawVideoUrl(absolute)) {
          sources.push({
            url: absolute,
            quality: qualityFromUrl(absolute),
            isM3U8: /\.m3u8(?:[?#]|$)/i.test(absolute),
            server,
          });
        }
      };
      // hls2 (acek-cdn) is the reliable CDN with real .ts segments.
      // hls3 (mindbodywellness.space) is a backup text-manifest mirror.
      // hls4 (morencius origin) is the legacy stream that may be ad-only.
       // HDStream's file page also serves the packed player now. The acek CDN
       // (hls2) is normally the fastest usable path; hls4 is a slow legacy
       // origin and should only be a backup.
       if (links.hls2) pushUrl(links.hls2);
       if (links.hls3) pushUrl(links.hls3);
       if (links.hls4) pushUrl(links.hls4);
       const isHdstreamFile = new URL(pageUrl).hostname === 'hdstream4u.com';

      if (!sources.length) return null;

      const subtitles = links.subtitles
        .map((t) => ({
          url: absoluteUrl(t.url, pageUrl),
          lang: cleanTrackLabel(t.label),
        }))
        .filter((t) => /\.(vtt|srt|ass)/i.test(t.url))
        .filter((t: any, i: number, arr: any[]) => arr.findIndex((x: any) => x.url === t.url) === i);

      return {
        headers: {
          Referer: isHdstreamFile ? pageUrl : 'https://morencius.com/',
          'User-Agent': USER_AGENT,
        },
        sources: dedupe(sources, (s: any) => s.url).map((s: any) => ({
          url: s.url,
          quality: s.quality || 'auto',
          isM3U8: s.isM3U8 || /\.m3u8/i.test(s.url),
          server,
        })),
        subtitles,
      };
    } catch {
      return null;
    }
  }

  static normalizeSubtitleSources(result: any): any {
    if (!Array.isArray(result?.sources)) return result;
    const subtitles = [...(Array.isArray(result.subtitles) ? result.subtitles : [])];
    const sources = result.sources.filter((source: any) => {
      const url = String(source?.url || '');
      if (!/\.(?:vtt|srt|ass)(?:[?#]|$)/i.test(url)) return true;
      // Some HDStream decoded payloads put captions in a source field.
      // Never expose caption/thumbnail files as playable video sources.
      if (/thumbnail|storyboard|sprite/i.test(url) || source?.kind === 'thumbnails') return false;
      if (!subtitles.some((track: any) => track.url === url)) {
        const language = url.match(/[_\-.](eng?|hin?|hindi|english)\.(?:vtt|srt|ass)(?:[?#]|$)/i)?.[1] || '';
        subtitles.push({
          url,
          lang: source.lang || source.label || (/^(?:en|eng|english)$/i.test(language)
            ? 'English' : /^(?:hi|hin|hindi)$/i.test(language) ? 'Hindi' : 'Unknown'),
        });
      }
      return false;
    });
    return { ...result, sources, subtitles };
  }

  static async extractHubstreamFast(embedUrl: string): Promise<any | null> {
    try {
      const page = new URL(embedUrl);
      const id = page.hash.slice(1).split('&')[0];
      if (!/^hubstream\.(?:art|pw|cc|ink|foo|boo)$/i.test(page.hostname) || !/^[a-z0-9_-]+$/i.test(id)) return null;
      const api = new URL('/api/v1/video', page.origin);
      // Match the standalone player request (no embedding website).
      api.search = new URLSearchParams({ id, w: '1920', h: '1080', r: '' }).toString();
      const encrypted = (await fetchText(api.href, `${page.origin}/`, 4000)).trim();
      if (!/^(?:[a-f0-9]{32})+$/i.test(encrypted)) return null;
      // Public player v16.5.3 transport encoding, also decoded by its browser JS.
      const decipher = createDecipheriv('aes-128-cbc', Buffer.from('kiemtienmua911ca'), Buffer.from('1234567890oiuytr'));
      const payload = JSON.parse(Buffer.concat([decipher.update(Buffer.from(encrypted, 'hex')), decipher.final()]).toString('utf8'));
      const config = typeof payload.streamingConfig === 'string' ? JSON.parse(payload.streamingConfig) : payload.streamingConfig;
      const tiktok = config?.adjust?.Tiktok;
      if (!payload.hlsVideoTiktok || tiktok?.disabled) return null;
      const manifest = new URL(payload.hlsVideoTiktok, page.origin);
      if (manifest.origin !== page.origin || !manifest.pathname.startsWith('/hls/')) return null;
      if (tiktok?.domain) {
        if (!/^[a-z0-9.-]+$/i.test(tiktok.domain)) return null;
        manifest.pathname = `/hlsmod/${tiktok.domain}/${manifest.pathname.slice('/hls/'.length)}`;
      }
      for (const [key, value] of Object.entries(tiktok?.params || {})) {
        manifest.searchParams.set(key, String(value));
      }
      // Warm the master playlist without delaying source extraction. The
      // first player request can then use the shared HLS cache.
      void fetchText(manifest.href, `${page.origin}/`, 8000)
        .then(body => {
          if (body.trimStart().startsWith('#EXTM3U')) {
            setCachedHlsManifest(manifest.href, body, 'application/vnd.apple.mpegurl');
          }
        })
        .catch(() => undefined);
       // Return the signed manifest immediately. The player/proxy will fetch
       // and cache the playlist; blocking extraction here adds another CDN
       // round trip before playback can even begin.
      const subtitles = Object.entries(payload.subtitle || {}).flatMap(([lang, value]) => {
        if (typeof value !== 'string') return [];
        const url = absoluteUrl(value, page.origin).replace(/#.*$/, '');
        return /\.(?:vtt|srt|ass)(?:\?|$)/i.test(url) ? [{url, lang: cleanTrackLabel(lang)}] : [];
      });
      return { sources: [{url: manifest.href, quality: 'auto', isM3U8: true, isEmbed: false}], subtitles };
    } catch {
      // Unsupported config/API revisions retain the browser extraction path.
      return null;
    }
  }

  static async fetchSources(
    episodeId: string,
    server = 'hdstream4u',
    _strictServer = false,
    options: { mediaId?: string } = {},
  ): Promise<any> {
    return singleFlight(JSON.stringify(['watch', episodeId, server, _strictServer, options.mediaId]),
      () => this.fetchSourcesUnshared(episodeId, server, _strictServer, options));
  }

  static async extractWatchAlternatives(urls: string[], server: string): Promise<any | null> {
    // Vidaraa often returns a syntactically valid HLS URL whose first video
    // segment has an unsupported codec. HDStream/Morencius provides the same
    // title with browser-compatible mirrors, so do not select Vidaraa for the
    // HDHub4u provider's combined movie result.
    const preferredUrls = urls.filter((url) => !/^https:\/\/vidaraa\.cc\//i.test(url));
    const vidaraaSubtitlePromise = Promise.all(urls.filter((url) => /^https:\/\/vidaraa\.cc\/e\//i.test(url)).slice(0, 2).map(async (url) => {
      try {
        const parsed = new URL(url);
        const filecode = parsed.pathname.match(/^\/e\/([A-Za-z0-9_-]+)/i)?.[1];
        if (!filecode) return [];
        const response = await axios.post(`${parsed.origin}/api/stream`, { filecode, device: 'web', codecs: [] }, {
          ...requestConfig,
          timeout: 4000,
          headers: { ...requestConfig.headers, Referer: url, Origin: parsed.origin, 'Content-Type': 'application/json' },
        });
        return (Array.isArray(response.data?.subtitles) ? response.data.subtitles : [])
          .filter((track: any) => typeof track.file_path === 'string' && (track.type === 0 || track.type === '0'))
          .map((track: any) => ({ url: absoluteUrl(track.file_path, url), lang: cleanTrackLabel(track.language) }));
      } catch { return []; }
    })).then((groups) => groups.flat());
    const results = await Promise.all(preferredUrls.slice(0, 4).map(async (url) => {
      const started = Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          this.fetchSources(url, server),
          new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 10000); }),
        ]);
        if (!result?.sources?.length) return null;
        return { result, url, elapsed: Date.now() - started };
      } catch { return null; }
      finally { if (timer) clearTimeout(timer); }
    }));
    const ready = results.filter((row): row is NonNullable<typeof row> => !!row)
      .sort((a, b) => a.elapsed - b.elapsed);
    if (!ready.length) return null;
    const supplementalSubtitles = await vidaraaSubtitlePromise;
    return {
      ...ready[0].result,
      subtitles: dedupe([
        ...ready.flatMap(({ result }) => Array.isArray(result.subtitles) ? result.subtitles : []),
        ...supplementalSubtitles,
      ], (subtitle: any) => `${subtitle.lang}:${subtitle.url}`),
      sources: dedupe(ready.flatMap(({ result, url, elapsed }) => result.sources.map((source: any) => ({
        ...source,
        server: new URL(url, BASE_URL).hostname,
        referer: source.referer || result.headers?.Referer || url,
        origin: source.origin || result.headers?.Origin || '',
        cookieHeader: source.cookieHeader || result.headers?.Cookie || '',
        extractionTimeMs: elapsed,
      }))), (source: any) => source.url)
        .sort((a: any, b: any) => {
          const score = (source: any) => {
            const value = String(source?.url || '').toLowerCase();
            // The direct HDStream mirror consistently starts faster than the
            // acek CDN on cold playback. Prefer it so HLS does not wait on a
            // 15–40 second first-segment response from acek.
            return value.includes('hdstream4u.com') ? 100 : value.includes('acek-cdn.com') ? 80 : value.includes('morencius.com') ? 50 : 0;
          };
          return score(b) - score(a);
        }),
    };
  }

  private static async fetchSourcesUnshared(
    episodeId: string,
    server: string,
    _strictServer: boolean,
    options: { mediaId?: string },
  ): Promise<any> {
    const cacheKey = `fetchSources:${String(episodeId || '').trim()}|${server}|${String(
      options?.mediaId || '',
    ).trim()}`;
    const cachedResult = cache.get(cacheKey);
    if (cachedResult) {
      return cachedResult;
    }
    // HubStream tokens may already be dead on arrival. Probe before caching,
    // without repeating the entire extraction pipeline for a failed token.
    const result = await HdStream4uProvider.fetchSourcesUncached(
      episodeId,
      server,
      _strictServer,
      options,
    );
    const filteredResult = preferBrowserCompatibleCdn(filterStaleHubstreamSources(this.normalizeSubtitleSources(result)));
    if (/^https?:\/\/(?:[^.]+\.)*hubstream\.(?:art|pw|cc|ink|foo|boo)\/#/i.test(String(episodeId || ''))) {
      return filteredResult;
    }
    // Do not repeat a full Playwright extraction when a HubStream token is
    // dead. The browser/player can retry the returned source much faster than
    // making the API perform a second 10-15 second extraction.
    const verifiedResult = await verifyHubstreamSourcesLive(filteredResult);
    if (verifiedResult?.sources?.length) {
      cache.set(cacheKey, verifiedResult, 5 * 60 * 1000);
      return verifiedResult;
    }
    // Final fallback: even a "dead" hubstream source gives the player something
    // to attempt via its direct/API-proxy recovery before exhausting, which is
    // strictly better than serving zero sources. Never cache in this state.
    return Array.isArray(filteredResult?.sources) && filteredResult.sources.length
      ? filteredResult
      : (verifiedResult || result);
  }

  private static async fetchSourcesUncached(
    episodeId: string,
    server = 'hdstream4u',
    _strictServer = false,
    options: { mediaId?: string } = {},
  ): Promise<any> {
    try {
      const rawEpisodeId = String(episodeId || '').trim();
      let startUrl = mediaUrlFromId(rawEpisodeId || String(options.mediaId || '').trim());

      // Prefer the supplied file/embed code directly. Resolving the whole
      // movie page first also fetches slow Vidaraa/HubStream alternatives and
      // makes a valid HDStream/Morencius player wait for the slowest link.


      if (!startUrl) {
        return { error: 'episodeId is required' };
      }

      if (['play4u.org', 'playdrive.vip', 'vidaraa.cc'].includes(new URL(startUrl).hostname)) {
        return await extractStructuredPlayer(startUrl, server) || { sources: [], subtitles: [], error: 'Player did not return a valid HLS manifest' };
      }

      // HubStream hashes are independent IDs, not HDStream/Morencius file codes.
      // Inventing a Morencius URL after a failed extraction caused serial waits
      // and requests for nonexistent files (e.g. Carrie's six-character iosfpa).
      if (/^https?:\/\/(?:[^.]+\.)*hubstream\.(?:art|pw|cc|ink|foo|boo)\/#/i.test(startUrl)) {
        const fastPlayback = await this.extractHubstreamFast(startUrl);
        const playback = fastPlayback?.sources?.length
          ? fastPlayback
          : await extractPlaybackWithPlaywright(startUrl, BASE_URL, 12000);
        const orderedSources = [...playback.sources].sort((a: any, b: any) => {
          const score = (source: any) => /tiktokcdn\.com/i.test(String(source?.url || '')) ? 10 : 0;
          return score(b) - score(a);
        });
        return {
          headers: { Referer: startUrl, 'User-Agent': USER_AGENT,
            ...(playback.cookieHeader ? { Cookie: playback.cookieHeader } : {}) },
          sources: orderedSources.map((source: any) => ({ ...source, server })),
          subtitles: playback.subtitles || [],
        };
      }

      // HDHub pages often expose a separate "Watch Online" link that points
      // to the real HDStream file. Normalize that page URL before extraction.
      let hubLink = '';
      let hubPlaybackPromise: Promise<{ ok: boolean; hubLink: string; value: any } | null> | null = null;
      if (/https?:\/\/(?:new\d+\.)?hdhub4u\.[^/]+\//i.test(startUrl)) {
        try {
          const pageHtml = await fetchText(startUrl);
          const watchLinks = extractWatchLinks(cheerio.load(pageHtml), startUrl, pageHtml);
          // This branch resolves a movie page. Keep its independent watch
          // servers so playback can fail over, rather than discarding all but one.
          // Numbered TV episodes already enter through their exact watch URL.
          const alternatives = [...new Set(watchLinks.filter((url) =>
            /^https:\/\/(?:play4u\.org\/|vidaraa\.cc\/e\/|(?:hdstream4u|morencius)\.com\/(?:file|embed)\/|hubstream\.(?:art|pw|cc|ink|foo|boo)\/#)/i.test(url),
          ))];
          if (alternatives.length > 1 && !extractEpisodeWatchEntries(pageHtml).length) {
            const combined = await this.extractWatchAlternatives(alternatives, server);
            if (combined?.sources?.length) return combined;
          }
          const structuredLink = watchLinks.find((url) => /^https:\/\/(?:play4u\.org|vidaraa\.cc)\//i.test(url));
          if (structuredLink) {
            const playback = await extractStructuredPlayer(structuredLink, server);
            if (playback?.sources?.length) return playback;
          }
          const directLink = watchLinks.find((url) =>
            /(?:hdstream4u|morencius)\.com\/(?:file|embed)\/[A-Za-z0-9_-]+/i.test(url),
          );
          hubLink = watchLinks.find((url) =>
            /hubstream\.(?:art|pw|cc|ink|foo|boo)\/?#/i.test(url),
          ) || '';
          // Many pages expose BOTH an hdstream4u file link and a hubstream hash.
          // The hdstream4u/morencius Playwright extraction can hang indefinitely
          // for a given file code, while the hubstream hash link is generally
          // reliable. Fire the page's hubstream extraction in parallel with the
          // embed/file extraction below so its latency overlaps instead of
          // blocking the request; whichever yields sources first wins.
          if (hubLink) {
            hubPlaybackPromise = this.extractHubstreamFast(hubLink)
              .then((fast) => fast || extractPlaybackWithPlaywright(hubLink, BASE_URL, 20000))
              .then((value) =>
                value?.sources?.length
                  ? { ok: true, hubLink, value }
                  : { ok: false, hubLink, value: null },
              )
              .catch(() => ({ ok: false, hubLink, value: null }));
          }
          // HubStream hashes now resolve through the lightweight API path and
          // are typically ready before the legacy file/embed extractors. Use
          // that result immediately instead of waiting on their race.
          if (hubPlaybackPromise && hubLink) {
            const hubResult = await hubPlaybackPromise;
            if (hubResult?.value?.sources?.length) {
              return {
                headers: {
                  Referer: hubLink,
                  'User-Agent': USER_AGENT,
                  ...(hubResult.value.cookieHeader ? { Cookie: hubResult.value.cookieHeader } : {}),
                },
                sources: hubResult.value.sources.map((source: any) => ({ ...source, server })),
                subtitles: hubResult.value.subtitles || [],
              };
            }
          }
          if (directLink || hubLink) {
            startUrl = directLink || hubLink || startUrl;
          }
        } catch {
          // Continue with the original URL if page normalization fails.
        }
      }

      // Reuse the extraction already started for a page's HubStream-only link.
      if (/^https?:\/\/(?:[^.]+\.)*hubstream\.(?:art|pw|cc|ink|foo|boo)\/#/i.test(startUrl)) {
        const playback = (await hubPlaybackPromise)?.value;
        return {
          headers: { Referer: startUrl, 'User-Agent': USER_AGENT,
            ...(playback?.cookieHeader ? { Cookie: playback.cookieHeader } : {}) },
          sources: (playback?.sources || []).map((source: any) => ({ ...source, server })),
          subtitles: playback?.subtitles || [],
        };
      }

      // Extract the file code from any URL type (file, embed, etc.)
      const fileCodeMatch = /^https?:\/\/(?:[^.]+\.)?(?:hdstream4u\.com|morencius\.com)\/(?:file|embed)\/([A-Za-z0-9_-]+)/i.exec(startUrl);
      let fileCode = fileCodeMatch?.[1] || (/^[a-z0-9_-]{8,}$/i.test(rawEpisodeId) ? rawEpisodeId : '');

// Try the morencius.com embed page first — it reliably serves working
        // morencius.com/stream/ URLs instead of the broken hubstream URLs from
        // the decoded payload on the file page.
      if (fileCode) {
          // Fast path: the embed page's p.a.c.k.e.r payload is decoded in-process
          // (no Playwright). This typically yields the morencius stream in ~1s;
          // the Playwright race below is only a fallback when it fails.
          const fastFile = await this.extractMorenciusEmbedFast(
            fileCode, server, `https://hdstream4u.com/file/${fileCode}`,
          );
          const fastEmbed = fastFile?.sources?.length
            ? fastFile
            : await this.extractMorenciusEmbedFast(fileCode, server);
           if (fastEmbed?.sources?.length) {
             // Do not probe CDN manifests here. A slow acek response made the
             // API wait before returning sources, even though the player can
             // immediately try the next mirror. Keep all mirrors and let the
             // player fail over on an actual manifest failure.
             return fastEmbed;
           }
          const embedUrl = `https://morencius.com/embed/${fileCode}`;
          const playbackPromise = extractPlaybackWithPlaywright(embedUrl, BASE_URL, 15000)
            .then((value) => value?.sources?.length ? { kind: 'embed', value } : Promise.reject(new Error('No embed sources')));
          const filePromise = this.extractHdstream4uFileWithManifestPrefetch(`https://hdstream4u.com/file/${fileCode}`, server)
            .then((value) => value?.sources?.length ? { kind: 'file', value } : Promise.reject(new Error('No file sources')));
          // Prefer the hdstream4u file and morencius embed extractions only;
          // hubstream is excluded here (it is slow/blocked from datacenter IPs)
          // and is used solely as a last-resort fallback later in this function.
          // Hard cap so a hung extraction (e.g. an unresponsive file/embed page)
          // can never stall this request indefinitely.
          const firstSource = await Promise.race([
            Promise.any([filePromise, playbackPromise]).catch(() => null),
             new Promise<void>((resolve) => setTimeout(() => resolve(), 10000)),
          ]);
        const hubResult = firstSource?.kind === 'hub' ? (firstSource.value as any) : null;
        if (hubResult?.sources?.length && firstSource) {
          return {
            headers: {
              Referer: (firstSource as any)?.hubLink as string,
              ...(hubResult.cookieHeader ? { Cookie: hubResult.cookieHeader } : {}),
              'User-Agent': USER_AGENT,
            },
            sources: hubResult.sources.map((s: any) => ({
              url: s.url,
              quality: s.quality || 'auto',
              isM3U8: s.isM3U8 || /\.m3u8/i.test(s.url),
              server,
            })),
            subtitles: hubResult.subtitles || [],
          };
        }
        const playback = firstSource?.kind === 'embed' ? firstSource.value as any : null;
        const hdResult = firstSource?.kind === 'file' ? firstSource.value as any : null;
        if (playback?.sources?.length) {
          // The embed path can return a stale/broken stream even when the
          // matching HubStream hash is still playable. Try that server too
          // instead of treating the first extracted source as authoritative.
          const playbackNeedsHubFallback = playback.sources.some((s: any) =>
            /(?:morencius\.com|tiktokcdn\.com|hdstream4u\.com)/i.test(String(s?.url || '')),
          );
          // The embed source is normally already playable (morencius stream
          // URLs carry long-lived signed tokens). Verify it directly before
          // spending 20s on a fresh Playwright extraction against hubstream,
          // which usually fails and falls back to the same source anyway.
          if (playbackNeedsHubFallback && fileCode) {
            const embedSource = playback.sources.find(
              (s: any) => !/tiktokcdn\.com/i.test(String(s?.url || '')),
            );
            const embedHealthy = embedSource
              ? await verifySourcePlayable(
                  String(embedSource.url),
                  'https://morencius.com/',
                )
              : false;
            if (!embedHealthy) {
              try {
                const hubUrl = `https://hubstream.art/#${fileCode}`;
                const hubPlayback = await extractPlaybackWithPlaywright(hubUrl, BASE_URL, 20000);
                if (hubPlayback?.sources?.length) {
                  return {
                    headers: {
                      Referer: hubUrl,
                      ...(hubPlayback.cookieHeader ? { Cookie: hubPlayback.cookieHeader } : {}),
                      'User-Agent': USER_AGENT,
                    },
                    sources: hubPlayback.sources.map((s: any) => ({
                      url: s.url,
                      quality: s.quality || 'auto',
                      isM3U8: s.isM3U8 || /\.m3u8/i.test(s.url),
                      server,
                    })),
                    subtitles: hubPlayback.subtitles || [],
                  };
                }
              } catch {
                // Keep the original embed source as the final fallback.
              }
            }
          }
          return {
            headers: { Referer: 'https://morencius.com/', 'User-Agent': USER_AGENT },
            sources: playback.sources.map((s: any) => ({
              url: s.url,
              quality: s.quality || 'auto',
              isM3U8: s.isM3U8 || /\.m3u8/i.test(s.url),
              server,
            })),
            subtitles: playback.subtitles || [],
          };
        }
        if (hdResult?.sources?.length) {
          // If all sources are from TikTok CDN (unreliable tokens), try hubstream.art as fallback
          const allTiktok = hdResult.sources.every(
            (s: any) => /tiktokcdn\.com/i.test(s.url),
          );
          if (allTiktok && fileCode) {
            const hubUrl = `https://hubstream.art/#${fileCode}`;
             const hubPlayback = await extractPlaybackWithPlaywright(hubUrl, BASE_URL, 20000);
             if (hubPlayback?.sources?.length) {
              return {
                headers: {
                  Referer: hubUrl,
                  'User-Agent': USER_AGENT,
                },
                sources: hubPlayback.sources.map((s: any) => ({
                  url: s.url,
                  quality: s.quality || 'auto',
                  isM3U8: s.isM3U8 || /\.m3u8/i.test(s.url),
                  server,
                })),
                subtitles: hubPlayback.subtitles || [],
              };
            }
          }
          return hdResult;
        }
      }

      // If the page carried a HubStream hash but the embed/file paths above did
      // not produce sources, honor the (already-running) hubstream extraction
      // once it completes — this is the last-resort source family for these pages.
      const hubFallbackPromise = hubPlaybackPromise;
      if (hubFallbackPromise) {
        const hub = await hubFallbackPromise;
        if (hub?.ok && hub.value?.sources?.length) {
          return {
            headers: {
              Referer: hub.hubLink,
              ...(hub.value.cookieHeader ? { Cookie: hub.value.cookieHeader } : {}),
              'User-Agent': USER_AGENT,
            },
            sources: hub.value.sources.map((s: any) => ({
              url: s.url,
              quality: s.quality || 'auto',
              isM3U8: s.isM3U8 || /\.m3u8/i.test(s.url),
              server,
            })),
            subtitles: hub.value.subtitles || [],
          };
        }
      }


      // Fast path for direct hdstream embed identifiers (old hdstream4u.com/embed/ fallback).
      if (!/^https?:\/\//i.test(rawEpisodeId) && /^[a-z0-9_-]{8,}$/i.test(rawEpisodeId)) {
        const embedUrl = `https://hdstream4u.com/embed/${rawEpisodeId}`;
         const playback = await extractPlaybackWithPlaywright(embedUrl, BASE_URL, 15000);
         if (playback?.sources?.length) {
          return {
            headers: { Referer: 'https://hdstream4u.com/', 'User-Agent': USER_AGENT },
            sources: playback.sources.map((s: any) => ({
              url: s.url,
              quality: s.quality || 'auto',
              isM3U8: s.isM3U8 || /\.m3u8/i.test(s.url),
              server,
            })),
            subtitles: playback.subtitles || [],
          };
        }
      }

      if (/^https?:\/\/(?:[^.]+\.)?tpead\.net\/(?:v|e)\//i.test(startUrl)) {
        const tpeadPlayback = await resolveTpeadPlayback(startUrl, BASE_URL);
         if (tpeadPlayback?.sources?.length) {
          return {
            headers: {
              Referer: startUrl,
              'User-Agent': USER_AGENT,
            },
            sources: tpeadPlayback.sources.map((s) => ({ ...s, server })),
            subtitles: tpeadPlayback.subtitles,
          };
        }
      }

      // Fast path for hubstream.art hash URLs - Playwright required since
      // the video identifier is in the URL fragment (#xxxxx) and the page
      // relies on JavaScript to read it and load the video.
      if (/^https?:\/\/(?:[^.]+\.)*hubstream\.(?:art|pw|cc|ink|foo|boo)\/?#/i.test(rawEpisodeId) || /^https?:\/\/(?:[^.]+\.)*hubstream\.(?:art|pw|cc|ink|foo|boo)\/#/i.test(startUrl)) {
         const hubPlayback = await extractPlaybackWithPlaywright(startUrl, BASE_URL, 20000);
         if (hubPlayback?.sources?.length) {
          return {
            headers: {
              Referer: startUrl,
              ...(hubPlayback.cookieHeader ? { Cookie: hubPlayback.cookieHeader } : {}),
              'User-Agent': USER_AGENT,
            },
            sources: hubPlayback.sources.map((s: any) => ({
              url: s.url,
              quality: s.quality || 'auto',
              isM3U8: s.isM3U8 || /\.m3u8/i.test(s.url),
              server,
            })),
            subtitles: hubPlayback.subtitles || [],
          };
        }
      }

      const resolved = await resolveToPlayer(
        startUrl,
        options.mediaId ? mediaUrlFromId(String(options.mediaId || '').trim()) : startUrl,
      );

      if (isRawVideoUrl(resolved.playerUrl)) {
        return {
          headers: {
            ...(resolved.origin ? { Origin: resolved.origin } : {}),
            Referer: resolved.referer,
            'User-Agent': USER_AGENT,
          },
          sources: [
            {
              url: resolved.playerUrl,
              quality: qualityFromUrl(resolved.playerUrl),
              isM3U8: /\.m3u8(?:[?#]|$)/i.test(resolved.playerUrl),
              server,
            },
          ],
          subtitles: [],
        };
      }

      if (/watchhd\.upns\.live/i.test(resolved.playerUrl)) {
        const watchhdPlayback = await extractWatchhdSourcesWithPlaywright(
          resolved.playerUrl,
          resolved.referer,
        );
        if (watchhdPlayback.sources.length) {
          return {
            headers: {
              ...(resolved.origin ? { Origin: resolved.origin } : {}),
              Referer: resolved.referer,
              'User-Agent': USER_AGENT,
            },
            sources: watchhdPlayback.sources.map((s) => ({ ...s, server })),
            subtitles: watchhdPlayback.subtitles,
          };
        }
      }

      if (/tpead\.net\/(?:v|e)\//i.test(resolved.playerUrl)) {
        const tpeadPlayback = await resolveTpeadPlayback(resolved.playerUrl, resolved.referer);
        if (tpeadPlayback.sources.length) {
          return {
            headers: {
              ...(resolved.origin ? { Origin: resolved.origin } : {}),
              Referer: resolved.playerUrl,
              'User-Agent': USER_AGENT,
            },
            sources: tpeadPlayback.sources.map((s) => ({ ...s, server })),
            subtitles: tpeadPlayback.subtitles,
          };
        }
      }

      // hubstream.art uses hash fragments (#xxxx) to identify video content.
      // Static HTML extraction cannot read these, so use Playwright directly.
      if (/hubstream\.(?:art|pw|cc|ink|foo|boo)/i.test(resolved.playerUrl)) {
        const hubPlayback = await extractPlaybackWithPlaywright(
          resolved.playerUrl,
          resolved.referer,
           15000,
        );
        if (hubPlayback.sources.length) {
          return {
            headers: {
              ...(resolved.origin ? { Origin: resolved.origin } : {}),
              Referer: resolved.playerUrl,
              ...(hubPlayback.cookieHeader ? { Cookie: hubPlayback.cookieHeader } : {}),
              'User-Agent': USER_AGENT,
            },
            sources: hubPlayback.sources.map((s: any) => ({
              url: s.url,
              quality: s.quality || 'auto',
              isM3U8: s.isM3U8 || /\.m3u8/i.test(s.url),
              server,
            })),
            subtitles: hubPlayback.subtitles || [],
          };
        }
      }

      const playerHtml = resolved.html ?? await fetchText(resolved.playerUrl, resolved.referer);
      const parsed = {
        sources: extractStreams(playerHtml, resolved.playerUrl),
        subtitles: extractSubtitles(playerHtml, resolved.playerUrl),
        headers: extractHeaders(playerHtml, resolved.playerUrl),
      };

      if (parsed.sources.length && !parsed.subtitles.length) {
        try {
          const playbackSubtitles = await extractPlaybackWithPlaywright(
            resolved.playerUrl,
            resolved.referer,
           15000,
          );
          if (playbackSubtitles.subtitles.length) {
            parsed.subtitles = dedupe(
              [
                ...parsed.subtitles,
                ...playbackSubtitles.subtitles.map((track: any) => ({
                  url: absoluteUrl(String(track?.url || ''), resolved.playerUrl),
                  lang: cleanTrackLabel(String(track?.lang || track?.label || 'English')),
                })),
              ].filter((track) => track.url),
              (track) => `${track.lang}:${track.url}`,
            );
          }
        } catch {
          // Subtitle fallback is best-effort and should not block stream playback.
        }
      }

      if (!parsed.sources.length) {
        const gatePlayback = await resolveGateWithPlaywright(resolved.playerUrl, resolved.referer, 15000);
        if (gatePlayback.sources?.length) {
          return {
            headers: {
              ...(resolved.origin ? { Origin: resolved.origin } : {}),
              Referer: resolved.playerUrl,
              'User-Agent': USER_AGENT,
            },
            sources: gatePlayback.sources.map((s: any) => ({ ...s, server })),
            subtitles: [],
          };
        }

        if (gatePlayback.playerUrl) {
          if (/watchhd\.upns\.live/i.test(gatePlayback.playerUrl)) {
            const watchhdPlayback = await extractWatchhdSourcesWithPlaywright(
              gatePlayback.playerUrl,
              resolved.playerUrl,
            );
            if (watchhdPlayback.sources.length) {
              return {
                headers: {
                  ...(resolved.origin ? { Origin: resolved.origin } : {}),
                  Referer: gatePlayback.playerUrl,
                  'User-Agent': USER_AGENT,
                },
                sources: watchhdPlayback.sources.map((s) => ({ ...s, server })),
                subtitles: watchhdPlayback.subtitles,
              };
            }
          }

          if (/callistanise\.com/i.test(gatePlayback.playerUrl)) {
            const finalPlayback = await extractPlaybackWithPlaywright(
              gatePlayback.playerUrl,
              resolved.playerUrl,
             15000,
            );
            if (finalPlayback.sources.length) {
              return {
                headers: {
                  ...(resolved.origin ? { Origin: resolved.origin } : {}),
                  Referer: gatePlayback.playerUrl,
                  'User-Agent': USER_AGENT,
                },
                sources: finalPlayback.sources.map((s: any) => ({
                  url: s.url,
                  quality: s.quality || 'auto',
                  isM3U8: s.isM3U8 || /\.m3u8/i.test(s.url),
                  server,
                })),
                subtitles: finalPlayback.subtitles || [],
              };
            }
          }

          const finalGatePlayback = await resolveGateWithPlaywright(
            gatePlayback.playerUrl,
            resolved.playerUrl,
            15000,
          );
          if (finalGatePlayback.sources?.length) {
            return {
              headers: {
                ...(resolved.origin ? { Origin: resolved.origin } : {}),
                Referer: gatePlayback.playerUrl,
                'User-Agent': USER_AGENT,
              },
              sources: finalGatePlayback.sources.map((s: any) => ({ ...s, server })),
              subtitles: [],
            };
          }

          const finalPlayback = await extractPlaybackWithPlaywright(
            gatePlayback.playerUrl,
            resolved.playerUrl,
            15000,
          );
          if (finalPlayback.sources.length) {
            return {
              headers: {
                ...(resolved.origin ? { Origin: resolved.origin } : {}),
                Referer: gatePlayback.playerUrl,
                'User-Agent': USER_AGENT,
              },
              sources: finalPlayback.sources.map((s: any) => ({
                url: s.url,
                quality: s.quality || 'auto',
                isM3U8: s.isM3U8 || /\.m3u8/i.test(s.url),
                server,
              })),
              subtitles: finalPlayback.subtitles || [],
            };
          }
        }

        const playback = await extractPlaybackWithPlaywright(
          resolved.playerUrl,
          resolved.referer,
          15000,
        );
        if (playback.sources.length) {
          return {
            headers: {
              ...(resolved.origin ? { Origin: resolved.origin } : {}),
              Referer: resolved.playerUrl,
              'User-Agent': USER_AGENT,
            },
            sources: playback.sources.map((s: any) => ({
              url: s.url,
              quality: s.quality || 'auto',
              isM3U8: s.isM3U8 || /\.m3u8/i.test(s.url),
              server,
            })),
            subtitles: playback.subtitles || [],
          };
        }
        throw new Error('HDHub4U: no raw playable streams found');
      }

      return {
        headers: {
          ...parsed.headers,
          ...(resolved.origin ? { Origin: resolved.origin } : {}),
          Referer: resolved.playerUrl,
          'User-Agent': USER_AGENT,
        },
        sources: parsed.sources.map((s) => ({ ...s, server })),
        subtitles: parsed.subtitles,
      };
    } catch (error: any) {
      return { error: error.message };
    }
  }
}
