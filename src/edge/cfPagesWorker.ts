import { INITIAL_LIVE_STREAMS, INITIAL_VIDEOS } from '../data/mediaCatalog';
import { DEFAULT_FIREBASE_CONFIG } from '../lib/firebase';
import { containsBlockedProfanity } from '../utils/profanityFilter';
import type {
  ChatRole,
  LiveChatMessage,
  LiveChatModerator,
  LiveChatProfile,
  LiveChatReplyRef,
} from '../types/liveChat';
import { AppView, VideoItem } from '../types/media';
import { buildPageMetadata, renderMetaTagsHtml } from '../utils/seoMetadata';

interface CfAssetsBinding {
  fetch: (request: Request | string) => Promise<Response>;
}

interface WorkerEnv {
  ASSETS: CfAssetsBinding;
  SHARE_LINK_SECRET?: string;
  EDGE_PROXY_URL?: string;
  VITE_EDGE_PROXY_URL?: string;
  EDGE_PROXY_FALLBACK_URL?: string;
  VITE_EDGE_PROXY_FALLBACK_URL?: string;
  EDGE_PROXY_FALLBACK?: string;
  VITE_EDGE_PROXY_FALLBACK?: string;
  EDGE_PROXY_URL_2?: string;
  VITE_EDGE_PROXY_URL_2?: string;
  EDGE_PROXY_URL_3?: string;
  VITE_EDGE_PROXY_URL_3?: string;
  EDGE_PROXY_CAM1_URL?: string;
  VITE_EDGE_PROXY_CAM1_URL?: string;
  EDGE_PROXY_CAM2_URL?: string;
  VITE_EDGE_PROXY_CAM2_URL?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_GROUP_ID?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  LIVE_CHAT_ADMIN_CODE?: string;
  FIREBASE_DATABASE_URL?: string;
  VITE_FIREBASE_DATABASE_URL?: string;
  FIREBASE_PROJECT_ID?: string;
  FIREBASE_WEB_API_KEY?: string;
  VITE_FIREBASE_PROJECT_ID?: string;
  VITE_FIREBASE_API_KEY?: string;
  STREAM_HLS_2_CHANNEL?: string;
  LIVE_STREAM_M3U8_URL?: string;
  STREAM_M3U8_URL?: string;
  M3U8_URL?: string;
  LIVE_M3U8_URL?: string;
  STREAM_HLS_URL?: string;
  STREAM_HLS_1_URL?: string;
  PBB_EXTRA_M3U8_URL?: string;
  X_AUTH_TOKEN?: string;
  X_CT0?: string;
}

const DEFAULT_SHARE_KEY_SEED = 'collabextra:share:default-key:v1';
const FALLBACK_SHARE_PEPPER = 'cx-share-fallback-v1-9c4f2b8a';

function findCatalogVideo(id: string): VideoItem | null {
  return (
    INITIAL_VIDEOS.find((v) => v.id === id) ??
    INITIAL_LIVE_STREAMS.find((s) => s.id === id) ??
    null
  );
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(str: string): Uint8Array {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function sha256Bytes(input: Uint8Array | string): Promise<Uint8Array> {
  const data = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const buf = new Uint8Array(data).buffer;
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return new Uint8Array(digest);
}

async function hmacSha256(keyBytes: Uint8Array, dataBytes: Uint8Array): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    new Uint8Array(keyBytes).buffer,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, new Uint8Array(dataBytes).buffer);
  return new Uint8Array(sig);
}

async function fetchWithCfTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs = 7000
): Promise<Response> {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    globalThis.clearTimeout(timer);
  }
}

async function resolveFallbackC1Token(
  s: string,
  auth: string
): Promise<{ video: VideoItem; startSeconds?: number } | null> {
  if (!s.startsWith('c1.') || !/^c1\.[A-Za-z0-9_-]{16,180}$/.test(s)) return null;
  try {
    const expectedAuth = toBase64Url(
      await sha256Bytes(`${FALLBACK_SHARE_PEPPER}|${s}`)
    ).slice(0, 24);
    if (expectedAuth !== auth) return null;

    const raw = fromBase64Url(s.slice(3));
    if (raw.length < 12) return null;
    const nonce = raw.subarray(0, 8);
    const masked = raw.subarray(8);
    const pepperBytes = new TextEncoder().encode(FALLBACK_SHARE_PEPPER);
    const combined = new Uint8Array(pepperBytes.length + nonce.length);
    combined.set(pepperBytes, 0);
    combined.set(nonce, pepperBytes.length);
    const keystream = await sha256Bytes(combined);

    const plainBytes = new Uint8Array(masked.length);
    for (let i = 0; i < masked.length; i += 1) {
      plainBytes[i] = masked[i] ^ keystream[i % keystream.length];
    }
    const parts = new TextDecoder().decode(plainBytes).split('|');
    if (parts.length !== 4) return null;

    const [videoId, pageCode, tsStr] = parts;
    const video = findCatalogVideo(videoId);
    if (!video || pageCode !== (video.isLive ? 'l' : 'v')) return null;

    const ts = tsStr === '0' ? 0 : Number.parseInt(tsStr, 10);
    return {
      video,
      startSeconds: !video.isLive && Number.isSafeInteger(ts) && ts > 0 ? ts : undefined,
    };
  } catch {
    return null;
  }
}

async function resolveServerTokenLocally(
  s: string,
  auth: string,
  secretSeed: string,
  siteOrigin?: string
): Promise<{ video: VideoItem; startSeconds?: number; thumbnailUrl?: string } | null> {
  if (!/^[A-Za-z0-9_-]{16,180}$/.test(s) || !/^[A-Za-z0-9_-]{16,64}$/.test(auth)) {
    return null;
  }
  try {
    const secretBuf = await sha256Bytes(secretSeed);
    const expectedAuth = toBase64Url(
      await hmacSha256(secretBuf, new TextEncoder().encode(`collabextra:share:v1|${s}`))
    ).slice(0, 24);
    if (expectedAuth !== auth) return null;

    const raw = fromBase64Url(s);
    if (raw.length < 15 || raw[0] !== 0x01) return null;
    const nonce = raw.subarray(1, 11);
    const masked = raw.subarray(11);

    const out = new Uint8Array(masked.length);
    let offset = 0;
    let counter = 0;
    while (offset < masked.length) {
      const msg = new Uint8Array(nonce.length + 1);
      msg.set(nonce, 0);
      msg[nonce.length] = counter & 0xff;
      const block = await hmacSha256(secretBuf, msg);
      const chunkLen = Math.min(block.length, masked.length - offset);
      for (let i = 0; i < chunkLen; i += 1) {
        out[offset + i] = masked[offset + i] ^ block[i];
      }
      offset += chunkLen;
      counter += 1;
    }

    const parts = new TextDecoder().decode(out).split('|');
    if (parts.length !== 4 && parts.length !== 5) return null;
    const [videoId, pageCode, tsStr, , rawThumbId] = parts;
    const video = findCatalogVideo(videoId);
    if (!video || pageCode !== (video.isLive ? 'l' : 'v')) return null;

    const ts = tsStr === '0' ? 0 : Number.parseInt(tsStr, 10);
    const thumbnailUrl =
      video.isLive &&
      siteOrigin &&
      typeof rawThumbId === 'string' &&
      /^[a-f0-9]{12,32}$/.test(rawThumbId)
        ? `${siteOrigin}/api/live-thumbnails/s/${rawThumbId}.jpg`
        : undefined;
    return {
      video,
      startSeconds: !video.isLive && Number.isSafeInteger(ts) && ts > 0 ? ts : undefined,
      thumbnailUrl,
    };
  } catch {
    return null;
  }
}

declare const __BUILD_EDGE_PROXY_URL__: string | undefined;
declare const __BUILD_EDGE_PROXY_URLS__: string | undefined;

function getWorkerEdgeProxyBases(env: WorkerEnv): string[] {
  const buildProxy =
    typeof __BUILD_EDGE_PROXY_URL__ === 'string' ? __BUILD_EDGE_PROXY_URL__ : '';
  const buildProxies =
    typeof __BUILD_EDGE_PROXY_URLS__ === 'string' ? __BUILD_EDGE_PROXY_URLS__ : '';

  const rawSources = [
    env.EDGE_PROXY_URL,
    env.VITE_EDGE_PROXY_URL,
    env.EDGE_PROXY_FALLBACK_URL,
    env.VITE_EDGE_PROXY_FALLBACK_URL,
    env.EDGE_PROXY_FALLBACK,
    env.VITE_EDGE_PROXY_FALLBACK,
    env.EDGE_PROXY_URL_2,
    env.VITE_EDGE_PROXY_URL_2,
    env.EDGE_PROXY_URL_3,
    env.VITE_EDGE_PROXY_URL_3,
    env.EDGE_PROXY_CAM1_URL,
    env.VITE_EDGE_PROXY_CAM1_URL,
    env.EDGE_PROXY_CAM2_URL,
    env.VITE_EDGE_PROXY_CAM2_URL,
    buildProxy,
    buildProxies,
  ];

  const bases: string[] = [];
  const seen = new Set<string>();
  for (const src of rawSources) {
    if (!src) continue;
    for (const part of src.split(/[\s,;]+/)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
        const cleanPath = parsed.pathname.replace(/\/+$/, '');
        const normalized = `${parsed.origin}${cleanPath}`;
        if (!seen.has(normalized)) {
          seen.add(normalized);
          bases.push(normalized);
        }
      } catch {
        // Ignore invalid URL entry
      }
    }
  }
  return bases;
}

async function resolveViaEdgeProxy(
  s: string,
  auth: string,
  env: WorkerEnv,
  siteOrigin: string
): Promise<{ video: VideoItem; startSeconds?: number; thumbnailUrl?: string } | null> {
  const bases = getWorkerEdgeProxyBases(env);
  let fallback: { video: VideoItem; startSeconds?: number; thumbnailUrl?: string } | null = null;

  for (const base of bases) {
    try {
      const res = await fetch(
        `${base}/api/share-links/resolve?s=${encodeURIComponent(s)}&auth=${encodeURIComponent(auth)}`,
        { method: 'GET', signal: AbortSignal.timeout(2500) }
      );
      if (!res.ok) continue;
      const data = (await res.json()) as {
        ok?: unknown;
        videoId?: unknown;
        timestampSeconds?: unknown;
        thumbnailUrl?: unknown;
        thumbnailId?: unknown;
        hasSnapshot?: unknown;
        stored?: unknown;
      };
      if (data.ok === true && typeof data.videoId === 'string') {
        const video = findCatalogVideo(data.videoId);
        if (!video) return null;
        const ts =
          typeof data.timestampSeconds === 'number' && Number.isFinite(data.timestampSeconds)
            ? Math.floor(data.timestampSeconds)
            : undefined;
        const rawThumb =
          video.isLive && typeof data.thumbnailUrl === 'string' && data.thumbnailUrl.trim()
            ? data.thumbnailUrl.trim()
            : '';
        const snapId =
          video.isLive &&
          typeof data.thumbnailId === 'string' &&
          /^[a-f0-9]{12,32}$/.test(data.thumbnailId)
            ? data.thumbnailId
            : '';
        const thumbnailUrl = rawThumb
          ? rawThumb.startsWith('/')
            ? `${siteOrigin}${rawThumb}`
            : rawThumb
          : snapId
            ? `${siteOrigin}/api/live-thumbnails/s/${snapId}.jpg`
            : undefined;
        const result = { video, startSeconds: ts && ts > 0 ? ts : undefined, thumbnailUrl };
        const hasExactSnapshot =
          data.hasSnapshot === true ||
          Boolean(thumbnailUrl && thumbnailUrl.includes('/api/live-thumbnails/s/') && data.hasSnapshot !== false);
        if (!video.isLive || hasExactSnapshot || (data.stored === true && Boolean(thumbnailUrl))) {
          return result;
        }
        if (!fallback || (!fallback.thumbnailUrl && Boolean(thumbnailUrl))) {
          fallback = result;
        }
      }
    } catch {
      // Try next edge proxy
    }
  }
  return fallback;
}

async function fetchEdgeLiveThumbnails(
  env: WorkerEnv,
  siteOrigin: string
): Promise<Record<string, string>> {
  const bases = getWorkerEdgeProxyBases(env);
  if (bases.length === 0) return {};

  const out: Record<string, string> = {};
  const newestUpdatedAt: Record<string, number> = {};

  const settled = await Promise.allSettled(
    bases.map(async (base) => {
      const res = await fetch(`${base}/api/live-thumbnails`, {
        method: 'GET',
        signal: AbortSignal.timeout(2000),
      });
      if (!res.ok) return null;
      return (await res.json()) as {
        thumbnails?: Record<string, { url?: unknown; updatedAt?: unknown } | string>;
      };
    })
  );

  for (const item of settled) {
    if (item.status !== 'fulfilled' || !item.value?.thumbnails) continue;
    for (const [streamId, entry] of Object.entries(item.value.thumbnails)) {
      const rawUrl =
        typeof entry === 'string'
          ? entry
          : entry && typeof entry === 'object' && typeof entry.url === 'string'
            ? entry.url
            : '';
      if (!rawUrl) continue;
      const updatedAt =
        entry && typeof entry === 'object' && typeof entry.updatedAt === 'number'
          ? entry.updatedAt
          : 0;
      if (!out[streamId] || updatedAt > (newestUpdatedAt[streamId] ?? -1)) {
        out[streamId] = rawUrl.startsWith('/') ? `${siteOrigin}${rawUrl}` : rawUrl;
        newestUpdatedAt[streamId] = updatedAt;
      }
    }
  }
  return out;
}

async function proxyShareOrThumbApi(
  request: Request,
  url: URL,
  env: WorkerEnv
): Promise<Response | null> {
  const isShareApi =
    url.pathname === '/api/share-links' || url.pathname === '/api/share-links/resolve';
  const isLiveThumbApi =
    url.pathname === '/api/live-thumbnails' || url.pathname.startsWith('/api/live-thumbnails/');
  const isLiveChatApi = url.pathname.startsWith('/api/live-chat');
  const isViewersApi =
    url.pathname === '/api/viewers' || url.pathname === '/api/viewers/heartbeat';

  if (!isShareApi && !isLiveThumbApi && !isLiveChatApi && !isViewersApi) {
    return null;
  }

  // Always handle live chat natively in Cloudflare Worker + Firebase RTDB so it never splits across external stream proxies
  if (isLiveChatApi) {
    return null;
  }

  const bases = getWorkerEdgeProxyBases(env);
  if (bases.length === 0) {
    return null;
  }

  const method = request.method.toUpperCase();
  const bodyBuf =
    method !== 'GET' && method !== 'HEAD' ? await request.arrayBuffer() : undefined;

  for (const base of bases) {
    try {
      const targetUrl = `${base}${url.pathname}${url.search}`;
      const headers = new Headers();
      const reqContentType = request.headers.get('content-type');
      if (reqContentType) headers.set('content-type', reqContentType);
      const reqOrigin = request.headers.get('origin');
      if (reqOrigin) headers.set('origin', reqOrigin);
      const reqAuth = request.headers.get('authorization');
      if (reqAuth) headers.set('authorization', reqAuth);

      const upstreamRes = await fetch(targetUrl, {
        method,
        headers,
        body: bodyBuf,
        signal: AbortSignal.timeout(7000),
      });

      if (
        upstreamRes.status >= 500 ||
        ((isLiveChatApi || isLiveThumbApi || isShareApi) && upstreamRes.status === 404)
      ) {
        continue;
      }

      const respHeaders = new Headers(upstreamRes.headers);
      respHeaders.delete('content-encoding');
      respHeaders.delete('content-length');
      return new Response(upstreamRes.body, {
        status: upstreamRes.status,
        headers: respHeaders,
      });
    } catch {
      // Try next edge proxy
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Cloudflare Worker Native Live Chat, Telegram & Viewer Counter Handlers
// ---------------------------------------------------------------------------

const cfMessagesByStream = new Map<string, LiveChatMessage[]>();
let cfModerators: LiveChatModerator[] = [];
const cfViewers = new Map<string, { streamId: string; lastSeen: number }>();
let cfRtdbViewerDisabledUntil = 0;
const cfRateLimit = new Map<string, number>();

function getValidWorkerStreamIds(): Set<string> {
  return new Set(INITIAL_LIVE_STREAMS.filter((s) => Boolean(s.isLive)).map((s) => s.id));
}

function sanitizeCfName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 24);
}

function sanitizeCfText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '')
    .replace(/\r?\n+/g, ' ')
    .trim()
    .slice(0, 300);
}

function escapeTelegramHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function jsonResp(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

async function constantTimeSha256Equal(a: string, b: string): Promise<boolean> {
  const ha = await sha256Bytes(a);
  const hb = await sha256Bytes(b);
  if (ha.length !== hb.length) return false;
  let diff = 0;
  for (let i = 0; i < ha.length; i += 1) {
    diff |= ha[i] ^ hb[i];
  }
  return diff === 0;
}

async function getCfAdminSigningKey(env: WorkerEnv): Promise<Uint8Array> {
  const adminCode = (env.LIVE_CHAT_ADMIN_CODE || '').trim();
  const shareSecret = (env.SHARE_LINK_SECRET || '').trim();
  return sha256Bytes(`collabextra:cf-admin:v1|${adminCode}|${shareSecret}`);
}

async function signCfAdminToken(displayName: string, env: WorkerEnv): Promise<string> {
  const exp = Date.now() + 4 * 60 * 60 * 1000;
  const payload = toBase64Url(
    new TextEncoder().encode(JSON.stringify({ role: 'admin', name: displayName, exp }))
  );
  const key = await getCfAdminSigningKey(env);
  const sig = toBase64Url(await hmacSha256(key, new TextEncoder().encode(payload)));
  return `${payload}.${sig}`;
}

async function verifyCfAdminToken(
  authHeader: string | null,
  env: WorkerEnv
): Promise<{ valid: boolean; displayName: string }> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return { valid: false, displayName: '' };
  }
  const token = authHeader.slice(7).trim();
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return { valid: false, displayName: '' };
  const payload = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  const key = await getCfAdminSigningKey(env);
  const expectedSig = toBase64Url(await hmacSha256(key, new TextEncoder().encode(payload)));
  if (!(await constantTimeSha256Equal(sig, expectedSig))) {
    return { valid: false, displayName: '' };
  }
  try {
    const parsed = JSON.parse(new TextDecoder().decode(fromBase64Url(payload))) as {
      role?: string;
      name?: string;
      exp?: number;
    };
    if (parsed.role !== 'admin' || typeof parsed.exp !== 'number' || Date.now() > parsed.exp) {
      return { valid: false, displayName: '' };
    }
    return { valid: true, displayName: sanitizeCfName(parsed.name) || 'Admin' };
  } catch {
    return { valid: false, displayName: '' };
  }
}

function getCfFirebaseDatabaseUrl(env: WorkerEnv): string {
  return (
    env.FIREBASE_DATABASE_URL ||
    env.VITE_FIREBASE_DATABASE_URL ||
    DEFAULT_FIREBASE_CONFIG.databaseURL
  )
    .trim()
    .replace(/\/+$/, '');
}

function toCfRtdbKey(rawKey: string): string {
  return encodeURIComponent(rawKey).replace(/\./g, '%2E');
}

function isPersonalCfModViewerId(viewerId: unknown): viewerId is string {
  if (typeof viewerId !== 'string') return false;
  const trimmed = viewerId.trim();
  return (
    Boolean(trimmed) &&
    trimmed !== 'anon' &&
    trimmed !== 'admin' &&
    trimmed !== 'telegram-group' &&
    !trimmed.startsWith('tg:')
  );
}

function compareCfChatMessages(a: LiveChatMessage, b: LiveChatMessage): number {
  return a.createdAt - b.createdAt || a.id.localeCompare(b.id);
}

function parseRtdbMessageRecord(
  msgKey: string,
  streamId: string,
  m: Partial<LiveChatMessage> | null | undefined
): LiveChatMessage | null {
  if (!m || typeof m.text !== 'string' || typeof m.senderName !== 'string') {
    return null;
  }
  const replyTo =
    m.replyTo && typeof m.replyTo === 'object' && m.replyTo.messageId
      ? {
          messageId: String(m.replyTo.messageId),
          senderName: String(m.replyTo.senderName || 'User'),
          text: String(m.replyTo.text || ''),
        }
      : undefined;
  return {
    id: typeof m.id === 'string' && m.id ? m.id : msgKey,
    streamId: typeof m.streamId === 'string' && m.streamId ? m.streamId : streamId,
    viewerId: typeof m.viewerId === 'string' ? m.viewerId : 'anon',
    senderName: m.senderName,
    role: (m.role as ChatRole) || 'viewer',
    text: m.text,
    ...(typeof m.telegramMessageId === 'number' ? { telegramMessageId: m.telegramMessageId } : {}),
    ...(replyTo ? { replyTo } : {}),
    createdAt: typeof m.createdAt === 'number' ? m.createdAt : 0,
  };
}

const CF_MAX_MESSAGES_PER_STREAM = 60;

async function fetchCfMessages(streamId: string, env: WorkerEnv): Promise<LiveChatMessage[]> {
  const dbUrl = getCfFirebaseDatabaseUrl(env);
  if (dbUrl) {
    try {
      const encodedStream = encodeURIComponent(streamId);
      const [deletedRes, res] = await Promise.all([
        fetch(`${dbUrl}/live_chats/${encodedStream}/deleted.json`, {
          signal: AbortSignal.timeout(3500),
        }).catch(() => null),
        fetch(`${dbUrl}/live_chats/${encodedStream}/messages.json`, {
          signal: AbortSignal.timeout(3500),
        }),
      ]);
      const deletedSet = new Set<string>();
      if (deletedRes && deletedRes.ok) {
        const rawDel = (await deletedRes.json()) as Record<string, unknown> | null;
        if (rawDel && typeof rawDel === 'object') {
          for (const [delKey, val] of Object.entries(rawDel)) {
            if (val) deletedSet.add(decodeURIComponent(delKey));
          }
        }
      }
      if (res.ok) {
        const raw = (await res.json()) as Record<string, Partial<LiveChatMessage>> | null;
        const out: LiveChatMessage[] = [];
        if (raw && typeof raw === 'object') {
          for (const [msgKey, entry] of Object.entries(raw)) {
            const parsed = parseRtdbMessageRecord(msgKey, streamId, entry);
            if (parsed && !deletedSet.has(parsed.id) && !deletedSet.has(msgKey)) {
              out.push(parsed);
            }
          }
          out.sort(compareCfChatMessages);
          if (out.length > CF_MAX_MESSAGES_PER_STREAM) {
            const pruned = out.splice(0, out.length - CF_MAX_MESSAGES_PER_STREAM);
            for (const old of pruned) {
              void fetch(
                `${dbUrl}/live_chats/${encodedStream}/messages/${toCfRtdbKey(old.id)}.json`,
                { method: 'DELETE', signal: AbortSignal.timeout(3000) }
              ).catch(() => {});
            }
          }
        }
        cfMessagesByStream.set(streamId, out);
        return out;
      }
    } catch {
      // Fall back to isolate cache
    }
  }
  return [...(cfMessagesByStream.get(streamId) || [])]
    .sort(compareCfChatMessages)
    .slice(-CF_MAX_MESSAGES_PER_STREAM);
}

async function persistCfMessage(msg: LiveChatMessage, env: WorkerEnv): Promise<void> {
  const arr = cfMessagesByStream.get(msg.streamId) || [];
  const lastOther = [...arr].reverse().find((m) => m.id !== msg.id) || null;
  const prevMsgId = lastOther ? lastOther.id : '';
  const lastTs = arr.length > 0 ? arr[arr.length - 1].createdAt : 0;
  if (msg.createdAt <= lastTs) {
    msg.createdAt = lastTs + 1;
  }
  if (!arr.some((m) => m.id === msg.id)) {
    arr.push(msg);
  }
  arr.sort(compareCfChatMessages);
  const prunedIds: string[] = [];
  while (arr.length > CF_MAX_MESSAGES_PER_STREAM) {
    const removed = arr.shift();
    if (removed?.id) prunedIds.push(removed.id);
  }
  cfMessagesByStream.set(msg.streamId, arr);

  const dbUrl = getCfFirebaseDatabaseUrl(env);
  if (!dbUrl) return;

  const encodedStream = encodeURIComponent(msg.streamId);
  const record: Record<string, unknown> = {
    id: msg.id,
    streamId: msg.streamId,
    viewerId: msg.viewerId,
    senderName: msg.senderName,
    role: msg.role,
    text: msg.text,
    createdAt: msg.createdAt,
  };
  if (msg.telegramMessageId !== undefined) {
    record.telegramMessageId = msg.telegramMessageId;
  }
  if (msg.replyTo) {
    record.replyTo = {
      messageId: msg.replyTo.messageId,
      senderName: msg.replyTo.senderName,
      text: msg.replyTo.text,
    };
  }

  const msgUrl = `${dbUrl}/live_chats/${encodedStream}/messages/${toCfRtdbKey(msg.id)}.json`;
  const metaUrl = `${dbUrl}/live_chats/${encodedStream}/meta.json`;
  const putMessage = async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const res = await fetch(msgUrl, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(record),
          signal: AbortSignal.timeout(3500),
        });
        if (res.ok) return;
      } catch {
        // Retry once on transient RTDB error
      }
    }
  };

  await Promise.all([
    putMessage().then(() =>
      fetch(metaUrl, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          seq: msg.createdAt,
          lastId: msg.id,
          prevId: prevMsgId,
          last: record,
        }),
        signal: AbortSignal.timeout(3500),
      }).catch(() => {})
    ),
    ...prunedIds.map((oldId) =>
      fetch(
        `${dbUrl}/live_chats/${encodedStream}/messages/${toCfRtdbKey(oldId)}.json`,
        {
          method: 'DELETE',
          signal: AbortSignal.timeout(3000),
        }
      ).catch(() => {})
    ),
  ]);
}

async function deleteCfMessageStore(
  streamId: string,
  messageId: string,
  env: WorkerEnv
): Promise<LiveChatMessage | null> {
  const arr = cfMessagesByStream.get(streamId) || [];
  const idx = arr.findIndex((m) => m.id === messageId);
  let target = idx !== -1 ? arr[idx] : null;
  if (idx !== -1) {
    arr.splice(idx, 1);
  }

  const dbUrl = getCfFirebaseDatabaseUrl(env);
  if (dbUrl) {
    try {
      const encodedStream = encodeURIComponent(streamId);
      const safeKey = toCfRtdbKey(messageId);
      const docUrl = `${dbUrl}/live_chats/${encodedStream}/messages/${safeKey}.json`;
      const tombstoneUrl = `${dbUrl}/live_chats/${encodedStream}/deleted/${safeKey}.json`;
      const metaUrl = `${dbUrl}/live_chats/${encodedStream}/meta.json`;
      if (!target) {
        const getRes = await fetch(docUrl, { signal: AbortSignal.timeout(2500) });
        if (getRes.ok) {
          const entry = (await getRes.json()) as Partial<LiveChatMessage> | null;
          target = parseRtdbMessageRecord(messageId, streamId, entry);
        }
      }
      const delNow = Date.now();
      await Promise.all([
        fetch(tombstoneUrl, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: 'true',
          signal: AbortSignal.timeout(3000),
        }),
        fetch(docUrl, { method: 'DELETE', signal: AbortSignal.timeout(3000) }),
        fetch(metaUrl, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            seq: delNow,
            delAt: delNow,
            delId: messageId,
          }),
          signal: AbortSignal.timeout(3000),
        }).catch(() => {}),
      ]);
    } catch {
      // Ignore RTDB delete failure
    }
  }
  return target;
}

async function fetchCfModerators(env: WorkerEnv): Promise<LiveChatModerator[]> {
  const dbUrl = getCfFirebaseDatabaseUrl(env);
  if (dbUrl) {
    try {
      const res = await fetch(`${dbUrl}/live_chat_moderators.json`, {
        signal: AbortSignal.timeout(3000),
      });
      if (res.ok) {
        const raw = (await res.json()) as Record<string, Partial<LiveChatModerator>> | null;
        const out: LiveChatModerator[] = [];
        if (raw && typeof raw === 'object') {
          for (const [docKey, d] of Object.entries(raw)) {
            if (!d || typeof d.name !== 'string') continue;
            out.push({
              key: typeof d.key === 'string' && d.key ? d.key : decodeURIComponent(docKey),
              name: d.name,
              ...(typeof d.viewerId === 'string' && d.viewerId ? { viewerId: d.viewerId } : {}),
              addedAt: typeof d.addedAt === 'number' ? d.addedAt : Date.now(),
              addedBy: typeof d.addedBy === 'string' ? d.addedBy : 'Admin',
            });
          }
        }
        cfModerators = out;
        return out;
      }
    } catch {
      // Fall back to isolate list
    }
  }
  return cfModerators;
}

async function upsertCfModerator(mod: LiveChatModerator, env: WorkerEnv): Promise<void> {
  const existingIdx = cfModerators.findIndex((m) => m.key === mod.key);
  if (existingIdx >= 0) cfModerators[existingIdx] = mod;
  else cfModerators.push(mod);

  const dbUrl = getCfFirebaseDatabaseUrl(env);
  if (!dbUrl) return;
  try {
    const record: Record<string, unknown> = {
      key: mod.key,
      name: mod.name,
      addedAt: mod.addedAt,
      addedBy: mod.addedBy,
    };
    if (mod.viewerId) record.viewerId = mod.viewerId;
    await fetch(`${dbUrl}/live_chat_moderators/${toCfRtdbKey(mod.key)}.json`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(record),
      signal: AbortSignal.timeout(3000),
    });
  } catch {
    // Ignore RTDB error
  }
}

async function deleteCfModerator(key: string, env: WorkerEnv): Promise<void> {
  cfModerators = cfModerators.filter((m) => m.key !== key);
  const dbUrl = getCfFirebaseDatabaseUrl(env);
  if (!dbUrl) return;
  try {
    await fetch(`${dbUrl}/live_chat_moderators/${toCfRtdbKey(key)}.json`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(3000),
    });
  } catch {
    // Ignore RTDB error
  }
}

const cfProfilesByViewerId = new Map<string, LiveChatProfile>();

function parseCfRequestCookies(cookieHeader: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    try {
      const k = decodeURIComponent(part.slice(0, eq).trim());
      const v = decodeURIComponent(part.slice(eq + 1).trim());
      if (k && v) out[k] = v;
    } catch {
      // Ignore malformed cookie
    }
  }
  return out;
}

function buildCfProfileHeaders(requestUrl: URL, profile: LiveChatProfile): Headers {
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  const isHttps = requestUrl.protocol === 'https:';
  const serialized = encodeURIComponent(JSON.stringify(profile));
  const encodedVid = encodeURIComponent(profile.viewerId);
  const attrs = isHttps
    ? 'Path=/; Max-Age=31536000; SameSite=None; Secure'
    : 'Path=/; Max-Age=31536000; SameSite=Lax';
  headers.append('set-cookie', `collabextra_live_chat_profile=${serialized}; ${attrs}`);
  headers.append('set-cookie', `collabextra_live_viewer_id=${encodedVid}; ${attrs}`);
  if (isHttps) {
    headers.append(
      'set-cookie',
      `collabextra_live_chat_profile_p=${serialized}; Path=/; Max-Age=31536000; SameSite=None; Secure; Partitioned`
    );
    headers.append(
      'set-cookie',
      `collabextra_live_viewer_id_p=${encodedVid}; Path=/; Max-Age=31536000; SameSite=None; Secure; Partitioned`
    );
  }
  return headers;
}

async function fetchCfProfile(viewerId: string, env: WorkerEnv): Promise<LiveChatProfile | null> {
  const cached = cfProfilesByViewerId.get(viewerId);
  if (cached) return cached;
  const dbUrl = getCfFirebaseDatabaseUrl(env);
  if (!dbUrl) return null;
  try {
    const res = await fetch(`${dbUrl}/live_chat_profiles/${toCfRtdbKey(viewerId)}.json`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    const raw = (await res.json()) as Partial<LiveChatProfile> | null;
    const cleanName = sanitizeCfName(raw?.name);
    if (!cleanName) return null;
    const profile: LiveChatProfile = {
      viewerId,
      name: cleanName,
      locked: true,
      savedAt: typeof raw?.savedAt === 'number' ? raw.savedAt : Date.now(),
    };
    cfProfilesByViewerId.set(viewerId, profile);
    return profile;
  } catch {
    return null;
  }
}

async function saveCfProfile(profile: LiveChatProfile, env: WorkerEnv): Promise<void> {
  cfProfilesByViewerId.set(profile.viewerId, profile);
  const dbUrl = getCfFirebaseDatabaseUrl(env);
  if (!dbUrl) return;
  try {
    await fetch(`${dbUrl}/live_chat_profiles/${toCfRtdbKey(profile.viewerId)}.json`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(profile),
      signal: AbortSignal.timeout(3000),
    });
  } catch {
    // Ignore RTDB write failure
  }
}

let cfMigratedTelegramGroupId: string | null = null;

function resolveCfTelegramGroupId(env: WorkerEnv): string {
  return cfMigratedTelegramGroupId || (env.TELEGRAM_GROUP_ID || '').trim();
}

async function sendTelegramGroupMessage(
  msg: LiveChatMessage,
  env: WorkerEnv,
  replyToTelegramMessageId?: number
): Promise<number | undefined> {
  const token = (env.TELEGRAM_BOT_TOKEN || '').trim();
  let groupId = resolveCfTelegramGroupId(env);
  if (!token || !groupId) return undefined;

  const streamTitle =
    INITIAL_LIVE_STREAMS.find((s) => s.id === msg.streamId)?.title || 'Live Stream';
  const badge = msg.role === 'admin' ? ' [ADMIN]' : msg.role === 'moderator' ? ' [MOD]' : '';
  const replyLine = msg.replyTo
    ? `<i>Replying to ${escapeTelegramHtml(msg.replyTo.senderName)}: "${escapeTelegramHtml(msg.replyTo.text.slice(0, 60))}"</i>\n`
    : '';
  const bodyText =
    `<b>[${escapeTelegramHtml(streamTitle)}] ${escapeTelegramHtml(msg.senderName)}${badge}</b>\n` +
    replyLine +
    escapeTelegramHtml(msg.text);

  const sendOnce = async (
    targetChatId: string,
    replyMsgId?: number
  ): Promise<{
    ok?: boolean;
    result?: { message_id?: number };
    parameters?: { migrate_to_chat_id?: number | string };
  } | null> => {
    try {
      const payload: Record<string, unknown> = {
        chat_id: targetChatId,
        text: bodyText,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      };
      if (typeof replyMsgId === 'number' && replyMsgId > 0) {
        payload.reply_to_message_id = replyMsgId;
      }
      const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(4500),
      });
      return (await res.json().catch(() => null)) as {
        ok?: boolean;
        result?: { message_id?: number };
        parameters?: { migrate_to_chat_id?: number | string };
      } | null;
    } catch {
      return null;
    }
  };

  let data = await sendOnce(groupId, replyToTelegramMessageId);
  if (data && !data.ok && data.parameters?.migrate_to_chat_id !== undefined) {
    cfMigratedTelegramGroupId = String(data.parameters.migrate_to_chat_id);
    groupId = cfMigratedTelegramGroupId;
    data = await sendOnce(groupId, replyToTelegramMessageId);
  }
  if (data && !data.ok && typeof replyToTelegramMessageId === 'number') {
    data = await sendOnce(groupId, undefined);
  }
  return data?.ok ? data.result?.message_id : undefined;
}

async function deleteTelegramGroupMessage(telegramMessageId: number | undefined, env: WorkerEnv): Promise<void> {
  const token = (env.TELEGRAM_BOT_TOKEN || '').trim();
  const groupId = resolveCfTelegramGroupId(env);
  if (!token || !groupId || !telegramMessageId) return;
  try {
    await fetch(`https://api.telegram.org/bot${token}/deleteMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: groupId, message_id: telegramMessageId }),
      signal: AbortSignal.timeout(3500),
    });
  } catch {
    // Ignore Telegram delete error
  }
}

function computeCfViewerCounts(): Record<string, number> {
  const now = Date.now();
  const counts: Record<string, number> = {};
  for (const id of getValidWorkerStreamIds()) {
    counts[id] = 0;
  }
  for (const [vid, info] of cfViewers.entries()) {
    if (now - info.lastSeen > 120_000) {
      cfViewers.delete(vid);
    } else if (counts[info.streamId] !== undefined) {
      counts[info.streamId] += 1;
    }
  }
  return counts;
}

interface CfDynamicHlsCacheEntry {
  masterText: string;
  fetchedAtMs: number;
  refreshAtMs: number;
  isOffline: boolean;
  isEventPlayback: boolean;
  livestreamId: number | null;
  isStillLive: boolean;
  liveCheckAtMs: number;
  liveCheckPromise: Promise<boolean> | null;
  refreshPromise: Promise<{
    ok: boolean;
    offline: boolean;
    status: number;
    masterText: string;
    isEventPlayback: boolean;
  }> | null;
}

const cfDynamicHlsCache = new Map<string, CfDynamicHlsCacheEntry>();
const CF_STREAM_SESSION_TTL_MS = 10 * 60_000;
const CF_STREAM_KEY_FALLBACK = 'collabextra:cf-stream:v1:7a9e3b2c';

function parseCfJwtTokenExpMs(urlStr: string): number {
  try {
    const parsed = new URL(urlStr);
    const tok = parsed.searchParams.get('token') || '';
    const parts = tok.split('.');
    if (parts.length >= 2) {
      const payloadText = new TextDecoder().decode(fromBase64Url(parts[1]));
      const payload = JSON.parse(payloadText) as { exp?: unknown };
      if (typeof payload.exp === 'number' && Number.isFinite(payload.exp) && payload.exp > 1_000_000_000) {
        return payload.exp * 1000;
      }
    }
  } catch {
    // Ignore malformed token
  }
  return Date.now() + 5 * 60_000;
}

const SYNC_UTF8_ENCODER = new TextEncoder();
const SYNC_UTF8_DECODER = new TextDecoder();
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
const SHA256_W = new Uint32Array(64);

function syncSha256Bytes(input: Uint8Array | string): Uint8Array {
  const src = typeof input === 'string' ? SYNC_UTF8_ENCODER.encode(input) : input;
  const len = src.length;
  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;
  const paddedLen = ((len + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(paddedLen);
  buf.set(src, 0);
  buf[len] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(paddedLen - 8, bitLenHi, false);
  dv.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i += 1) {
      SHA256_W[i] = dv.getUint32(off + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = SHA256_W[i - 15];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const w2 = SHA256_W[i - 2];
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      SHA256_W[i] = (SHA256_W[i - 16] + s0 + SHA256_W[i - 7] + s1) | 0;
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
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + SHA256_W[i]) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) | 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) | 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) | 0;
    }

    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
    h5 = (h5 + f) | 0;
    h6 = (h6 + g) | 0;
    h7 = (h7 + h) | 0;
  }

  const out = new Uint8Array(32);
  const outDv = new DataView(out.buffer);
  outDv.setUint32(0, h0, false);
  outDv.setUint32(4, h1, false);
  outDv.setUint32(8, h2, false);
  outDv.setUint32(12, h3, false);
  outDv.setUint32(16, h4, false);
  outDv.setUint32(20, h5, false);
  outDv.setUint32(24, h6, false);
  outDv.setUint32(28, h7, false);
  return out;
}

function syncHmacSha256(keyBytes: Uint8Array, data: Uint8Array | string): Uint8Array {
  const k = keyBytes.length > 64 ? syncSha256Bytes(keyBytes) : keyBytes;
  const ipad = new Uint8Array(64);
  const opad = new Uint8Array(64);
  for (let i = 0; i < 64; i += 1) {
    const kb = i < k.length ? k[i] : 0;
    ipad[i] = kb ^ 0x36;
    opad[i] = kb ^ 0x5c;
  }
  const msg = typeof data === 'string' ? SYNC_UTF8_ENCODER.encode(data) : data;
  const innerBuf = new Uint8Array(64 + msg.length);
  innerBuf.set(ipad, 0);
  innerBuf.set(msg, 64);
  const innerHash = syncSha256Bytes(innerBuf);

  const outerBuf = new Uint8Array(64 + 32);
  outerBuf.set(opad, 0);
  outerBuf.set(innerHash, 64);
  return syncSha256Bytes(outerBuf);
}

function constantTimeStringEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

const cfSignKeyCache = new Map<string, Uint8Array>();

function getCfStreamSignKeySync(env: WorkerEnv): Uint8Array {
  const secretSeed =
    (env.SHARE_LINK_SECRET || '').trim() || `${CF_STREAM_KEY_FALLBACK}:${DEFAULT_SHARE_KEY_SEED}`;
  let key = cfSignKeyCache.get(secretSeed);
  if (!key) {
    key = syncSha256Bytes(secretSeed);
    cfSignKeyCache.set(secretSeed, key);
  }
  return key;
}

function signCfStreamTokenSync(
  sid: string,
  kind: 'hls' | 'dash',
  resourceKey: string,
  exp: number,
  env: WorkerEnv,
  precomputedKey?: Uint8Array
): string {
  const keyBytes = precomputedKey ?? getCfStreamSignKeySync(env);
  const sigBytes = syncHmacSha256(keyBytes, `${sid}|${kind}|${resourceKey}|${exp}`);
  return toBase64Url(sigBytes).slice(0, 22);
}

function sealCfUrlTokenSync(rawUrl: string, sid: string, env: WorkerEnv): string {
  const secretSeed =
    (env.SHARE_LINK_SECRET || '').trim() || `${CF_STREAM_KEY_FALLBACK}:${DEFAULT_SHARE_KEY_SEED}`;
  const keyBytes = syncSha256Bytes(`cx-url-seal:v1|${secretSeed}|${sid}`);
  const nonce = crypto.getRandomValues(new Uint8Array(8));
  const plain = SYNC_UTF8_ENCODER.encode(rawUrl);
  const masked = new Uint8Array(plain.length);
  let offset = 0;
  let counter = 0;
  while (offset < plain.length) {
    const msg = new Uint8Array(nonce.length + 1);
    msg.set(nonce, 0);
    msg[nonce.length] = counter & 0xff;
    const block = syncHmacSha256(keyBytes, msg);
    const chunkLen = Math.min(block.length, plain.length - offset);
    for (let i = 0; i < chunkLen; i += 1) {
      masked[offset + i] = plain[offset + i] ^ block[i];
    }
    offset += chunkLen;
    counter += 1;
  }
  const combined = new Uint8Array(nonce.length + masked.length);
  combined.set(nonce, 0);
  combined.set(masked, nonce.length);
  return `s1.${toBase64Url(combined)}`;
}

function unsealCfUrlTokenSync(token: string, sid: string, env: WorkerEnv): string {
  if (!token.startsWith('s1.')) {
    return SYNC_UTF8_DECODER.decode(fromBase64Url(token));
  }
  const combined = fromBase64Url(token.slice(3));
  if (combined.length < 9) {
    throw new Error('Invalid sealed token');
  }
  const nonce = combined.subarray(0, 8);
  const masked = combined.subarray(8);
  const secretSeed =
    (env.SHARE_LINK_SECRET || '').trim() || `${CF_STREAM_KEY_FALLBACK}:${DEFAULT_SHARE_KEY_SEED}`;
  const keyBytes = syncSha256Bytes(`cx-url-seal:v1|${secretSeed}|${sid}`);
  const plain = new Uint8Array(masked.length);
  let offset = 0;
  let counter = 0;
  while (offset < masked.length) {
    const msg = new Uint8Array(nonce.length + 1);
    msg.set(nonce, 0);
    msg[nonce.length] = counter & 0xff;
    const block = syncHmacSha256(keyBytes, msg);
    const chunkLen = Math.min(block.length, masked.length - offset);
    for (let i = 0; i < chunkLen; i += 1) {
      plain[offset + i] = masked[offset + i] ^ block[i];
    }
    offset += chunkLen;
    counter += 1;
  }
  return SYNC_UTF8_DECODER.decode(plain);
}

const CF_MAX_LIVE_MEDIA_SEGMENTS = 10_800;

function isCfSegmentScopedTag(trimmedTag: string): boolean {
  return (
    trimmedTag.startsWith('#EXTINF:') ||
    trimmedTag.startsWith('#EXT-X-BYTERANGE:') ||
    trimmedTag === '#EXT-X-DISCONTINUITY' ||
    trimmedTag.startsWith('#EXT-X-KEY:') ||
    trimmedTag.startsWith('#EXT-X-MAP:') ||
    trimmedTag.startsWith('#EXT-X-PROGRAM-DATE-TIME:') ||
    trimmedTag.startsWith('#EXT-X-DATERANGE:') ||
    trimmedTag === '#EXT-X-GAP' ||
    trimmedTag.startsWith('#EXT-X-BITRATE:')
  );
}

function trimCfLiveMediaPlaylist(
  playlistText: string,
  maxSegments = CF_MAX_LIVE_MEDIA_SEGMENTS
): string {
  if (/#EXT-X-STREAM-INF/i.test(playlistText) || !/#EXTINF:/i.test(playlistText)) {
    return playlistText;
  }
  const isCompletedOrVod =
    /#EXT-X-ENDLIST/i.test(playlistText) || /#EXT-X-PLAYLIST-TYPE\s*:\s*VOD/i.test(playlistText);

  const lines = playlistText.split(/\r?\n/);
  let firstSegIdx = -1;
  let totalSegments = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const t = lines[i].trim();
    if (!t) continue;
    if (t.charCodeAt(0) === 35) {
      if (firstSegIdx < 0 && isCfSegmentScopedTag(t)) {
        firstSegIdx = i;
      }
    } else {
      if (firstSegIdx < 0) firstSegIdx = i;
      totalSegments += 1;
    }
  }

  if (totalSegments === 0 || firstSegIdx < 0) {
    return playlistText;
  }

  const dropCount = !isCompletedOrVod && totalSegments > maxSegments ? totalSegments - maxSegments : 0;
  let activeKeyLine = '';
  let activeMapLine = '';
  let droppedDiscontinuities = 0;
  let keepStartIdx = firstSegIdx;

  if (dropCount > 0) {
    let seenSegs = 0;
    for (let i = firstSegIdx; i < lines.length; i += 1) {
      const t = lines[i].trim();
      if (!t) continue;
      if (t.charCodeAt(0) === 35) {
        if (t === '#EXT-X-DISCONTINUITY') {
          droppedDiscontinuities += 1;
        } else if (t.startsWith('#EXT-X-KEY:')) {
          activeKeyLine = lines[i];
        } else if (t.startsWith('#EXT-X-MAP:')) {
          activeMapLine = lines[i];
        }
      } else {
        seenSegs += 1;
        if (seenSegs === dropCount) {
          keepStartIdx = i + 1;
          break;
        }
      }
    }
  }

  const out: string[] = [];
  let origMediaSeq = 0;
  let hasMediaSeqTag = false;
  let origDiscSeq = 0;
  let hasDiscSeqTag = false;

  for (let i = 0; i < firstSegIdx; i += 1) {
    const rawLine = lines[i];
    const t = rawLine.trim();
    if (!t) continue;
    if (t.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      hasMediaSeqTag = true;
      const n = Number.parseInt(t.slice('#EXT-X-MEDIA-SEQUENCE:'.length), 10);
      origMediaSeq = Number.isFinite(n) && n >= 0 ? n : 0;
      out.push(dropCount > 0 ? `#EXT-X-MEDIA-SEQUENCE:${origMediaSeq + dropCount}` : rawLine);
    } else if (t.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) {
      hasDiscSeqTag = true;
      const n = Number.parseInt(t.slice('#EXT-X-DISCONTINUITY-SEQUENCE:'.length), 10);
      origDiscSeq = Number.isFinite(n) && n >= 0 ? n : 0;
      out.push(
        droppedDiscontinuities > 0
          ? `#EXT-X-DISCONTINUITY-SEQUENCE:${origDiscSeq + droppedDiscontinuities}`
          : rawLine
      );
    } else if (dropCount > 0 && /^#EXT-X-PLAYLIST-TYPE\s*:\s*EVENT$/i.test(t)) {
      continue;
    } else {
      out.push(rawLine);
    }
  }

  if (dropCount > 0 && !hasMediaSeqTag) {
    out.push(`#EXT-X-MEDIA-SEQUENCE:${origMediaSeq + dropCount}`);
  }
  if (droppedDiscontinuities > 0 && !hasDiscSeqTag) {
    out.push(`#EXT-X-DISCONTINUITY-SEQUENCE:${origDiscSeq + droppedDiscontinuities}`);
  }

  let firstKeptSegHasKey = false;
  let firstKeptSegHasMap = false;
  if (dropCount > 0) {
    for (let i = keepStartIdx; i < lines.length; i += 1) {
      const t = lines[i].trim();
      if (!t) continue;
      if (t.charCodeAt(0) !== 35) break;
      if (t.startsWith('#EXT-X-KEY:')) firstKeptSegHasKey = true;
      else if (t.startsWith('#EXT-X-MAP:')) firstKeptSegHasMap = true;
    }
  }

  let lastEmittedKey = '';
  let lastEmittedMap = '';

  if (dropCount > 0) {
    if (!firstKeptSegHasKey && activeKeyLine && !/METHOD\s*=\s*NONE/i.test(activeKeyLine)) {
      out.push(activeKeyLine);
      lastEmittedKey = activeKeyLine.trim();
    }
    if (!firstKeptSegHasMap && activeMapLine) {
      out.push(activeMapLine);
      lastEmittedMap = activeMapLine.trim();
    }
  }

  for (let i = keepStartIdx; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const t = rawLine.trim();
    if (!t) continue;
    if (t.charCodeAt(0) === 35) {
      if (t.startsWith('#EXT-X-KEY:') && !/KEYFORMAT=/i.test(t)) {
        if (t === lastEmittedKey) continue;
        lastEmittedKey = t;
      } else if (t.startsWith('#EXT-X-MAP:')) {
        if (t === lastEmittedMap) continue;
        lastEmittedMap = t;
      }
    }
    out.push(rawLine);
  }

  return out.join('\n');
}

function absolutizeCfMasterPlaylist(
  manifestText: string,
  masterBaseUrl: string,
  options?: { stripEndList?: boolean }
): string {
  const stripEndList = Boolean(options?.stripEndList);
  let baseDirPrefix = '';
  try {
    baseDirPrefix = new URL('.', masterBaseUrl).toString();
  } catch {
    baseDirPrefix = '';
  }
  const resolveUri = (rawUri: string) => {
    if (rawUri.startsWith('https://') || rawUri.startsWith('http://')) return rawUri;
    if (
      baseDirPrefix &&
      rawUri.length > 0 &&
      rawUri.charCodeAt(0) !== 47 &&
      rawUri.charCodeAt(0) !== 46 &&
      !rawUri.includes(':') &&
      !rawUri.includes('?') &&
      !rawUri.includes('#')
    ) {
      return baseDirPrefix + rawUri;
    }
    try {
      return new URL(rawUri, masterBaseUrl).toString();
    } catch {
      return rawUri;
    }
  };
  const lines = manifestText.indexOf('\r') >= 0 ? manifestText.split(/\r?\n/) : manifestText.split('\n');
  const out: string[] = new Array(lines.length);
  let outLen = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      out[outLen++] = line;
      continue;
    }
    if (trimmed.charCodeAt(0) === 35) {
      if (stripEndList && trimmed === '#EXT-X-ENDLIST') {
        continue;
      }
      if (!trimmed.includes('URI="')) {
        out[outLen++] = line;
        continue;
      }
      out[outLen++] = line.replace(/URI="([^"]+)"/g, (_m, rawUri: string) => `URI="${resolveUri(rawUri)}"`);
      continue;
    }
    out[outLen++] = resolveUri(trimmed);
  }
  out.length = outLen;
  return out.join('\n');
}

async function signCfStreamToken(
  sid: string,
  kind: 'hls' | 'dash',
  resourceKey: string,
  exp: number,
  env: WorkerEnv
): Promise<string> {
  return signCfStreamTokenSync(sid, kind, resourceKey, exp, env);
}

async function sealCfUrlToken(rawUrl: string, sid: string, env: WorkerEnv): Promise<string> {
  return sealCfUrlTokenSync(rawUrl, sid, env);
}

async function unsealCfUrlToken(token: string, sid: string, env: WorkerEnv): Promise<string> {
  return unsealCfUrlTokenSync(token, sid, env);
}

function assertCfInternalPlayerRequest(request: Request, siteUrl: URL, allowNativeMediaPlayer = false): boolean {
  const secMode = (request.headers.get('sec-fetch-mode') || '').toLowerCase();
  const secDest = (request.headers.get('sec-fetch-dest') || '').toLowerCase();
  const secSite = (request.headers.get('sec-fetch-site') || '').toLowerCase();
  const accept = (request.headers.get('accept') || '').toLowerCase();
  const ua = (request.headers.get('user-agent') || '').toLowerCase();
  const originHeader = request.headers.get('origin') || '';
  const referer = request.headers.get('referer') || '';

  if (secMode === 'navigate' || secDest === 'document' || secSite === 'none') {
    return false;
  }
  if (accept.includes('text/html') || accept.includes('application/xhtml+xml')) {
    return false;
  }
  if (secSite === 'same-origin') {
    return true;
  }
  const siteHost = siteUrl.hostname.toLowerCase();
  const isAllowedOriginOrReferer = (raw: string) => {
    if (!raw) return false;
    try {
      const parsed = new URL(raw);
      const h = parsed.hostname.toLowerCase();
      return (
        h === siteHost ||
        h === 'collabextra.dpdns.org' ||
        h.endsWith('.collabextra.dpdns.org') ||
        h.endsWith('.pages.dev') ||
        h.endsWith('.workers.dev') ||
        h.endsWith('.vercel.app') ||
        h.endsWith('.netlify.app') ||
        h.endsWith('.github.io') ||
        h.endsWith('.ai.studio') ||
        h.endsWith('.run.app') ||
        h.endsWith('.hf.space') ||
        h.endsWith('.onrender.com') ||
        h === 'localhost' ||
        h === '127.0.0.1'
      );
    } catch {
      return false;
    }
  };
  if (isAllowedOriginOrReferer(originHeader) || isAllowedOriginOrReferer(referer)) {
    return true;
  }
  if (secSite === 'cross-site') {
    return false;
  }
  if (
    allowNativeMediaPlayer &&
    !secSite &&
    !secMode &&
    (ua.includes('applecoremedia/') ||
      ua.includes('avfoundation') ||
      ua.includes('stagefright') ||
      ua.includes('exoplayer') ||
      (!referer && (secDest === 'video' || secDest === 'audio')))
  ) {
    return true;
  }
  return false;
}

function extractCfKickChannelIdFromThumbnail(rawUrl: unknown): number | null {
  if (typeof rawUrl !== 'string') return null;
  const m = rawUrl.match(/\/channels\/(\d+)\//i);
  if (!m?.[1]) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function extractCfKickVodId(html: string, livestreamId: number | null): string {
  if (!html) return '';
  if (livestreamId !== null) {
    for (const tok of [`\\"id\\":${livestreamId}`, `"id":${livestreamId}`]) {
      const idx = html.indexOf(tok);
      if (idx >= 0) {
        const m = html.slice(idx, idx + 6000).match(/\\?"vod_id\\?":\s*\\?"([0-9a-f-]{20,64})\\?"/i);
        if (m?.[1]) return m[1];
      }
    }
    const webQueryIdx = html.indexOf('getChannelLivestream');
    if (webQueryIdx >= 0) {
      const querySlice = html.slice(webQueryIdx, webQueryIdx + 2000);
      const webIdMatch = querySlice.match(
        /\\?"livestream\\?"\s*:\s*\{[\s\S]{0,600}?\\?"id\\?"\s*:\s*\\?"([0-9a-f-]{20,64})\\?"/i
      );
      if (webIdMatch?.[1]) return webIdMatch[1];
    }
  }
  let searchPos = 0;
  for (let i = 0; i < 6; i += 1) {
    const idx = html.indexOf('vod_id', searchPos);
    if (idx < 0) break;
    const m = html.slice(idx, idx + 120).match(/^vod_id\\?":\s*\\?"([0-9a-f-]{20,64})\\?"/i);
    if (m?.[1]) return m[1];
    searchPos = idx + 6;
  }
  return '';
}

function extractCfStreamKickMasterFromHtml(html: string): string {
  if (!html) return '';
  let searchPos = 0;
  for (let i = 0; i < 12; i += 1) {
    const idx = html.indexOf('stream.kick.com', searchPos);
    if (idx < 0) break;
    const start = Math.max(0, idx - 16);
    const slice = html.slice(start, idx + 512);
    const m = slice.match(
      /https?:\\?\/\\?\/stream\.kick\.com\/[^"'\s<>\\]+?\/media\/hls\/master\.m3u8(?:\?[^"'\s<>\\]*)?/i
    );
    if (m?.[0]) {
      return m[0].replace(/\\\//g, '/');
    }
    searchPos = idx + 15;
  }
  return '';
}

async function fetchCfKickWebLivestreamMeta(
  slug: string
): Promise<{ vodId: string; channelId: number | null }> {
  try {
    const res = await fetchWithCfTimeout(
      `https://web.kick.com/api/v1/channels/${encodeURIComponent(slug)}/livestream`,
      {
        method: 'GET',
        headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
      },
      5000
    );
    if (!res.ok) return { vodId: '', channelId: null };
    const parsed = (await res.json().catch(() => null)) as {
      data?: {
        livestream?: {
          id?: unknown;
          thumbnail?: { src?: unknown } | null;
        } | null;
      } | null;
    } | null;
    const ls = parsed?.data?.livestream;
    const vodId =
      ls && typeof ls.id === 'string' && /^[0-9a-f-]{20,64}$/i.test(ls.id) ? ls.id : '';
    const channelId = extractCfKickChannelIdFromThumbnail(ls?.thumbnail?.src);
    return { vodId, channelId };
  } catch {
    return { vodId: '', channelId: null };
  }
}

async function fetchCfKickRecordingUrlFromWebApi(
  channelId: number,
  vodId: string
): Promise<string> {
  try {
    const res = await fetchWithCfTimeout(
      `https://web.kick.com/api/v1/channels/${channelId}/videos/${encodeURIComponent(vodId)}`,
      {
        method: 'GET',
        headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
      },
      5000
    );
    if (!res.ok) return '';
    const parsed = (await res.json().catch(() => null)) as {
      data?: { recording_url?: unknown } | null;
    } | null;
    const recUrl =
      parsed?.data && typeof parsed.data.recording_url === 'string'
        ? parsed.data.recording_url.trim()
        : '';
    return /^https:\/\/stream\.kick\.com\/[^"'\s<>]+\/media\/hls\/master\.m3u8/i.test(recUrl)
      ? recUrl
      : '';
  } catch {
    return '';
  }
}

async function fetchCfKickLiveVodIdFromVideosApi(
  slug: string,
  livestreamId: number | null
): Promise<string> {
  try {
    const res = await fetchWithCfTimeout(
      `https://kick.com/api/v2/channels/${encodeURIComponent(slug)}/videos`,
      {
        method: 'GET',
        headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
      },
      5000
    );
    if (!res.ok) return '';
    const raw = (await res.json().catch(() => null)) as
      | Array<{
          id?: unknown;
          is_live?: unknown;
          video?: { uuid?: unknown; live_stream_id?: unknown } | null;
        }>
      | { data?: Array<{ id?: unknown; is_live?: unknown; video?: { uuid?: unknown; live_stream_id?: unknown } | null }> }
      | null;
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : [];
    if (list.length === 0) return '';

    if (livestreamId !== null) {
      const exact = list.find(
        (item) =>
          item &&
          (item.id === livestreamId || item.video?.live_stream_id === livestreamId) &&
          typeof item.video?.uuid === 'string' &&
          /^[0-9a-f-]{20,64}$/i.test(item.video.uuid)
      );
      if (exact?.video?.uuid && typeof exact.video.uuid === 'string') {
        return exact.video.uuid;
      }
    }

    const liveEntry = list.find(
      (item) =>
        item &&
        item.is_live === true &&
        typeof item.video?.uuid === 'string' &&
        /^[0-9a-f-]{20,64}$/i.test(item.video.uuid)
    );
    if (liveEntry?.video?.uuid && typeof liveEntry.video.uuid === 'string') {
      return liveEntry.video.uuid;
    }
  } catch {
    // Fall back to channel HTML lookup below
  }
  return '';
}

async function resolveCfKickEventMaster(
  slug: string,
  livestreamId: number | null,
  channelId: number | null
): Promise<string | null> {
  try {
    const webMeta = await fetchCfKickWebLivestreamMeta(slug);
    const resolvedChannelId = channelId ?? webMeta.channelId;

    const tryCandidateVodId = async (vodId: string): Promise<string | null> => {
      let masterUrl = '';
      if (resolvedChannelId !== null) {
        masterUrl = await fetchCfKickRecordingUrlFromWebApi(resolvedChannelId, vodId);
      }
      if (!masterUrl) {
        const vodRes = await fetchWithCfTimeout(
          `https://kick.com/${encodeURIComponent(slug)}/videos/${encodeURIComponent(vodId)}`,
          {
            method: 'GET',
            headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'text/html' },
          },
          6000
        );
        if (vodRes.ok) {
          const vodHtml = await vodRes.text();
          masterUrl = extractCfStreamKickMasterFromHtml(vodHtml);
        }
      }
      if (!masterUrl) return null;

      const mRes = await fetchWithCfTimeout(
        masterUrl,
        {
          method: 'GET',
          headers: {
            Origin: 'https://kick.com',
            Referer: 'https://kick.com/',
            'User-Agent': 'Mozilla/5.0',
          },
        },
        6000
      );
      if (!mRes.ok) return null;
      const mText = await mRes.text();
      if (!mText.includes('#EXTM3U') || !mText.includes('#EXT-X-STREAM-INF')) return null;

      const firstChildRel = mText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l && !l.startsWith('#'));
      if (!firstChildRel) return null;
      const firstChildUrl = new URL(firstChildRel, mRes.url || masterUrl).toString();
      const cRes = await fetchWithCfTimeout(
        firstChildUrl,
        {
          method: 'GET',
          headers: {
            Origin: 'https://kick.com',
            Referer: 'https://kick.com/',
            'User-Agent': 'Mozilla/5.0',
          },
        },
        5500
      );
      if (!cRes.ok) return null;
      const cText = await cRes.text();
      if (!cText.includes('#EXTM3U') || !cText.includes('#EXTINF')) return null;

      return absolutizeCfMasterPlaylist(mText, mRes.url || masterUrl);
    };

    const triedVodIds = new Set<string>();
    if (webMeta.vodId) {
      triedVodIds.add(webMeta.vodId);
      const hit = await tryCandidateVodId(webMeta.vodId);
      if (hit) return hit;
    }

    const chRes = await fetchWithCfTimeout(
      `https://kick.com/${encodeURIComponent(slug)}`,
      {
        method: 'GET',
        headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'text/html' },
      },
      6000
    );
    if (chRes.ok) {
      const chHtml = await chRes.text();
      const htmlVodId = extractCfKickVodId(chHtml, livestreamId);
      if (htmlVodId && !triedVodIds.has(htmlVodId)) {
        triedVodIds.add(htmlVodId);
        const hit = await tryCandidateVodId(htmlVodId);
        if (hit) return hit;
      }
    }

    const apiVodId = await fetchCfKickLiveVodIdFromVideosApi(slug, livestreamId);
    if (apiVodId && !triedVodIds.has(apiVodId)) {
      triedVodIds.add(apiVodId);
      const hit = await tryCandidateVodId(apiVodId);
      if (hit) return hit;
    }

    return null;
  } catch {
    return null;
  }
}

async function fetchCfKickChannelLiveState(slug: string): Promise<{
  ok: boolean;
  offline: boolean;
  status: number;
  playbackUrl: string;
  livestreamId: number | null;
  channelId: number | null;
}> {
  const endpoints = [
    `https://kick.com/api/v2/channels/${encodeURIComponent(slug)}/livestream`,
    `https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`,
    `https://kick.com/api/v1/channels/${encodeURIComponent(slug)}`,
  ];
  let lastStatus = 502;

  for (const endpoint of endpoints) {
    try {
      const res = await fetchWithCfTimeout(
        endpoint,
        {
          method: 'GET',
          headers: {
            'User-Agent': 'Mozilla/5.0',
            Accept: 'application/json',
          },
        },
        6500
      );
      if (!res.ok) {
        lastStatus = res.status || 502;
        continue;
      }
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (!ct.includes('application/json') && !ct.includes('text/plain')) {
        lastStatus = 502;
        continue;
      }
      const json = (await res.json()) as {
        id?: unknown;
        data?: {
          id?: unknown;
          channel_id?: unknown;
          playback_url?: unknown;
          thumbnail?: { src?: unknown } | null;
        } | null;
        playback_url?: unknown;
        livestream?: {
          id?: unknown;
          channel_id?: unknown;
          is_live?: unknown;
          playback_url?: unknown;
          thumbnail?: { src?: unknown } | null;
        } | null;
        slug?: unknown;
        error?: unknown;
      };
      if (!json || typeof json !== 'object') continue;
      if ('error' in json && !('slug' in json) && !('data' in json)) {
        lastStatus = 403;
        continue;
      }

      if ('data' in json) {
        const candidate =
          json.data && typeof json.data.playback_url === 'string'
            ? json.data.playback_url.trim()
            : '';
        const livestreamId =
          json.data && typeof json.data.id === 'number' && Number.isFinite(json.data.id)
            ? json.data.id
            : null;
        const channelId =
          json.data && typeof json.data.channel_id === 'number' && Number.isFinite(json.data.channel_id)
            ? json.data.channel_id
            : extractCfKickChannelIdFromThumbnail(json.data?.thumbnail?.src);
        if (!json.data || !/^https?:\/\//i.test(candidate)) {
          return { ok: false, offline: true, status: 404, playbackUrl: '', livestreamId: null, channelId: null };
        }
        return { ok: true, offline: false, status: 200, playbackUrl: candidate, livestreamId, channelId };
      }

      const hasLive =
        json.livestream !== null &&
        json.livestream !== undefined &&
        json.livestream.is_live !== false;
      const candidate = typeof json.playback_url === 'string' ? json.playback_url.trim() : '';
      const livestreamId =
        json.livestream &&
        typeof json.livestream.id === 'number' &&
        Number.isFinite(json.livestream.id)
          ? json.livestream.id
          : null;
      const channelId =
        typeof json.id === 'number' && Number.isFinite(json.id)
          ? json.id
          : json.livestream &&
              typeof json.livestream.channel_id === 'number' &&
              Number.isFinite(json.livestream.channel_id)
            ? json.livestream.channel_id
            : extractCfKickChannelIdFromThumbnail(json.livestream?.thumbnail?.src);
      if (!hasLive || !/^https?:\/\//i.test(candidate)) {
        return { ok: false, offline: true, status: 404, playbackUrl: '', livestreamId: null, channelId: null };
      }
      return { ok: true, offline: false, status: 200, playbackUrl: candidate, livestreamId, channelId };
    } catch {
      lastStatus = 502;
    }
  }

  return { ok: false, offline: false, status: lastStatus || 502, playbackUrl: '', livestreamId: null, channelId: null };
}

async function isCfKickChannelStillLive(sourceKey: string, env: WorkerEnv): Promise<boolean> {
  const slug =
    sourceKey === 'hls2'
      ? (env.STREAM_HLS_2_CHANNEL || 'see-nothing').trim().replace(/^@/, '')
      : '';
  if (!slug) return false;

  const cacheKey = `${sourceKey}:${slug}`;
  const entry = cfDynamicHlsCache.get(cacheKey);
  if (!entry) return true;

  const now = Date.now();
  if (now - entry.liveCheckAtMs < 30_000) {
    return entry.isStillLive;
  }
  if (entry.liveCheckPromise) {
    return entry.liveCheckPromise;
  }

  entry.liveCheckPromise = (async () => {
    try {
      const chRes = await fetchCfKickChannelLiveState(slug);
      const tNow = Date.now();
      entry.liveCheckAtMs = tNow;
      if (chRes.ok) {
        entry.isStillLive = true;
        entry.isOffline = false;
      } else if (chRes.offline) {
        entry.isStillLive = false;
        entry.isOffline = true;
        entry.masterText = '';
        entry.refreshAtMs = tNow + 10_000;
      }
      return entry.isStillLive;
    } finally {
      entry.liveCheckPromise = null;
    }
  })();

  return entry.liveCheckPromise;
}

async function resolveCfDynamicHls(
  sourceKey: string,
  env: WorkerEnv,
  forceRefresh = false
): Promise<{
  ok: boolean;
  offline: boolean;
  status: number;
  masterText: string;
  isEventPlayback: boolean;
}> {
  const slug =
    sourceKey === 'hls2'
      ? (env.STREAM_HLS_2_CHANNEL || 'see-nothing').trim().replace(/^@/, '')
      : '';
  if (!slug) {
    return { ok: false, offline: true, status: 404, masterText: '', isEventPlayback: false };
  }

  const cacheKey = `${sourceKey}:${slug}`;
  let entry = cfDynamicHlsCache.get(cacheKey);
  if (!entry) {
    entry = {
      masterText: '',
      fetchedAtMs: 0,
      refreshAtMs: 0,
      isOffline: false,
      isEventPlayback: false,
      livestreamId: null,
      isStillLive: false,
      liveCheckAtMs: 0,
      liveCheckPromise: null,
      refreshPromise: null,
    };
    cfDynamicHlsCache.set(cacheKey, entry);
  }

  const now = Date.now();
  if (!forceRefresh && entry.masterText && now < entry.refreshAtMs) {
    return {
      ok: true,
      offline: false,
      status: 200,
      masterText: entry.masterText,
      isEventPlayback: entry.isEventPlayback,
    };
  }
  if (!forceRefresh && entry.isOffline && now - entry.fetchedAtMs < 10_000) {
    return { ok: false, offline: true, status: 404, masterText: '', isEventPlayback: false };
  }
  if (entry.refreshPromise) {
    return entry.refreshPromise;
  }

  entry.refreshPromise = (async () => {
    try {
      const chRes = await fetchCfKickChannelLiveState(slug);
      const tNow = Date.now();
      if (chRes.offline) {
        entry!.masterText = '';
        entry!.fetchedAtMs = tNow;
        entry!.refreshAtMs = tNow + 10_000;
        entry!.isOffline = true;
        entry!.isStillLive = false;
        entry!.isEventPlayback = false;
        entry!.livestreamId = null;
        return { ok: false, offline: true, status: 404, masterText: '', isEventPlayback: false };
      }

      if (!chRes.ok || !chRes.playbackUrl) {
        entry!.fetchedAtMs = tNow;
        entry!.isOffline = false;
        return {
          ok: false,
          offline: false,
          status: chRes.status || 502,
          masterText: '',
          isEventPlayback: false,
        };
      }

      if (
        !forceRefresh &&
        entry!.isEventPlayback &&
        entry!.masterText &&
        entry!.livestreamId !== null &&
        entry!.livestreamId === chRes.livestreamId
      ) {
        entry!.fetchedAtMs = tNow;
        entry!.liveCheckAtMs = tNow;
        entry!.isOffline = false;
        entry!.isStillLive = true;
        entry!.refreshAtMs = tNow + 60_000;
        return {
          ok: true,
          offline: false,
          status: 200,
          masterText: entry!.masterText,
          isEventPlayback: true,
        };
      }

      const eventMaster = await resolveCfKickEventMaster(slug, chRes.livestreamId, chRes.channelId);
      if (eventMaster) {
        const completedAt = Date.now();
        entry!.masterText = eventMaster;
        entry!.fetchedAtMs = completedAt;
        entry!.liveCheckAtMs = completedAt;
        entry!.isOffline = false;
        entry!.isStillLive = true;
        entry!.isEventPlayback = true;
        entry!.livestreamId = chRes.livestreamId;
        entry!.refreshAtMs = completedAt + 60_000;
        return {
          ok: true,
          offline: false,
          status: 200,
          masterText: eventMaster,
          isEventPlayback: true,
        };
      }

      try {
        const mRes = await fetchWithCfTimeout(
          chRes.playbackUrl,
          {
            method: 'GET',
            headers: {
              Origin: 'https://player.kick.com',
              Referer: 'https://player.kick.com/',
              'User-Agent': 'Mozilla/5.0',
            },
          },
          7500
        );
        if (!mRes.ok) {
          return {
            ok: false,
            offline: false,
            status: mRes.status || 502,
            masterText: '',
            isEventPlayback: false,
          };
        }
        const rawMaster = await mRes.text();
        if (!rawMaster.includes('#EXTM3U')) {
          return { ok: false, offline: false, status: 502, masterText: '', isEventPlayback: false };
        }

        const normalizedMaster = absolutizeCfMasterPlaylist(rawMaster, mRes.url || chRes.playbackUrl);
        const tokenExpMs = parseCfJwtTokenExpMs(chRes.playbackUrl);
        const completedAt = Date.now();

        entry!.masterText = normalizedMaster;
        entry!.fetchedAtMs = completedAt;
        entry!.liveCheckAtMs = completedAt;
        entry!.isOffline = false;
        entry!.isStillLive = true;
        entry!.isEventPlayback = false;
        entry!.livestreamId = chRes.livestreamId;
        entry!.refreshAtMs = Math.min(
          completedAt + 25_000,
          Math.max(completedAt + 15_000, tokenExpMs - 90_000)
        );

        return {
          ok: true,
          offline: false,
          status: 200,
          masterText: normalizedMaster,
          isEventPlayback: false,
        };
      } catch {
        return { ok: false, offline: false, status: 502, masterText: '', isEventPlayback: false };
      }
    } catch {
      return { ok: false, offline: false, status: 502, masterText: '', isEventPlayback: false };
    } finally {
      entry!.refreshPromise = null;
    }
  })();

  return entry.refreshPromise;
}

function isSafeCfPublicHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const h = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (
      !h ||
      h === 'localhost' ||
      h === '0.0.0.0' ||
      h === '::1' ||
      h.endsWith('.local') ||
      h.endsWith('.internal') ||
      h.startsWith('127.') ||
      h.startsWith('10.') ||
      h.startsWith('192.168.') ||
      h.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(h) ||
      /^fc|^fd|^fe80/i.test(h)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function cleanCfConfiguredUrl(raw: string): string {
  let s = raw.trim().replace(/^['"`]+|['"`]+$/g, '').trim();
  const mdLinkMatch = s.match(/^\[[^\]]*\]\((https?:\/\/[^\s)]+)\)$/i);
  if (mdLinkMatch?.[1]) {
    s = mdLinkMatch[1].trim();
  } else {
    const bracketedUrl = s.match(/^\[(https?:\/\/[^\]]+)\]$/i);
    if (bracketedUrl?.[1]) {
      s = bracketedUrl[1].trim();
    } else if (s.startsWith('[') && /https?:\/\//i.test(s)) {
      const firstHttps = s.match(/https?:\/\/[^\s\])'"]+/i);
      if (firstHttps?.[0]) {
        s = firstHttps[0].trim();
      }
    }
  }
  return s;
}

function getCfConfiguredLiveM3u8Source(env: WorkerEnv): string {
  const candidates = [
    env.LIVE_STREAM_M3U8_URL,
    env.STREAM_M3U8_URL,
    env.M3U8_URL,
    env.LIVE_M3U8_URL,
    env.STREAM_HLS_URL,
    env.STREAM_HLS_1_URL,
    env.PBB_EXTRA_M3U8_URL,
  ];
  for (const val of candidates) {
    if (typeof val === 'string' && val.trim()) {
      const cleaned = cleanCfConfiguredUrl(val);
      if (cleaned) return cleaned;
    }
  }
  return '';
}

function isOriginRestrictedCfHlsHost(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const h = parsed.hostname.toLowerCase();
    return h === 'pscp.tv' || h.endsWith('.pscp.tv');
  } catch {
    return false;
  }
}

function isCfXAuthHost(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const h = parsed.hostname.toLowerCase();
    return (
      h === 'x.com' ||
      h === 'www.x.com' ||
      h === 'twitter.com' ||
      h === 'www.twitter.com' ||
      h === 'api.x.com' ||
      h === 'api.twitter.com'
    );
  } catch {
    return false;
  }
}

function isXLiveVideoKeyCfUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    return (
      isCfXAuthHost(rawUrl) &&
      (parsed.pathname.startsWith('/i/live_video_stream/key') ||
        parsed.pathname.startsWith('/1.1/live_video_stream/key'))
    );
  } catch {
    return false;
  }
}

function buildCfXLiveKeyHeaders(env: WorkerEnv): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': 'Mozilla/5.0',
    Origin: 'https://x.com',
    Referer: 'https://x.com/',
  };
  const authToken = (env.X_AUTH_TOKEN || '').trim();
  const ct0 = (env.X_CT0 || '').trim();
  if (authToken && ct0) {
    headers.authorization = CF_X_WEB_BEARER;
    headers['x-csrf-token'] = ct0;
    headers['x-twitter-auth-type'] = 'OAuth2Session';
    headers['x-twitter-active-user'] = 'yes';
    headers.cookie = `auth_token=${authToken}; ct0=${ct0}`;
  }
  return headers;
}

function isCfHlsPlaylistUri(rawUrl: string): boolean {
  const clean = rawUrl.split('#')[0].split('?')[0].trim().toLowerCase();
  return clean.endsWith('.m3u8');
}

function buildCfMasterChildProxyUrl(
  rawChildUrl: string,
  sid: string,
  idx: number,
  evFlag: '0' | '1',
  childExp: number,
  sealTokens: boolean,
  env: WorkerEnv,
  signKey: Uint8Array
): string {
  const encodedU = sealTokens
    ? sealCfUrlTokenSync(rawChildUrl, sid, env)
    : toBase64Url(SYNC_UTF8_ENCODER.encode(rawChildUrl));
  if (encodedU.length <= 600) {
    const resKey = `pd|${evFlag}|${encodedU}`;
    const sig = signCfStreamTokenSync(sid, 'hls', resKey, childExp, env, signKey);
    return `/api/s/hls/${sid}/d/${encodedU}/${evFlag}/${childExp}/${sig}/p/${idx}.m3u8`;
  }
  const resKey = `p/${idx}|${evFlag}|${encodedU}`;
  const sig = signCfStreamTokenSync(sid, 'hls', resKey, childExp, env, signKey);
  return `/api/s/hls/${sid}/p/${idx}.m3u8?u=${encodeURIComponent(encodedU)}&ev=${evFlag}&exp=${childExp}&sig=${sig}`;
}

function rewriteCfMasterWithStatelessChildProxy(
  normalizedMaster: string,
  sid: string,
  isEventPlayback: boolean,
  env: WorkerEnv,
  longTtl = false
): string {
  // Bucket expiry on 1-hour boundaries so segment/playlist paths stay identical across master refreshes
  const childExp =
    Math.ceil((Date.now() + (longTtl ? 6 : 2) * 60 * 60_000) / 3_600_000) * 3_600_000;
  const evFlag: '0' | '1' = isEventPlayback ? '1' : '0';
  const sealTokens = sid.startsWith('live1_') || sid.startsWith('ext_');
  const signKey = getCfStreamSignKeySync(env);
  const lines = normalizedMaster.split(/\r?\n/);
  const output: string[] = [];
  let variantIdx = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      output.push(line);
      continue;
    }
    if (trimmed.startsWith('#')) {
      const isPlaylistTag =
        trimmed.startsWith('#EXT-X-MEDIA') ||
        trimmed.startsWith('#EXT-X-I-FRAME-STREAM-INF') ||
        trimmed.startsWith('#EXT-X-CONTENT-STEERING');
      if (isPlaylistTag && trimmed.includes('URI="')) {
        const uriMatches = [...line.matchAll(/URI="([^"]+)"/g)];
        let rewrittenLine = line;
        for (const m of uriMatches) {
          const rawUri = m[1];
          if (/^https?:\/\//i.test(rawUri) && isCfHlsPlaylistUri(rawUri)) {
            const idx = variantIdx++;
            const proxied = buildCfMasterChildProxyUrl(
              rawUri,
              sid,
              idx,
              evFlag,
              childExp,
              sealTokens,
              env,
              signKey
            );
            rewrittenLine = rewrittenLine.replace(`URI="${rawUri}"`, `URI="${proxied}"`);
          }
        }
        output.push(rewrittenLine);
      } else {
        output.push(line);
      }
      continue;
    }
    if (/^https?:\/\//i.test(trimmed)) {
      const idx = variantIdx++;
      output.push(
        buildCfMasterChildProxyUrl(
          trimmed,
          sid,
          idx,
          evFlag,
          childExp,
          sealTokens,
          env,
          signKey
        )
      );
    } else {
      output.push(line);
    }
  }
  return output.join('\n');
}

const CF_SAFE_REL_PATH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,220}$/;

function isFastSimpleRelSegment(s: string): boolean {
  const len = s.length;
  if (len === 0 || len > 220) return false;
  const c0 = s.charCodeAt(0);
  const firstOk =
    (c0 >= 48 && c0 <= 57) || (c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122);
  if (!firstOk) return false;
  let prevDot = false;
  for (let i = 1; i < len; i += 1) {
    const c = s.charCodeAt(i);
    if (c === 46) {
      if (prevDot) return false;
      prevDot = true;
    } else {
      prevDot = false;
      const ok =
        (c >= 48 && c <= 57) ||
        (c >= 65 && c <= 90) ||
        (c >= 97 && c <= 122) ||
        c === 95 ||
        c === 45;
      if (!ok) return false;
    }
  }
  return !s.endsWith('.m3u8');
}

function isOriginRestrictedCfUrlCached(
  rawUrl: string,
  cache: Map<string, boolean>
): boolean {
  const schemeIdx = rawUrl.indexOf('://');
  if (schemeIdx <= 0) return false;
  const slashIdx = rawUrl.indexOf('/', schemeIdx + 3);
  const originKey = slashIdx > 0 ? rawUrl.slice(0, slashIdx) : rawUrl;
  let allowed = cache.get(originKey);
  if (allowed === undefined) {
    allowed = isOriginRestrictedCfHlsHost(rawUrl);
    cache.set(originKey, allowed);
  }
  return allowed;
}

interface CfCompiledChildTemplate {
  templateText: string;
  dirBases: string[];
  fullUrls: string[];
}

function compileCfChildPlaylistTemplate(
  normalizedChild: string,
  proxyAllSegments = false,
  relativeBaseDir = ''
): CfCompiledChildTemplate {
  const dirBases: string[] = [];
  const dirTokenByBase = new Map<string, string>();
  const fullUrls: string[] = [];
  const fullTokenByUrl = new Map<string, string>();
  const originCache = new Map<string, boolean>();
  const canUseRelativeBase =
    Boolean(relativeBaseDir) &&
    (proxyAllSegments || isOriginRestrictedCfUrlCached(relativeBaseDir, originCache));

  const allocDirToken = (baseUrl: string): string => {
    let tok = dirTokenByBase.get(baseUrl);
    if (!tok) {
      tok = `\x01D${dirBases.length}\x01`;
      dirBases.push(baseUrl);
      dirTokenByBase.set(baseUrl, tok);
    }
    return tok;
  };

  const allocFullToken = (absUrl: string): string => {
    let tok = fullTokenByUrl.get(absUrl);
    if (!tok) {
      tok = `\x01U${fullUrls.length}\x01`;
      fullUrls.push(absUrl);
      fullTokenByUrl.set(absUrl, tok);
    }
    return tok;
  };

  const lines =
    normalizedChild.indexOf('\r') >= 0
      ? normalizedChild.split(/\r?\n/)
      : normalizedChild.split('\n');
  const output: string[] = new Array(lines.length);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      output[i] = line;
      continue;
    }
    if (trimmed.charCodeAt(0) === 35) {
      if (trimmed.startsWith('#EXTINF:')) {
        output[i] = line;
        continue;
      }
      const isPlaylistTag =
        trimmed.startsWith('#EXT-X-MEDIA') ||
        trimmed.startsWith('#EXT-X-I-FRAME-STREAM-INF') ||
        trimmed.startsWith('#EXT-X-CONTENT-STEERING');
      if (!isPlaylistTag && trimmed.includes('URI="')) {
        const uriMatches = [...line.matchAll(/URI="([^"]+)"/g)];
        let rewrittenLine = line;
        for (const m of uriMatches) {
          const rawUri = m[1];
          if (
            (rawUri.startsWith('https://') || rawUri.startsWith('http://')) &&
            (proxyAllSegments ||
              isOriginRestrictedCfUrlCached(rawUri, originCache) ||
              isXLiveVideoKeyCfUrl(rawUri))
          ) {
            rewrittenLine = rewrittenLine.replace(
              `URI="${rawUri}"`,
              `URI="${allocFullToken(rawUri)}"`
            );
          }
        }
        output[i] = rewrittenLine;
      } else {
        output[i] = line;
      }
      continue;
    }

    if (
      canUseRelativeBase &&
      trimmed.startsWith(relativeBaseDir) &&
      trimmed.indexOf('?', relativeBaseDir.length) < 0
    ) {
      const relPath = trimmed.slice(relativeBaseDir.length);
      if (isFastSimpleRelSegment(relPath)) {
        output[i] = relPath;
        continue;
      }
    }

    if (
      (trimmed.startsWith('https://') || trimmed.startsWith('http://')) &&
      !trimmed.endsWith('.m3u8') &&
      !isCfHlsPlaylistUri(trimmed) &&
      (proxyAllSegments || isOriginRestrictedCfUrlCached(trimmed, originCache))
    ) {
      const qIdx = trimmed.indexOf('?');
      if (qIdx < 0) {
        const lastSlash = trimmed.lastIndexOf('/');
        if (lastSlash > 8) {
          const baseUrl = trimmed.slice(0, lastSlash + 1);
          const relPath = trimmed.slice(lastSlash + 1);
          if (isFastSimpleRelSegment(relPath)) {
            output[i] = allocDirToken(baseUrl) + relPath;
            continue;
          }
          if (
            CF_SAFE_REL_PATH_RE.test(relPath) &&
            !relPath.includes('..') &&
            !relPath.startsWith('/')
          ) {
            output[i] = allocDirToken(baseUrl) + encodeURIComponent(relPath);
            continue;
          }
        }
      }
      output[i] = allocFullToken(trimmed);
    } else {
      output[i] = line;
    }
  }

  return {
    templateText: output.join('\n'),
    dirBases,
    fullUrls,
  };
}

function buildCfFastChildEntry(
  rawChild: string,
  finalChildUrl: string,
  options: {
    stripEndList: boolean;
    needsProxyRewrite: boolean;
    proxyAllSegments: boolean;
    relativeBaseDir?: string;
  }
): CfChildPlaylistEntry {
  const { stripEndList, needsProxyRewrite, proxyAllSegments, relativeBaseDir } = options;
  if (needsProxyRewrite && !stripEndList && rawChild.indexOf('#EXT-X-STREAM-INF') < 0) {
    let baseDirPrefix = '';
    try {
      baseDirPrefix = new URL('.', finalChildUrl).toString();
    } catch {
      baseDirPrefix = '';
    }
    if (baseDirPrefix) {
      const lines =
        rawChild.indexOf('\r') >= 0 ? rawChild.split(/\r?\n/) : rawChild.split('\n');
      const dirBases: string[] = [];
      const dirTokenByBase = new Map<string, string>();
      const fullUrls: string[] = [];
      const fullTokenByUrl = new Map<string, string>();
      const originCache = new Map<string, boolean>();
      const allocDirToken = (baseUrl: string): string => {
        let tok = dirTokenByBase.get(baseUrl);
        if (!tok) {
          tok = `\x01D${dirBases.length}\x01`;
          dirBases.push(baseUrl);
          dirTokenByBase.set(baseUrl, tok);
        }
        return tok;
      };
      const allocFullToken = (absUrl: string): string => {
        let tok = fullTokenByUrl.get(absUrl);
        if (!tok) {
          tok = `\x01U${fullUrls.length}\x01`;
          fullUrls.push(absUrl);
          fullTokenByUrl.set(absUrl, tok);
        }
        return tok;
      };
      const baseDirAllowed =
        proxyAllSegments || isOriginRestrictedCfUrlCached(baseDirPrefix, originCache);
      const canEmitRelativeBase = Boolean(
        baseDirAllowed && relativeBaseDir && baseDirPrefix === relativeBaseDir
      );
      const baseDirTok =
        baseDirAllowed && !canEmitRelativeBase ? allocDirToken(baseDirPrefix) : '';
      const output: string[] = new Array(lines.length);
      let outLen = 0;
      let emittedSegments = 0;
      let exceededCap = false;
      let lastEmittedKey = '';
      let lastEmittedMap = '';

      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        const len = line.length;
        if (len === 0) continue;
        const trimmed =
          line.charCodeAt(0) <= 32 || line.charCodeAt(len - 1) <= 32 ? line.trim() : line;
        if (!trimmed) continue;

        if (trimmed.charCodeAt(0) === 35) {
          // Fast path for the most frequent tag lines (#EXTINF)
          if (trimmed.startsWith('#EXTINF:')) {
            output[outLen++] = line;
            continue;
          }
          if (trimmed.startsWith('#EXT-X-KEY:') && !/KEYFORMAT=/i.test(trimmed)) {
            if (trimmed === lastEmittedKey) continue;
            lastEmittedKey = trimmed;
          } else if (trimmed.startsWith('#EXT-X-MAP:')) {
            if (trimmed === lastEmittedMap) continue;
            lastEmittedMap = trimmed;
          }
          if (trimmed.includes('URI="')) {
            const isPlaylistTag =
              trimmed.startsWith('#EXT-X-MEDIA') ||
              trimmed.startsWith('#EXT-X-I-FRAME-STREAM-INF') ||
              trimmed.startsWith('#EXT-X-CONTENT-STEERING');
            if (!isPlaylistTag) {
              output[outLen++] = line.replace(/URI="([^"]+)"/g, (_m, rawUri: string) => {
                let abs = rawUri;
                if (!rawUri.startsWith('https://') && !rawUri.startsWith('http://')) {
                  try {
                    abs = new URL(rawUri, finalChildUrl).toString();
                  } catch {
                    abs = rawUri;
                  }
                }
                if (
                  (abs.startsWith('https://') || abs.startsWith('http://')) &&
                  (proxyAllSegments ||
                    isOriginRestrictedCfUrlCached(abs, originCache) ||
                    isXLiveVideoKeyCfUrl(abs))
                ) {
                  return `URI="${allocFullToken(abs)}"`;
                }
                return `URI="${abs}"`;
              });
              continue;
            }
          }
          output[outLen++] = line;
          continue;
        }

        emittedSegments += 1;
        if (emittedSegments > CF_MAX_LIVE_MEDIA_SEGMENTS) {
          exceededCap = true;
          break;
        }

        if (canEmitRelativeBase && isFastSimpleRelSegment(trimmed)) {
          output[outLen++] = trimmed;
          continue;
        }

        if (baseDirTok && isFastSimpleRelSegment(trimmed)) {
          output[outLen++] = baseDirTok + trimmed;
          continue;
        }

        let absSeg = trimmed;
        if (!trimmed.startsWith('https://') && !trimmed.startsWith('http://')) {
          try {
            absSeg = new URL(trimmed, finalChildUrl).toString();
          } catch {
            absSeg = trimmed;
          }
        }
        if (
          canEmitRelativeBase &&
          absSeg.startsWith(baseDirPrefix) &&
          absSeg.indexOf('?', baseDirPrefix.length) < 0
        ) {
          const relPath = absSeg.slice(baseDirPrefix.length);
          if (isFastSimpleRelSegment(relPath)) {
            output[outLen++] = relPath;
            continue;
          }
        }
        if (
          (absSeg.startsWith('https://') || absSeg.startsWith('http://')) &&
          !absSeg.endsWith('.m3u8') &&
          !isCfHlsPlaylistUri(absSeg) &&
          (proxyAllSegments || isOriginRestrictedCfUrlCached(absSeg, originCache))
        ) {
          const qIdx = absSeg.indexOf('?');
          if (qIdx < 0) {
            const lastSlash = absSeg.lastIndexOf('/');
            if (lastSlash > 8) {
              const segBase = absSeg.slice(0, lastSlash + 1);
              const relPath = absSeg.slice(lastSlash + 1);
              if (isFastSimpleRelSegment(relPath)) {
                output[outLen++] = allocDirToken(segBase) + relPath;
                continue;
              }
              if (
                CF_SAFE_REL_PATH_RE.test(relPath) &&
                !relPath.includes('..') &&
                !relPath.startsWith('/')
              ) {
                output[outLen++] = allocDirToken(segBase) + encodeURIComponent(relPath);
                continue;
              }
            }
          }
          output[outLen++] = allocFullToken(absSeg);
        } else {
          output[outLen++] = absSeg;
        }
      }

      if (!exceededCap && emittedSegments > 0) {
        output.length = outLen;
        return {
          normalizedChild: '',
          needsProxyRewrite: true,
          compiledTemplate: {
            templateText: output.join('\n'),
            dirBases,
            fullUrls,
          },
          fetchedAtMs: Date.now(),
        };
      }
    }
  }

  const preTrimmedChild = trimCfLiveMediaPlaylist(rawChild);
  const normalizedChild = absolutizeCfMasterPlaylist(preTrimmedChild, finalChildUrl, {
    stripEndList,
  });
  let fallbackBaseDir = '';
  if (relativeBaseDir) {
    try {
      const resolvedBase = new URL('.', finalChildUrl).toString();
      if (resolvedBase === relativeBaseDir) {
        fallbackBaseDir = relativeBaseDir;
      }
    } catch {
      fallbackBaseDir = '';
    }
  }
  return {
    normalizedChild,
    needsProxyRewrite,
    ...(needsProxyRewrite
      ? {
          compiledTemplate: compileCfChildPlaylistTemplate(
            normalizedChild,
            proxyAllSegments,
            fallbackBaseDir
          ),
        }
      : {}),
    fetchedAtMs: Date.now(),
  };
}

function instantiateCfChildPlaylistTemplate(
  compiled: CfCompiledChildTemplate,
  sid: string,
  env: WorkerEnv
): string {
  // 1-hour bucket keeps #EXT-X-KEY, #EXT-X-MAP, and DVR segment URLs identical across reloads
  const segExp = Math.ceil((Date.now() + 6 * 60 * 60_000) / 3_600_000) * 3_600_000;
  const sealTokens = sid.startsWith('live1_') || sid.startsWith('ext_');
  const signKey = getCfStreamSignKeySync(env);
  let text = compiled.templateText;

  for (let i = 0; i < compiled.dirBases.length; i += 1) {
    const baseUrl = compiled.dirBases[i];
    const encodedDir = sealCfUrlTokenSync(baseUrl, sid, env);
    const sig = signCfStreamTokenSync(
      sid,
      'hls',
      `segdir|${encodedDir}`,
      segExp,
      env,
      signKey
    );
    const prefix = `/api/s/hls/${sid}/seg?d=${encodeURIComponent(encodedDir)}&exp=${segExp}&sig=${sig}&r=`;
    text = text.replaceAll(`\x01D${i}\x01`, prefix);
  }

  for (let i = 0; i < compiled.fullUrls.length; i += 1) {
    const absUrl = compiled.fullUrls[i];
    const encodedU = sealTokens
      ? sealCfUrlTokenSync(absUrl, sid, env)
      : toBase64Url(SYNC_UTF8_ENCODER.encode(absUrl));
    const sig = signCfStreamTokenSync(sid, 'hls', `seg|${encodedU}`, segExp, env, signKey);
    const fullProxy = `/api/s/hls/${sid}/seg?u=${encodeURIComponent(encodedU)}&exp=${segExp}&sig=${sig}`;
    text = text.replaceAll(`\x01U${i}\x01`, fullProxy);
  }

  return text;
}

function rewriteCfOriginRestrictedChildPlaylist(
  normalizedChild: string,
  sid: string,
  env: WorkerEnv,
  proxyAllSegments = false,
  alreadyTrimmed = false
): string {
  const trimmedChild = alreadyTrimmed
    ? normalizedChild
    : trimCfLiveMediaPlaylist(normalizedChild);
  const compiled = compileCfChildPlaylistTemplate(trimmedChild, proxyAllSegments);
  return instantiateCfChildPlaylistTemplate(compiled, sid, env);
}

function isAllowedCfKickHlsChildUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const h = parsed.hostname.toLowerCase();
    return h === 'stream.kick.com' || h.endsWith('.live-video.net') || h.endsWith('.kick.com');
  } catch {
    return false;
  }
}

const CF_X_WEB_BEARER =
  'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';

function parseCfXStreamTarget(
  rawUrl: string
): { type: 'profile'; handle: string } | { type: 'broadcast'; broadcastId: string } | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    if (
      host !== 'x.com' &&
      host !== 'www.x.com' &&
      host !== 'mobile.x.com' &&
      host !== 'twitter.com' &&
      host !== 'www.twitter.com' &&
      host !== 'mobile.twitter.com'
    ) {
      return null;
    }
    const broadcastMatch = parsed.pathname.match(/^\/i\/broadcasts\/([A-Za-z0-9_-]+)/);
    if (broadcastMatch?.[1]) {
      return { type: 'broadcast', broadcastId: broadcastMatch[1] };
    }
    const profileMatch = parsed.pathname.match(/^\/([A-Za-z0-9_]{1,15})(?:\/.*)?$/);
    if (
      profileMatch?.[1] &&
      !['i', 'home', 'explore', 'search', 'settings', 'intent', 'messages', 'notifications'].includes(
        profileMatch[1].toLowerCase()
      )
    ) {
      return { type: 'profile', handle: profileMatch[1] };
    }
    return null;
  } catch {
    return null;
  }
}

async function resolveCfXBroadcastHlsUrl(
  candidateKey: string,
  headers: Record<string, string>
): Promise<string | null> {
  const keysToTry = candidateKey.startsWith('28_')
    ? [candidateKey, candidateKey.slice(3)]
    : [`28_${candidateKey}`, candidateKey];

  for (const key of keysToTry) {
    try {
      const statusRes = await fetchWithCfTimeout(
        `https://api.x.com/1.1/live_video_stream/status/${encodeURIComponent(key)}`,
        { method: 'GET', headers },
        6500
      );
      if (statusRes.ok) {
        const data = (await statusRes.json()) as {
          source?: { location?: unknown; noRedirectPlaybackUrl?: unknown; status?: unknown };
        };
        const loc =
          typeof data?.source?.noRedirectPlaybackUrl === 'string' && data.source.noRedirectPlaybackUrl.includes('.m3u8')
            ? data.source.noRedirectPlaybackUrl
            : typeof data?.source?.location === 'string' && data.source.location.includes('.m3u8')
              ? data.source.location
              : '';
        if (loc && data?.source?.status !== 'ENDED') {
          return loc;
        }
      }
    } catch {
      // Try next endpoint
    }
  }

  const rawBroadcastId = candidateKey.startsWith('28_') ? candidateKey.slice(3) : candidateKey;
  if (rawBroadcastId) {
    try {
      const pRes = await fetchWithCfTimeout(
        `https://proxsee.pscp.tv/api/v2/accessVideoPublic?broadcast_id=${encodeURIComponent(rawBroadcastId)}`,
        { method: 'GET', headers: { 'User-Agent': 'Mozilla/5.0' } },
        6500
      );
      if (pRes.ok) {
        const pData = (await pRes.json()) as {
          hls_url?: unknown;
          dynamic_hls_url?: unknown;
          broadcast?: { state?: unknown };
        };
        const pUrl =
          typeof pData.dynamic_hls_url === 'string'
            ? pData.dynamic_hls_url
            : typeof pData.hls_url === 'string'
              ? pData.hls_url
              : '';
        if (pUrl && pData?.broadcast?.state !== 'ENDED') {
          return pUrl;
        }
      }
    } catch {
      // Ignore Periscope public lookup errors
    }
  }
  return null;
}

let cfXGuestTokenCache: { token: string; expiresAt: number } | null = null;
const cfXUserRestIdCache = new Map<
  string,
  { restId: string; isProtected: boolean; expiresAt: number }
>();
const cfXResolveCache = new Map<
  string,
  {
    result: { ok: boolean; status: number; masterUrl?: string; error?: string };
    expiresAt: number;
  }
>();
const cfXResolveInFlight = new Map<
  string,
  Promise<{ ok: boolean; status: number; masterUrl?: string; error?: string }>
>();
const cfLive1MasterCache = new Map<
  string,
  { masterUrl: string; finalUrl: string; rawMaster: string; fetchedAtMs: number }
>();
const cfLive1MasterInFlight = new Map<
  string,
  Promise<{
    ok: boolean;
    status: number;
    error?: string;
    masterUrl?: string;
    finalUrl?: string;
    rawMaster?: string;
  }>
>();
const CF_LIVE1_MASTER_TTL_MS = 25_000;

interface CfChildPlaylistEntry {
  normalizedChild: string;
  needsProxyRewrite: boolean;
  compiledTemplate?: CfCompiledChildTemplate;
  fetchedAtMs: number;
}
const cfChildPlaylistCache = new Map<string, CfChildPlaylistEntry>();
const cfChildPlaylistInFlight = new Map<
  string,
  Promise<
    | { ok: true; entry: CfChildPlaylistEntry }
    | { ok: false; status: number; reauth: boolean }
  >
>();
const CF_CHILD_PLAYLIST_TTL_MS = 1_500;

interface CfKeyCacheEntry {
  bytes: Uint8Array;
  contentType: string;
  fetchedAtMs: number;
}
const cfKeyCache = new Map<string, CfKeyCacheEntry>();
const cfKeyInFlight = new Map<
  string,
  Promise<{ ok: true; entry: CfKeyCacheEntry } | { ok: false; status: number }>
>();
const CF_KEY_CACHE_TTL_MS = 10 * 60_000;

function trimCfSmallCache<T>(map: Map<string, T>, maxSize = 64): void {
  if (map.size <= maxSize) return;
  const excess = map.size - maxSize;
  let removed = 0;
  for (const key of map.keys()) {
    map.delete(key);
    removed += 1;
    if (removed >= excess) break;
  }
}

async function fetchCfLive1MasterCoalesced(
  masterUrl: string,
  env: WorkerEnv,
  forceRefresh = false,
  validateKeyAccess = false
): Promise<{
  ok: boolean;
  status: number;
  error?: string;
  masterUrl?: string;
  finalUrl?: string;
  rawMaster?: string;
}> {
  if (!forceRefresh) {
    const cached = cfLive1MasterCache.get('live1');
    if (
      cached &&
      cached.masterUrl === masterUrl &&
      Date.now() - cached.fetchedAtMs < CF_LIVE1_MASTER_TTL_MS
    ) {
      return {
        ok: true,
        status: 200,
        masterUrl: cached.masterUrl,
        finalUrl: cached.finalUrl,
        rawMaster: cached.rawMaster,
      };
    }
    const pending = cfLive1MasterInFlight.get(masterUrl);
    if (pending) return pending;
  }

  const job = (async () => {
    try {
      const probeRes = await fetchWithCfTimeout(
        masterUrl,
        {
          method: 'GET',
          headers: isCfXAuthHost(masterUrl)
            ? buildCfXLiveKeyHeaders(env)
            : { 'User-Agent': 'Mozilla/5.0' },
        },
        8000
      );
      if (!probeRes.ok) {
        if (
          probeRes.status === 401 ||
          probeRes.status === 403 ||
          probeRes.status === 404 ||
          probeRes.status === 410
        ) {
          return {
            ok: false,
            status: probeRes.status === 401 || probeRes.status === 403 ? 403 : 404,
            error:
              probeRes.status === 401 || probeRes.status === 403
                ? 'Stream access was denied by upstream host.'
                : 'Live stream is currently offline or expired.',
          };
        }
        return { ok: false, status: probeRes.status || 502, error: 'Upstream playlist error' };
      }
      const rawMaster = await probeRes.text();
      const finalUrl = probeRes.url || masterUrl;
      if (rawMaster.includes('#EXTM3U')) {
        cfLive1MasterCache.set('live1', {
          masterUrl,
          finalUrl,
          rawMaster,
          fetchedAtMs: Date.now(),
        });
      }
      if (validateKeyAccess) {
        const keyMatch = rawMaster.match(/#EXT-X-KEY:[^\n]*URI="([^"]+)"/i);
        if (keyMatch?.[1]) {
          const resolvedKeyUrl = new URL(keyMatch[1], finalUrl).toString();
          if (isXLiveVideoKeyCfUrl(resolvedKeyUrl)) {
            const keyRes = await fetchWithCfTimeout(
              resolvedKeyUrl,
              { method: 'GET', headers: buildCfXLiveKeyHeaders(env) },
              7000
            );
            if (keyRes.status === 401 || keyRes.status === 403) {
              return {
                ok: false,
                status: 403,
                error:
                  'This private stream is AES-128 encrypted and X denied key access (403). Configure X_AUTH_TOKEN and X_CT0 from an authorized follower account on the server to decrypt it.',
              };
            }
          }
        }
      }
      return { ok: true, status: 200, masterUrl, finalUrl, rawMaster };
    } catch {
      return { ok: false, status: 502, error: 'Upstream playlist error' };
    }
  })().finally(() => {
    cfLive1MasterInFlight.delete(masterUrl);
  });

  if (!forceRefresh) {
    cfLive1MasterInFlight.set(masterUrl, job);
  }
  return job;
}

async function resolveCfXLiveStreamSourceUncached(
  rawUrl: string,
  env: WorkerEnv
): Promise<{ ok: boolean; status: number; masterUrl?: string; error?: string }> {
  const target = parseCfXStreamTarget(rawUrl);
  if (!target) {
    return { ok: false, status: 400, error: 'Invalid X stream URL' };
  }

  const authToken = (env.X_AUTH_TOKEN || '').trim();
  const ct0 = (env.X_CT0 || '').trim();
  const hasAuthCookies = Boolean(authToken && ct0);

  const apiHeaders: Record<string, string> = {
    Authorization: CF_X_WEB_BEARER,
    'User-Agent': 'Mozilla/5.0',
  };

  const acquireGuestToken = async (forceRefresh = false): Promise<string | null> => {
    const now = Date.now();
    if (!forceRefresh && cfXGuestTokenCache && now < cfXGuestTokenCache.expiresAt) {
      return cfXGuestTokenCache.token;
    }
    try {
      const gRes = await fetchWithCfTimeout(
        'https://api.x.com/1.1/guest/activate.json',
        { method: 'POST', headers: { Authorization: CF_X_WEB_BEARER, 'User-Agent': 'Mozilla/5.0' } },
        6000
      );
      if (!gRes.ok) return null;
      const gData = (await gRes.json()) as { guest_token?: unknown };
      if (typeof gData.guest_token !== 'string' || !gData.guest_token) return null;
      cfXGuestTokenCache = { token: gData.guest_token, expiresAt: now + 20 * 60_000 };
      return gData.guest_token;
    } catch {
      return null;
    }
  };

  if (hasAuthCookies) {
    apiHeaders.Cookie = `auth_token=${authToken}; ct0=${ct0}`;
    apiHeaders['x-csrf-token'] = ct0;
    apiHeaders['x-twitter-auth-type'] = 'OAuth2Session';
  } else {
    const guestTok = await acquireGuestToken(false);
    if (!guestTok) {
      return { ok: false, status: 502, error: 'Unable to initialize X guest session.' };
    }
    apiHeaders['x-guest-token'] = guestTok;
  }

  if (target.type === 'broadcast') {
    const resolved = await resolveCfXBroadcastHlsUrl(target.broadcastId, apiHeaders);
    return resolved
      ? { ok: true, status: 200, masterUrl: resolved }
      : { ok: false, status: 404, error: 'X broadcast is offline or unavailable.' };
  }

  try {
    const handleLower = target.handle.toLowerCase();
    const cachedUser = cfXUserRestIdCache.get(handleLower);
    let restId = '';
    let isProtected = false;

    if (cachedUser && Date.now() < cachedUser.expiresAt) {
      restId = cachedUser.restId;
      isProtected = cachedUser.isProtected;
    } else {
      const userVars = encodeURIComponent(
        JSON.stringify({ screen_name: target.handle, withSafetyModeUserFields: true })
      );
      const userFeats = encodeURIComponent(
        JSON.stringify({
          hidden_profile_subscriptions_enabled: true,
          rweb_tipjar_consumption_enabled: true,
          responsive_web_graphql_exclude_directive_enabled: true,
          verified_phone_label_enabled: false,
          subscriptions_verification_info_is_identity_verified_enabled: true,
          subscriptions_verification_info_verified_default_enabled: true,
          highlights_tweets_tab_ui_enabled: true,
          responsive_web_twitter_article_notes_tab_enabled: true,
          subscriptions_feature_can_gift_premium: true,
          creator_subscriptions_tweet_preview_api_enabled: true,
          responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
          responsive_web_graphql_timeline_navigation_enabled: true,
        })
      );
      let uRes = await fetchWithCfTimeout(
        `https://api.x.com/graphql/Yka-W8dz7RaEuQNkroPkYw/UserByScreenName?variables=${userVars}&features=${userFeats}`,
        { method: 'GET', headers: apiHeaders },
        6500
      );
      if (!hasAuthCookies && (uRes.status === 401 || uRes.status === 403)) {
        const freshTok = await acquireGuestToken(true);
        if (freshTok) {
          apiHeaders['x-guest-token'] = freshTok;
          uRes = await fetchWithCfTimeout(
            `https://api.x.com/graphql/Yka-W8dz7RaEuQNkroPkYw/UserByScreenName?variables=${userVars}&features=${userFeats}`,
            { method: 'GET', headers: apiHeaders },
            6500
          );
        }
      }
      if (!uRes.ok) {
        return {
          ok: false,
          status: uRes.status === 404 ? 404 : 502,
          error: `Unable to look up @${target.handle} on X.`,
        };
      }

      const uJson = (await uRes.json()) as {
        data?: { user?: { result?: { rest_id?: unknown; legacy?: { protected?: unknown } } } };
      };
      const userResult = uJson?.data?.user?.result;
      restId = typeof userResult?.rest_id === 'string' ? userResult.rest_id : '';
      isProtected = Boolean(userResult?.legacy?.protected);
      if (restId) {
        cfXUserRestIdCache.set(handleLower, {
          restId,
          isProtected,
          expiresAt: Date.now() + 10 * 60_000,
        });
      }
    }

    if (!restId) {
      return { ok: false, status: 404, error: `X account @${target.handle} was not found.` };
    }
    if (isProtected && !hasAuthCookies) {
      return {
        ok: false,
        status: 403,
        error: `Private X account (@${target.handle}): private streams cannot be fetched publicly without follower session credentials (X_AUTH_TOKEN & X_CT0).`,
      };
    }

    const tweetVars = encodeURIComponent(
      JSON.stringify({
        userId: restId,
        count: 20,
        includePromotedContent: false,
        withQuickPromoteEligibilityTweetFields: true,
        withVoice: true,
        withV2Timeline: true,
      })
    );
    const tweetFeats = encodeURIComponent(
      JSON.stringify({
        rweb_tipjar_consumption_enabled: true,
        responsive_web_graphql_exclude_directive_enabled: true,
        verified_phone_label_enabled: false,
        creator_subscriptions_tweet_preview_api_enabled: true,
        responsive_web_graphql_timeline_navigation_enabled: true,
        responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
        c9s_tweet_anatomy_moderator_badge_enabled: true,
        tweetypie_unmention_optimization_enabled: true,
        responsive_web_edit_tweet_api_enabled: true,
        graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
        view_counts_everywhere_api_enabled: true,
        longform_notetweets_consumption_enabled: true,
        responsive_web_twitter_article_notes_tab_enabled: true,
        tweet_awards_web_tipping_enabled: false,
        freedom_of_speech_not_reach_fetch_enabled: true,
        standardized_nudges_misinfo: true,
        tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
        rweb_video_timestamps_enabled: true,
        longform_notetweets_rich_text_read_enabled: true,
        longform_notetweets_inline_media_enabled: true,
        responsive_web_enhance_cards_enabled: false,
        articles_preview_enabled: true,
      })
    );
    let tRes = await fetchWithCfTimeout(
      `https://api.x.com/graphql/V7H0Ap3_Hh2FyS75OCDO3Q/UserTweets?variables=${tweetVars}&features=${tweetFeats}`,
      { method: 'GET', headers: apiHeaders },
      7500
    );
    if (!hasAuthCookies && (tRes.status === 401 || tRes.status === 403)) {
      const freshTok = await acquireGuestToken(true);
      if (freshTok) {
        apiHeaders['x-guest-token'] = freshTok;
        tRes = await fetchWithCfTimeout(
          `https://api.x.com/graphql/V7H0Ap3_Hh2FyS75OCDO3Q/UserTweets?variables=${tweetVars}&features=${tweetFeats}`,
          { method: 'GET', headers: apiHeaders },
          7500
        );
      }
    }
    if (!tRes.ok) {
      return {
        ok: false,
        status: tRes.status === 401 || tRes.status === 403 ? 403 : 502,
        error: `X restricted access to @${target.handle}'s timeline.`,
      };
    }

    const timelineText = await tRes.text();
    const directM3u8Match = timelineText.match(
      /https?:\\?\/\\?\/[^\s"\\]*(?:pscp\.tv|video\.twimg\.com)[^\s"\\]*\.m3u8(?:\?[^\s"\\]*)?/i
    );
    if (directM3u8Match?.[0]) {
      return { ok: true, status: 200, masterUrl: directM3u8Match[0].replace(/\\\//g, '/') };
    }

    const candidateIds: string[] = [];
    const seenIds = new Set<string>();
    const addCandidate = (id: string) => {
      if (id && !seenIds.has(id)) {
        seenIds.add(id);
        candidateIds.push(id);
      }
    };
    for (const m of timelineText.matchAll(/"media_key":"(28_[A-Za-z0-9_-]+)"/g)) {
      addCandidate(m[1]);
    }
    for (const m of timelineText.matchAll(/"broadcast_id":"([A-Za-z0-9_-]+)"/g)) {
      addCandidate(m[1]);
    }
    for (const m of timelineText.matchAll(/(?:x\.com\/i\/broadcasts|pscp\.tv\/w)\/([A-Za-z0-9_-]+)/g)) {
      addCandidate(m[1]);
    }
    for (const candidate of candidateIds.slice(0, 4)) {
      const hlsUrl = await resolveCfXBroadcastHlsUrl(candidate, apiHeaders);
      if (hlsUrl) {
        return { ok: true, status: 200, masterUrl: hlsUrl };
      }
    }

    return {
      ok: false,
      status: 404,
      error: hasAuthCookies
        ? `No active live stream found on @${target.handle}.`
        : `No active public live stream found on @${target.handle} (X limits unauthenticated guest timelines; configure X_AUTH_TOKEN & X_CT0 for live/private follower feeds).`,
    };
  } catch {
    return { ok: false, status: 502, error: `Failed to resolve live stream from @${target.handle}.` };
  }
}

async function resolveCfXLiveStreamSource(
  rawUrl: string,
  env: WorkerEnv,
  forceRefresh = false
): Promise<{ ok: boolean; status: number; masterUrl?: string; error?: string }> {
  const cacheKey = rawUrl.trim().toLowerCase();
  const now = Date.now();
  if (!forceRefresh) {
    const cached = cfXResolveCache.get(cacheKey);
    if (cached && now < cached.expiresAt) {
      return cached.result;
    }
    const pending = cfXResolveInFlight.get(cacheKey);
    if (pending) return pending;
  }

  const job = resolveCfXLiveStreamSourceUncached(rawUrl, env)
    .then((result) => {
      const ttl = result.ok ? 45_000 : result.status === 404 ? 12_000 : 5_000;
      cfXResolveCache.set(cacheKey, { result, expiresAt: Date.now() + ttl });
      return result;
    })
    .finally(() => {
      cfXResolveInFlight.delete(cacheKey);
    });
  cfXResolveInFlight.set(cacheKey, job);
  return job;
}

async function resolveCfLive1UpstreamMasterUrl(
  env: WorkerEnv,
  forceRefresh = false
): Promise<{ ok: boolean; status: number; masterUrl?: string; error?: string }> {
  const configured = getCfConfiguredLiveM3u8Source(env);
  if (!configured) {
    return {
      ok: false,
      status: 404,
      error: 'Live stream is currently offline or not configured.',
    };
  }
  if (parseCfXStreamTarget(configured)) {
    return resolveCfXLiveStreamSource(configured, env, forceRefresh);
  }
  if (!isSafeCfPublicHttpsUrl(configured)) {
    return {
      ok: false,
      status: 400,
      error: 'Configured live stream URL is invalid.',
    };
  }
  return { ok: true, status: 200, masterUrl: configured };
}

async function handleCloudflareLiveApi(
  request: Request,
  url: URL,
  env: WorkerEnv
): Promise<Response | null> {
  const validStreamIds = getValidWorkerStreamIds();
  const method = request.method.toUpperCase();

  if (url.pathname === '/api/health' && method === 'GET') {
    return jsonResp({ ok: true, edge: true });
  }

  if (url.pathname === '/api/live-thumbnails' && method === 'GET') {
    return jsonResp({ thumbnails: {} });
  }

  if (url.pathname === '/api/stream-session' && method === 'POST') {
    if (!assertCfInternalPlayerRequest(request, url)) {
      return jsonResp({ error: 'Forbidden' }, 403);
    }
    const body = (await request.json().catch(() => ({}))) as {
      url?: unknown;
      kind?: unknown;
      resync?: unknown;
    };
    const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
    const forceResync = Boolean(body.resync);
    const hlsMatch = rawUrl.match(/^\/api\/edge-fetch\/(hls2)\/master\.m3u8(?:\?.*)?$/);
    const live1Match = rawUrl.match(/^\/api\/edge-fetch\/(live1)\/master\.m3u8(?:\?.*)?$/);

    if (live1Match) {
      const live1Resolved = await resolveCfLive1UpstreamMasterUrl(env, forceResync);
      if (!live1Resolved.ok || !live1Resolved.masterUrl) {
        return jsonResp(
          { error: live1Resolved.error || 'Live stream is currently offline' },
          live1Resolved.status || 404
        );
      }

      const masterUrl = live1Resolved.masterUrl;
      const probeResult = await fetchCfLive1MasterCoalesced(masterUrl, env, forceResync, true);
      if (!probeResult.ok && (probeResult.status === 401 || probeResult.status === 403 || probeResult.status === 404)) {
        return jsonResp(
          { error: probeResult.error || 'Live stream is currently offline' },
          probeResult.status
        );
      }

      const randHex = toBase64Url(crypto.getRandomValues(new Uint8Array(6)))
        .replace(/[-_]/g, 'a')
        .slice(0, 12);
      const sid = `live1_${randHex}`;
      const exp = Date.now() + 6 * 60 * 60_000;
      const sig = signCfStreamTokenSync(sid, 'hls', 'master.m3u8', exp, env);
      return jsonResp({
        sid,
        expiresAt: exp,
        manifestUrl: `/api/s/hls/${sid}/master.m3u8?exp=${exp}&sig=${sig}`,
      });
    }

    if (!hlsMatch) {
      let extMasterUrl = rawUrl;
      if (parseCfXStreamTarget(rawUrl)) {
        const xResolved = await resolveCfXLiveStreamSource(rawUrl, env);
        if (!xResolved.ok || !xResolved.masterUrl) {
          return jsonResp(
            { error: xResolved.error || 'Live stream is currently offline or private' },
            xResolved.status || 404
          );
        }
        extMasterUrl = xResolved.masterUrl;
      } else if (!isOriginRestrictedCfHlsHost(rawUrl)) {
        return jsonResp({ error: 'Invalid stream URL' }, 400);
      }

      if (isOriginRestrictedCfHlsHost(extMasterUrl)) {
        try {
          const probeRes = await fetchWithCfTimeout(
            extMasterUrl,
            { method: 'GET', headers: { 'User-Agent': 'Mozilla/5.0' } },
            7000
          );
          if (!probeRes.ok) {
            return jsonResp(
              {
                error:
                  probeRes.status === 401 || probeRes.status === 403
                    ? 'Stream access was denied by upstream host.'
                    : 'Live stream is currently offline or expired.',
              },
              probeRes.status === 401 || probeRes.status === 403 ? 403 : 404
            );
          }
          const probeText = await probeRes.text();
          const keyMatch = probeText.match(/#EXT-X-KEY:[^\n]*URI="([^"]+)"/i);
          if (keyMatch?.[1]) {
            const resolvedKeyUrl = new URL(keyMatch[1], probeRes.url || extMasterUrl).toString();
            if (isXLiveVideoKeyCfUrl(resolvedKeyUrl)) {
              const keyRes = await fetchWithCfTimeout(
                resolvedKeyUrl,
                { method: 'GET', headers: buildCfXLiveKeyHeaders(env) },
                7000
              );
              if (keyRes.status === 401 || keyRes.status === 403) {
                return jsonResp(
                  {
                    error:
                      'This private stream is AES-128 encrypted and X denied key access (403). Configure X_AUTH_TOKEN and X_CT0 from an authorized follower account on the server to decrypt it.',
                  },
                  403
                );
              }
            }
          }
        } catch {
          // Allow master playlist fetch to proceed
        }
      }
      const randHex = toBase64Url(crypto.getRandomValues(new Uint8Array(6))).replace(/[-_]/g, 'a').slice(0, 12);
      const sid = `ext_${randHex}`;
      const exp = Date.now() + 6 * 60 * 60_000;
      const encodedU = sealCfUrlTokenSync(extMasterUrl, sid, env);
      const sig = signCfStreamTokenSync(sid, 'hls', `master.m3u8|${encodedU}`, exp, env);
      return jsonResp({
        sid,
        expiresAt: exp,
        manifestUrl: `/api/s/hls/${sid}/master.m3u8?u=${encodeURIComponent(encodedU)}&exp=${exp}&sig=${sig}`,
      });
    }

    const sourceKey = hlsMatch[1];
    const forceRefresh = Boolean((body as { resync?: unknown }).resync);
    const resolved = await resolveCfDynamicHls(sourceKey, env, forceRefresh);
    if (!resolved.ok) {
      return jsonResp(
        { error: resolved.offline ? 'Stream is currently offline' : 'Stream upstream error' },
        resolved.offline ? 404 : 502
      );
    }

    const randHex = toBase64Url(crypto.getRandomValues(new Uint8Array(6))).replace(/[-_]/g, 'a').slice(0, 12);
    const sid = `${sourceKey}_${randHex}`;
    const exp = Date.now() + CF_STREAM_SESSION_TTL_MS;
    const sig = signCfStreamTokenSync(sid, 'hls', 'master.m3u8', exp, env);
    return jsonResp({
      sid,
      expiresAt: exp,
      manifestUrl: `/api/s/hls/${sid}/master.m3u8?exp=${exp}&sig=${sig}`,
      ...(resolved.isEventPlayback && resolved.masterText
        ? { directMasterManifest: resolved.masterText, isEventPlayback: true }
        : {}),
    });
  }

  const hlsMasterMatch = url.pathname.match(
    /^\/api\/s\/hls\/((?:hls2|ext|live1)_[A-Za-z0-9]+)\/master\.m3u8$/
  );
  if (hlsMasterMatch && (method === 'GET' || method === 'HEAD')) {
    if (!assertCfInternalPlayerRequest(request, url, true)) {
      return jsonResp({ error: 'Direct link access is disabled' }, 403);
    }
    const sid = hlsMasterMatch[1];
    const exp = Number(url.searchParams.get('exp') || '0');
    const sig = (url.searchParams.get('sig') || '').trim();
    const isExtSession = sid.startsWith('ext_');
    const isLive1Session = sid.startsWith('live1_');

    if (isExtSession || isLive1Session) {
      let upstreamMasterUrl = '';
      if (isLive1Session) {
        const expectedSig = signCfStreamTokenSync(sid, 'hls', 'master.m3u8', exp, env);
        if (!sig || !constantTimeStringEqual(sig, expectedSig)) {
          return jsonResp({ error: 'Invalid stream signature' }, 403);
        }
        if (!Number.isFinite(exp) || Date.now() > exp) {
          return new Response(JSON.stringify({ error: 'Playlist link expired' }), {
            status: 403,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
              'x-stream-reauth': '1',
              'access-control-expose-headers': 'X-Stream-Reauth',
            },
          });
        }
        const live1Resolved = await resolveCfLive1UpstreamMasterUrl(env);
        if (!live1Resolved.ok || !live1Resolved.masterUrl) {
          return jsonResp(
            { error: live1Resolved.error || 'Live stream is currently offline' },
            live1Resolved.status || 404
          );
        }
        upstreamMasterUrl = live1Resolved.masterUrl;
      } else {
        const encodedU = (url.searchParams.get('u') || '').trim();
        const expectedSig = signCfStreamTokenSync(sid, 'hls', `master.m3u8|${encodedU}`, exp, env);
        if (!encodedU || !sig || !constantTimeStringEqual(sig, expectedSig)) {
          return jsonResp({ error: 'Invalid stream signature' }, 403);
        }
        if (!Number.isFinite(exp) || Date.now() > exp) {
          return new Response(JSON.stringify({ error: 'Playlist link expired' }), {
            status: 403,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
              'x-stream-reauth': '1',
              'access-control-expose-headers': 'X-Stream-Reauth',
            },
          });
        }
        try {
          upstreamMasterUrl = unsealCfUrlTokenSync(encodedU, sid, env);
        } catch {
          return jsonResp({ error: 'Invalid stream reference' }, 400);
        }
        if (!isOriginRestrictedCfHlsHost(upstreamMasterUrl)) {
          return jsonResp({ error: 'Forbidden upstream playlist' }, 403);
        }
      }

      try {
        const hlsSkip = (url.searchParams.get('_HLS_skip') || '').trim();
        const hlsMsn = (url.searchParams.get('_HLS_msn') || '').trim();
        const hlsPart = (url.searchParams.get('_HLS_part') || '').trim();
        const hasDirectives = Boolean(hlsSkip || hlsMsn || hlsPart);
        const forceRefresh = url.searchParams.get('refresh') === '1';

        let rawMaster = '';
        let finalMasterUrl = '';

        if (isLive1Session && !hasDirectives) {
          const masterResult = await fetchCfLive1MasterCoalesced(
            upstreamMasterUrl,
            env,
            forceRefresh,
            false
          );
          if (!masterResult.ok || !masterResult.rawMaster) {
            return new Response(null, {
              status: masterResult.status || 502,
              headers: { 'cache-control': 'no-store' },
            });
          }
          rawMaster = masterResult.rawMaster;
          finalMasterUrl = masterResult.finalUrl || upstreamMasterUrl;
        } else {
          const masterUrlObj = new URL(upstreamMasterUrl);
          if (hlsSkip && /^(?:YES|NO|v2)$/i.test(hlsSkip)) {
            masterUrlObj.searchParams.set('_HLS_skip', hlsSkip);
          } else {
            masterUrlObj.searchParams.delete('_HLS_skip');
          }
          if (hlsMsn && /^\d+$/.test(hlsMsn)) {
            masterUrlObj.searchParams.set('_HLS_msn', hlsMsn);
          } else {
            masterUrlObj.searchParams.delete('_HLS_msn');
          }
          if (hlsPart && /^\d+$/.test(hlsPart)) {
            masterUrlObj.searchParams.set('_HLS_part', hlsPart);
          } else {
            masterUrlObj.searchParams.delete('_HLS_part');
          }
          const targetMasterUrl = masterUrlObj.toString();

          const mRes = await fetchWithCfTimeout(
            targetMasterUrl,
            {
              method: 'GET',
              headers: isCfXAuthHost(targetMasterUrl)
                ? buildCfXLiveKeyHeaders(env)
                : { 'User-Agent': 'Mozilla/5.0' },
            },
            8500
          );
          if (!mRes.ok) {
            return new Response(null, {
              status: mRes.status || 502,
              headers: { 'cache-control': 'no-store' },
            });
          }
          rawMaster = await mRes.text();
          finalMasterUrl = mRes.url || targetMasterUrl;
          if (isLive1Session && !hasDirectives && rawMaster.includes('#EXTM3U')) {
            cfLive1MasterCache.set('live1', {
              masterUrl: upstreamMasterUrl,
              finalUrl: finalMasterUrl,
              rawMaster,
              fetchedAtMs: Date.now(),
            });
          }
        }

        const isMediaPlaylist =
          !/#EXT-X-STREAM-INF/i.test(rawMaster) &&
          (/#EXTINF:/i.test(rawMaster) || /#EXT-X-KEY:/i.test(rawMaster));
        const preTrimmedMaster = isMediaPlaylist ? trimCfLiveMediaPlaylist(rawMaster) : rawMaster;
        const normalizedMaster = absolutizeCfMasterPlaylist(preTrimmedMaster, finalMasterUrl);
        const bodyText =
          method === 'HEAD'
            ? null
            : isMediaPlaylist
              ? rewriteCfOriginRestrictedChildPlaylist(
                  normalizedMaster,
                  sid,
                  env,
                  isLive1Session,
                  true
                )
              : rewriteCfMasterWithStatelessChildProxy(normalizedMaster, sid, false, env, true);
        return new Response(bodyText, {
          status: 200,
          headers: {
            'content-type': 'application/vnd.apple.mpegurl; charset=utf-8',
            'cache-control': 'no-store, no-cache, must-revalidate',
          },
        });
      } catch {
        return jsonResp({ error: 'Upstream playlist error' }, 502);
      }
    }

    const expectedSig = signCfStreamTokenSync(sid, 'hls', 'master.m3u8', exp, env);
    if (!sig || !constantTimeStringEqual(sig, expectedSig)) {
      return jsonResp({ error: 'Invalid stream signature' }, 403);
    }
    if (!Number.isFinite(exp) || Date.now() > exp) {
      return new Response(JSON.stringify({ error: 'Playlist link expired' }), {
        status: 403,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-stream-reauth': '1',
          'access-control-expose-headers': 'X-Stream-Reauth',
        },
      });
    }

    const forceRefresh = url.searchParams.get('refresh') === '1';
    const resolved = await resolveCfDynamicHls('hls2', env, forceRefresh);
    if (!resolved.ok) {
      return new Response(null, {
        status: resolved.offline ? 404 : resolved.status || 502,
        headers: { 'cache-control': 'no-store' },
      });
    }

    const bodyText =
      method === 'HEAD'
        ? null
        : resolved.isEventPlayback
          ? resolved.masterText
          : rewriteCfMasterWithStatelessChildProxy(
              resolved.masterText,
              sid,
              resolved.isEventPlayback,
              env
            );

    return new Response(bodyText, {
      status: 200,
      headers: {
        'content-type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'cache-control': 'no-store, no-cache, must-revalidate',
      },
    });
  }

  const hlsChildPathMatch = url.pathname.match(
    /^\/api\/s\/hls\/((?:hls2|ext|live1)_[A-Za-z0-9]+)\/d\/((?:s1\.)?[A-Za-z0-9_-]+)\/([01])\/(\d+)\/([A-Za-z0-9_-]+)\/p\/(\d+)\.m3u8$/
  );
  const hlsChildMatch = hlsChildPathMatch
    ? null
    : url.pathname.match(
        /^\/api\/s\/hls\/((?:hls2|ext|live1)_[A-Za-z0-9]+)\/p\/(\d+)\.m3u8$/
      );
  if ((hlsChildPathMatch || hlsChildMatch) && (method === 'GET' || method === 'HEAD')) {
    if (!assertCfInternalPlayerRequest(request, url, true)) {
      return jsonResp({ error: 'Direct link access is disabled' }, 403);
    }
    const isPathDirPlaylist = Boolean(hlsChildPathMatch);
    const sid = hlsChildPathMatch ? hlsChildPathMatch[1] : hlsChildMatch![1];
    const encodedU = hlsChildPathMatch
      ? hlsChildPathMatch[2]
      : (url.searchParams.get('u') || '').trim();
    const evFlag = hlsChildPathMatch
      ? hlsChildPathMatch[3] === '1'
        ? '1'
        : '0'
      : url.searchParams.get('ev') === '1'
        ? '1'
        : '0';
    const exp = hlsChildPathMatch
      ? Number(hlsChildPathMatch[4])
      : Number(url.searchParams.get('exp') || '0');
    const sig = hlsChildPathMatch
      ? hlsChildPathMatch[5]
      : (url.searchParams.get('sig') || '').trim();
    const idx = hlsChildPathMatch ? hlsChildPathMatch[6] : hlsChildMatch![2];
    const resKey = hlsChildPathMatch ? `pd|${evFlag}|${encodedU}` : `p/${idx}|${evFlag}|${encodedU}`;
    const expectedSig = signCfStreamTokenSync(sid, 'hls', resKey, exp, env);
    if (!encodedU || !sig || !constantTimeStringEqual(sig, expectedSig)) {
      return jsonResp({ error: 'Invalid playlist signature' }, 403);
    }
    if (!Number.isFinite(exp) || Date.now() > exp) {
      return new Response(JSON.stringify({ error: 'Playlist link expired' }), {
        status: 403,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-stream-reauth': '1',
          'access-control-expose-headers': 'X-Stream-Reauth',
        },
      });
    }

    let upstreamChildUrl = '';
    try {
      upstreamChildUrl = unsealCfUrlTokenSync(encodedU, sid, env);
    } catch {
      return jsonResp({ error: 'Invalid playlist reference' }, 400);
    }
    const isLive1Session = sid.startsWith('live1_');
    const isKickChild = isAllowedCfKickHlsChildUrl(upstreamChildUrl);
    const isOriginRestrictedChild = isOriginRestrictedCfHlsHost(upstreamChildUrl);
    if (
      !isKickChild &&
      !isOriginRestrictedChild &&
      !(isLive1Session && isSafeCfPublicHttpsUrl(upstreamChildUrl))
    ) {
      return jsonResp({ error: 'Forbidden upstream playlist' }, 403);
    }

    const childUrlObj = new URL(upstreamChildUrl);
    let expectedPathDir = '';
    if (isPathDirPlaylist) {
      try {
        expectedPathDir = new URL('.', childUrlObj.toString()).toString();
      } catch {
        expectedPathDir = '';
      }
    }
    const hlsSkip = (url.searchParams.get('_HLS_skip') || '').trim();
    const hlsMsn = (url.searchParams.get('_HLS_msn') || '').trim();
    const hlsPart = (url.searchParams.get('_HLS_part') || '').trim();
    if (hlsSkip && /^(?:YES|NO|v2)$/i.test(hlsSkip)) {
      childUrlObj.searchParams.set('_HLS_skip', hlsSkip);
    }
    if (hlsMsn && /^\d+$/.test(hlsMsn)) {
      childUrlObj.searchParams.set('_HLS_msn', hlsMsn);
    }
    if (hlsPart && /^\d+$/.test(hlsPart)) {
      childUrlObj.searchParams.set('_HLS_part', hlsPart);
    }
    const targetChildUrl = childUrlObj.toString();

    const isEventUrl = evFlag === '1' || upstreamChildUrl.includes('stream.kick.com');
    const kickOrigin = isEventUrl ? 'https://kick.com' : 'https://player.kick.com';
    const childFetchHeaders: Record<string, string> = isKickChild
      ? {
          Origin: kickOrigin,
          Referer: `${kickOrigin}/`,
          'User-Agent': 'Mozilla/5.0',
        }
      : isCfXAuthHost(targetChildUrl)
        ? buildCfXLiveKeyHeaders(env)
        : { 'User-Agent': 'Mozilla/5.0' };
    let phase = 'init';
    try {
      const canCoalesceChild = !hlsMsn && !hlsPart;
      const cacheKey = `${expectedPathDir ? 'rel' : 'abs'}|${isLive1Session ? 'live1' : evFlag}|${targetChildUrl}`;
      let cachedEntry = canCoalesceChild ? cfChildPlaylistCache.get(cacheKey) : undefined;
      if (cachedEntry && Date.now() - cachedEntry.fetchedAtMs >= CF_CHILD_PLAYLIST_TTL_MS) {
        cachedEntry = undefined;
      }

      if (!cachedEntry) {
        let pending = canCoalesceChild ? cfChildPlaylistInFlight.get(cacheKey) : undefined;
        if (!pending) {
          pending = (async () => {
            phase = 'fetch';
            let cRes: Response;
            try {
              cRes = await fetchWithCfTimeout(
                targetChildUrl,
                {
                  method: 'GET',
                  headers: childFetchHeaders,
                },
                8500
              );
            } catch (firstErr) {
              if (firstErr instanceof Error && firstErr.name === 'AbortError') {
                throw firstErr;
              }
              cRes = await fetchWithCfTimeout(
                targetChildUrl,
                {
                  method: 'GET',
                  headers: childFetchHeaders,
                },
                6500
              );
            }
            if (!cRes.ok) {
              return {
                ok: false as const,
                status: cRes.status || 502,
                reauth: cRes.status === 401 || cRes.status === 403 || cRes.status === 410,
              };
            }
            phase = 'read';
            const rawChild = await cRes.text();
            phase = 'compile';
            const stripEndList = isKickChild && isEventUrl && (await isCfKickChannelStillLive('hls2', env));
            const finalChildUrl = cRes.url || targetChildUrl;
            const needsProxyRewrite =
              isLive1Session || isOriginRestrictedChild || isOriginRestrictedCfHlsHost(finalChildUrl);
            const entry = buildCfFastChildEntry(rawChild, finalChildUrl, {
              stripEndList,
              needsProxyRewrite,
              proxyAllSegments: isLive1Session,
              relativeBaseDir: expectedPathDir,
            });
            if (canCoalesceChild) {
              cfChildPlaylistCache.set(cacheKey, entry);
              trimCfSmallCache(cfChildPlaylistCache, 48);
            }
            return { ok: true as const, entry };
          })().finally(() => {
            if (canCoalesceChild) {
              cfChildPlaylistInFlight.delete(cacheKey);
            }
          });
          if (canCoalesceChild) {
            cfChildPlaylistInFlight.set(cacheKey, pending);
          }
        }
        const fetchResult = await pending;
        if (!fetchResult.ok) {
          const hdrs: Record<string, string> = { 'cache-control': 'no-store' };
          if (fetchResult.reauth) {
            hdrs['x-stream-reauth'] = '1';
            hdrs['access-control-expose-headers'] = 'X-Stream-Reauth';
          }
          return new Response(null, { status: fetchResult.status, headers: hdrs });
        }
        cachedEntry = fetchResult.entry;
      }

      phase = 'render';
      let responseBody: string | null = null;
      if (method !== 'HEAD') {
        responseBody = cachedEntry.needsProxyRewrite
          ? cachedEntry.compiledTemplate
            ? instantiateCfChildPlaylistTemplate(cachedEntry.compiledTemplate, sid, env)
            : rewriteCfOriginRestrictedChildPlaylist(
                cachedEntry.normalizedChild,
                sid,
                env,
                isLive1Session,
                true
              )
          : cachedEntry.normalizedChild;
      }
      return new Response(responseBody, {
        status: 200,
        headers: {
          'content-type': 'application/vnd.apple.mpegurl; charset=utf-8',
          'cache-control': 'no-store, no-cache, must-revalidate',
        },
      });
    } catch (err) {
      const errName = err instanceof Error ? err.name : 'Error';
      const errDetail =
        err instanceof Error && err.message
          ? err.message.replace(/https?:\/\/\S+/gi, '[url]').slice(0, 80)
          : '';
      return jsonResp(
        {
          error: 'Upstream playlist error',
          phase,
          errName,
          ...(errDetail ? { errDetail } : {}),
        },
        502
      );
    }
  }

  const serveCfProxiedHlsSegment = async (
    sid: string,
    realSegUrl: string
  ): Promise<Response> => {
    const isLive1Session = sid.startsWith('live1_');
    const isXKey = isXLiveVideoKeyCfUrl(realSegUrl) || isCfXAuthHost(realSegUrl);
    if (
      !isOriginRestrictedCfHlsHost(realSegUrl) &&
      !isXKey &&
      !(isLive1Session && isSafeCfPublicHttpsUrl(realSegUrl))
    ) {
      return jsonResp({ error: 'Forbidden upstream segment' }, 403);
    }

    try {
      const fetchHeaders: Record<string, string> = isXKey
        ? buildCfXLiveKeyHeaders(env)
        : { 'User-Agent': 'Mozilla/5.0' };
      const rangeHeader = request.headers.get('range');
      if (rangeHeader) {
        fetchHeaders.Range = rangeHeader;
      }

      const isKeyRequest =
        isXKey || /(?:^|\/)key(?:[./?#]|$)/i.test(realSegUrl);

      if (isKeyRequest && !rangeHeader) {
        let cachedKey = cfKeyCache.get(realSegUrl);
        if (cachedKey && Date.now() - cachedKey.fetchedAtMs >= CF_KEY_CACHE_TTL_MS) {
          cfKeyCache.delete(realSegUrl);
          cachedKey = undefined;
        }
        if (!cachedKey) {
          let pendingKey = cfKeyInFlight.get(realSegUrl);
          if (!pendingKey) {
            pendingKey = (async () => {
              const kRes = await fetchWithCfTimeout(
                realSegUrl,
                { method: 'GET', headers: fetchHeaders },
                10_000
              );
              if (!kRes.ok) {
                return { ok: false as const, status: kRes.status || 502 };
              }
              const bytes = new Uint8Array(await kRes.arrayBuffer());
              const entry: CfKeyCacheEntry = {
                bytes,
                contentType: kRes.headers.get('content-type') || 'application/octet-stream',
                fetchedAtMs: Date.now(),
              };
              if (bytes.byteLength > 0 && bytes.byteLength <= 4096) {
                cfKeyCache.set(realSegUrl, entry);
                trimCfSmallCache(cfKeyCache, 64);
              }
              return { ok: true as const, entry };
            })().finally(() => {
              cfKeyInFlight.delete(realSegUrl);
            });
            cfKeyInFlight.set(realSegUrl, pendingKey);
          }
          const keyResult = await pendingKey;
          if (!keyResult.ok) {
            return new Response(null, {
              status: keyResult.status,
              headers: { 'cache-control': 'no-store' },
            });
          }
          cachedKey = keyResult.entry;
        }
        return new Response(method === 'HEAD' ? null : cachedKey.bytes.slice().buffer, {
          status: 200,
          headers: {
            'content-type': cachedKey.contentType,
            'content-length': String(cachedKey.bytes.byteLength),
            'cache-control': 'public, max-age=3600, immutable',
          },
        });
      }

      const sRes = await fetchWithCfTimeout(
        realSegUrl,
        { method: method === 'HEAD' ? 'HEAD' : 'GET', headers: fetchHeaders },
        14000
      );
      if (!sRes.ok && sRes.status !== 206) {
        return new Response(null, {
          status: sRes.status || 502,
          headers: { 'cache-control': 'no-store' },
        });
      }
      const upstreamCc = sRes.headers.get('cache-control') || '';
      const safeSegmentCc =
        upstreamCc && !/no-store|no-cache|private/i.test(upstreamCc)
          ? upstreamCc
          : 'public, max-age=300';
      const outHeaders: Record<string, string> = {
        'content-type': sRes.headers.get('content-type') || 'video/mp2t',
        'cache-control': isKeyRequest ? 'public, max-age=3600, immutable' : safeSegmentCc,
      };
      const contentLength = sRes.headers.get('content-length');
      const contentRange = sRes.headers.get('content-range');
      const acceptRanges = sRes.headers.get('accept-ranges');
      if (contentLength) outHeaders['content-length'] = contentLength;
      if (contentRange) outHeaders['content-range'] = contentRange;
      if (acceptRanges) outHeaders['accept-ranges'] = acceptRanges;
      return new Response(method === 'HEAD' ? null : sRes.body, {
        status: sRes.status,
        headers: outHeaders,
      });
    } catch {
      return jsonResp({ error: 'Upstream segment error' }, 502);
    }
  };

  const hlsPathSegMatch = url.pathname.match(
    /^\/api\/s\/hls\/((?:hls2|ext|live1)_[A-Za-z0-9]+)\/d\/((?:s1\.)?[A-Za-z0-9_-]+)\/([01])\/(\d+)\/([A-Za-z0-9_-]+)\/p\/([^/].*)$/
  );
  if (hlsPathSegMatch && (method === 'GET' || method === 'HEAD')) {
    if (!assertCfInternalPlayerRequest(request, url, true)) {
      return jsonResp({ error: 'Direct link access is disabled' }, 403);
    }
    const sid = hlsPathSegMatch[1];
    const encodedU = hlsPathSegMatch[2];
    const evFlag = hlsPathSegMatch[3] === '1' ? '1' : '0';
    const exp = Number(hlsPathSegMatch[4]);
    const sig = hlsPathSegMatch[5];
    const rawRelR = hlsPathSegMatch[6];
    let relR = rawRelR;
    try {
      relR = decodeURIComponent(rawRelR).trim();
    } catch {
      relR = rawRelR.trim();
    }
    const expectedSig = signCfStreamTokenSync(
      sid,
      'hls',
      `pd|${evFlag}|${encodedU}`,
      exp,
      env
    );
    if (!sig || !constantTimeStringEqual(sig, expectedSig)) {
      return jsonResp({ error: 'Invalid segment signature' }, 403);
    }
    if (!Number.isFinite(exp) || Date.now() > exp) {
      return new Response(JSON.stringify({ error: 'Segment link expired' }), {
        status: 403,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-stream-reauth': '1',
          'access-control-expose-headers': 'X-Stream-Reauth',
        },
      });
    }
    if (
      !CF_SAFE_REL_PATH_RE.test(relR) ||
      relR.includes('..') ||
      relR.startsWith('/') ||
      isCfHlsPlaylistUri(relR)
    ) {
      return jsonResp({ error: 'Invalid segment path' }, 400);
    }
    let realSegUrl = '';
    try {
      const upstreamChildUrl = unsealCfUrlTokenSync(encodedU, sid, env);
      const baseObj = new URL('.', upstreamChildUrl);
      const resolvedObj = new URL(relR, baseObj);
      if (
        resolvedObj.origin !== baseObj.origin ||
        resolvedObj.protocol !== 'https:' ||
        !resolvedObj.pathname.startsWith(baseObj.pathname)
      ) {
        return jsonResp({ error: 'Forbidden segment path' }, 403);
      }
      realSegUrl = resolvedObj.toString();
    } catch {
      return jsonResp({ error: 'Invalid segment reference' }, 400);
    }
    return serveCfProxiedHlsSegment(sid, realSegUrl);
  }

  const hlsSegMatch = url.pathname.match(
    /^\/api\/s\/hls\/((?:hls2|ext|live1)_[A-Za-z0-9]+)\/seg$/
  );
  if (hlsSegMatch && (method === 'GET' || method === 'HEAD')) {
    if (!assertCfInternalPlayerRequest(request, url, true)) {
      return jsonResp({ error: 'Direct link access is disabled' }, 403);
    }
    const sid = hlsSegMatch[1];
    const encodedD = (url.searchParams.get('d') || '').trim();
    const encodedB = (url.searchParams.get('b') || '').trim();
    const relR = (url.searchParams.get('r') || '').trim();
    const encodedU = (url.searchParams.get('u') || '').trim();
    const exp = Number(url.searchParams.get('exp') || '0');
    const sig = (url.searchParams.get('sig') || '').trim();

    let realSegUrl = '';
    if (encodedD && relR) {
      const expectedSig = signCfStreamTokenSync(
        sid,
        'hls',
        `segdir|${encodedD}`,
        exp,
        env
      );
      if (!sig || !constantTimeStringEqual(sig, expectedSig)) {
        return jsonResp({ error: 'Invalid segment signature' }, 403);
      }
      if (!Number.isFinite(exp) || Date.now() > exp) {
        return new Response(JSON.stringify({ error: 'Segment link expired' }), {
          status: 403,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            'x-stream-reauth': '1',
            'access-control-expose-headers': 'X-Stream-Reauth',
          },
        });
      }
      if (
        !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,220}$/.test(relR) ||
        relR.includes('..') ||
        relR.startsWith('/') ||
        isCfHlsPlaylistUri(relR)
      ) {
        return jsonResp({ error: 'Invalid segment path' }, 400);
      }
      try {
        const baseUrl = unsealCfUrlTokenSync(encodedD, sid, env);
        const baseObj = new URL(baseUrl);
        const resolvedObj = new URL(relR, baseObj);
        if (
          resolvedObj.origin !== baseObj.origin ||
          resolvedObj.protocol !== 'https:' ||
          !resolvedObj.pathname.startsWith(baseObj.pathname)
        ) {
          return jsonResp({ error: 'Forbidden segment path' }, 403);
        }
        realSegUrl = resolvedObj.toString();
      } catch {
        return jsonResp({ error: 'Invalid segment reference' }, 400);
      }
    } else if (encodedB && relR) {
      const expectedSig = signCfStreamTokenSync(
        sid,
        'hls',
        `seg|${encodedB}|${relR}`,
        exp,
        env
      );
      if (!sig || !constantTimeStringEqual(sig, expectedSig)) {
        return jsonResp({ error: 'Invalid segment signature' }, 403);
      }
      if (!Number.isFinite(exp) || Date.now() > exp) {
        return new Response(JSON.stringify({ error: 'Segment link expired' }), {
          status: 403,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            'x-stream-reauth': '1',
            'access-control-expose-headers': 'X-Stream-Reauth',
          },
        });
      }
      if (
        relR.startsWith('/') ||
        relR.includes('..') ||
        relR.includes('\\') ||
        /^[a-zA-Z]+:/.test(relR)
      ) {
        return jsonResp({ error: 'Invalid segment path' }, 400);
      }
      try {
        const baseUrl = unsealCfUrlTokenSync(encodedB, sid, env);
        const baseObj = new URL(baseUrl);
        const resolvedObj = new URL(relR, baseObj);
        if (resolvedObj.origin !== baseObj.origin || resolvedObj.protocol !== 'https:') {
          return jsonResp({ error: 'Forbidden segment path' }, 403);
        }
        realSegUrl = resolvedObj.toString();
      } catch {
        return jsonResp({ error: 'Invalid segment reference' }, 400);
      }
    } else {
      const expectedSig = signCfStreamTokenSync(sid, 'hls', `seg|${encodedU}`, exp, env);
      if (!encodedU || !sig || !constantTimeStringEqual(sig, expectedSig)) {
        return jsonResp({ error: 'Invalid segment signature' }, 403);
      }
      if (!Number.isFinite(exp) || Date.now() > exp) {
        return new Response(JSON.stringify({ error: 'Segment link expired' }), {
          status: 403,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            'x-stream-reauth': '1',
            'access-control-expose-headers': 'X-Stream-Reauth',
          },
        });
      }
      try {
        realSegUrl = unsealCfUrlTokenSync(encodedU, sid, env);
      } catch {
        return jsonResp({ error: 'Invalid segment reference' }, 400);
      }
    }
    return serveCfProxiedHlsSegment(sid, realSegUrl);
  }

  if (url.pathname === '/api/viewers' && method === 'GET') {
    const dbUrl = getCfFirebaseDatabaseUrl(env);
    if (dbUrl && Date.now() >= cfRtdbViewerDisabledUntil) {
      try {
        const res = await fetch(`${dbUrl}/live_viewer_counts_v2.json`, {
          signal: AbortSignal.timeout(3000),
        });
        if (res.ok) {
          const raw = (await res.json()) as Record<string, { c?: unknown; t?: unknown }> | null;
          const now = Date.now();
          const counts: Record<string, number> = {};
          for (const id of validStreamIds) {
            counts[id] = 0;
          }
          if (raw && typeof raw === 'object') {
            for (const [sid, entry] of Object.entries(raw)) {
              if (!validStreamIds.has(sid) || !entry || typeof entry !== 'object') continue;
              const c = typeof entry.c === 'number' && entry.c >= 0 ? Math.floor(entry.c) : 0;
              const t = typeof entry.t === 'number' ? entry.t : 0;
              counts[sid] = t > 1_700_000_000_000 && t <= now + 15_000 && now - t <= 270_000 ? c : 0;
            }
          }
          return jsonResp({ counts });
        }
        if (res.status === 404 || res.status === 401 || res.status === 403) {
          cfRtdbViewerDisabledUntil = Date.now() + 5 * 60_000;
        }
      } catch {
        // Fall through to worker memory
      }
    }
    return jsonResp({ counts: computeCfViewerCounts() });
  }

  if (url.pathname === '/api/viewers/heartbeat' && method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      streamId?: unknown;
      viewerId?: unknown;
    };
    const streamId = typeof body.streamId === 'string' ? body.streamId.trim() : '';
    const viewerId = typeof body.viewerId === 'string' ? body.viewerId.trim().slice(0, 80) : '';
    if (!validStreamIds.has(streamId) || !viewerId) {
      return jsonResp({ error: 'Invalid streamId or viewerId' }, 400);
    }
    cfViewers.set(viewerId, { streamId, lastSeen: Date.now() });
    const dbUrl = getCfFirebaseDatabaseUrl(env);
    if (dbUrl && Date.now() >= cfRtdbViewerDisabledUntil) {
      try {
        const beatRes = await fetch(
          `${dbUrl}/live_viewers_v2/${encodeURIComponent(streamId)}/${toCfRtdbKey(viewerId)}.json`,
          {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ '.sv': 'timestamp' }),
            signal: AbortSignal.timeout(3000),
          }
        );
        if (beatRes.status === 404 || beatRes.status === 401 || beatRes.status === 403) {
          cfRtdbViewerDisabledUntil = Date.now() + 5 * 60_000;
        } else if (beatRes.ok) {
          const countsRes = await fetch(`${dbUrl}/live_viewer_counts_v2.json`, {
            signal: AbortSignal.timeout(3000),
          });
          if (countsRes.ok) {
            const raw = (await countsRes.json()) as Record<string, { c?: unknown }> | null;
            const counts: Record<string, number> = {};
            for (const id of validStreamIds) counts[id] = 0;
            if (raw && typeof raw === 'object') {
              for (const [sid, entry] of Object.entries(raw)) {
                if (validStreamIds.has(sid) && entry && typeof entry.c === 'number' && entry.c >= 0) {
                  counts[sid] = Math.floor(entry.c);
                }
              }
            }
            if ((counts[streamId] ?? 0) === 0) counts[streamId] = 1;
            return jsonResp({ counts });
          }
        }
      } catch {
        // Fall through to worker memory
      }
    }
    return jsonResp({ counts: computeCfViewerCounts() });
  }

  if (url.pathname === '/api/live-chat/admin/verify' && method === 'POST') {
    const configuredCode = (env.LIVE_CHAT_ADMIN_CODE || '').trim();
    if (!configuredCode) {
      return jsonResp({ error: 'Admin code is not configured (set LIVE_CHAT_ADMIN_CODE).' }, 503);
    }
    const body = (await request.json().catch(() => ({}))) as {
      code?: unknown;
      displayName?: unknown;
    };
    const submitted = typeof body.code === 'string' ? body.code.trim() : '';
    if (!submitted || !(await constantTimeSha256Equal(submitted, configuredCode))) {
      return jsonResp({ error: 'Incorrect admin code.' }, 403);
    }
    const displayName = sanitizeCfName(body.displayName) || 'Admin';
    const adminToken = await signCfAdminToken(displayName, env);
    return jsonResp({ ok: true, adminToken, displayName });
  }

  if (url.pathname === '/api/live-chat/moderators' && method === 'GET') {
    const moderators = await fetchCfModerators(env);
    return jsonResp({ moderators });
  }

  if (url.pathname === '/api/live-chat/moderators' && method === 'POST') {
    const adminAuth = await verifyCfAdminToken(request.headers.get('authorization'), env);
    if (!adminAuth.valid) {
      return jsonResp({ error: 'Admin authorization required.' }, 403);
    }
    const body = (await request.json().catch(() => ({}))) as {
      name?: unknown;
      viewerId?: unknown;
    };
    const name = sanitizeCfName(body.name);
    if (!name) {
      return jsonResp({ error: 'Moderator name is required.' }, 400);
    }
    const viewerId = isPersonalCfModViewerId(body.viewerId)
      ? body.viewerId.trim().slice(0, 80)
      : undefined;
    const mod: LiveChatModerator = {
      key: name.toLowerCase(),
      name,
      ...(viewerId ? { viewerId } : {}),
      addedAt: Date.now(),
      addedBy: adminAuth.displayName,
    };
    await upsertCfModerator(mod, env);
    const moderators = await fetchCfModerators(env);
    return jsonResp({ ok: true, moderators }, 201);
  }

  if (url.pathname.startsWith('/api/live-chat/moderators/') && method === 'DELETE') {
    const adminAuth = await verifyCfAdminToken(request.headers.get('authorization'), env);
    if (!adminAuth.valid) {
      return jsonResp({ error: 'Admin authorization required.' }, 403);
    }
    const key = decodeURIComponent(url.pathname.slice('/api/live-chat/moderators/'.length))
      .trim()
      .toLowerCase();
    if (!key) {
      return jsonResp({ error: 'Moderator key required.' }, 400);
    }
    await deleteCfModerator(key, env);
    const moderators = await fetchCfModerators(env);
    return jsonResp({ ok: true, moderators });
  }

  if (url.pathname === '/api/live-chat/profile' && method === 'GET') {
    const cookies = parseCfRequestCookies(request.headers.get('cookie'));
    const cookieProfileRaw =
      cookies.collabextra_live_chat_profile || cookies.collabextra_live_chat_profile_p;
    let cookieProfile: LiveChatProfile | null = null;
    if (cookieProfileRaw) {
      try {
        const parsed = JSON.parse(cookieProfileRaw) as Partial<LiveChatProfile>;
        const cleanName = sanitizeCfName(parsed.name);
        const cleanId =
          typeof parsed.viewerId === 'string' && /^[a-zA-Z0-9_-]{8,80}$/.test(parsed.viewerId.trim())
            ? parsed.viewerId.trim()
            : '';
        if (cleanName && cleanId) {
          cookieProfile = {
            viewerId: cleanId,
            name: cleanName,
            locked: true,
            savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : Date.now(),
          };
        }
      } catch {
        // Ignore malformed cookie profile
      }
    }

    const queryViewerId = (url.searchParams.get('viewerId') || '').trim();
    const validQueryVid = /^[a-zA-Z0-9_-]{8,80}$/.test(queryViewerId) ? queryViewerId : '';
    const cookieVid =
      cookies.collabextra_live_viewer_id || cookies.collabextra_live_viewer_id_p || '';
    const validCookieVid = /^[a-zA-Z0-9_-]{8,80}$/.test(cookieVid) ? cookieVid : '';

    const lookupId = cookieProfile?.viewerId || validCookieVid || validQueryVid;
    let found = lookupId ? await fetchCfProfile(lookupId, env) : null;
    if (!found && cookieProfile) {
      found = cookieProfile;
      await saveCfProfile(cookieProfile, env);
    }
    if (found) {
      return new Response(JSON.stringify({ profile: found }), {
        status: 200,
        headers: buildCfProfileHeaders(url, found),
      });
    }
    return jsonResp({ profile: null });
  }

  if (url.pathname === '/api/live-chat/profile' && method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      viewerId?: unknown;
      name?: unknown;
      savedAt?: unknown;
    };
    const rawViewerId = typeof body.viewerId === 'string' ? body.viewerId.trim() : '';
    const viewerId = /^[a-zA-Z0-9_-]{8,80}$/.test(rawViewerId) ? rawViewerId : '';
    const name = sanitizeCfName(body.name);
    if (!viewerId || !name) {
      return jsonResp({ error: 'Valid viewerId and display name are required.' }, 400);
    }
    if (containsBlockedProfanity(name)) {
      return jsonResp({ error: 'Display name contains blocked words.' }, 400);
    }

    const existing = await fetchCfProfile(viewerId, env);
    const profile: LiveChatProfile = existing || {
      viewerId,
      name,
      locked: true,
      savedAt: typeof body.savedAt === 'number' && Number.isFinite(body.savedAt) ? body.savedAt : Date.now(),
    };
    if (!existing) {
      await saveCfProfile(profile, env);
    }
    return new Response(JSON.stringify({ ok: true, profile }), {
      status: 200,
      headers: buildCfProfileHeaders(url, profile),
    });
  }

  if (url.pathname === '/api/live-chat/messages' && method === 'GET') {
    const streamId = (url.searchParams.get('streamId') || '').trim();
    if (!validStreamIds.has(streamId)) {
      return jsonResp({ error: 'Unknown live stream' }, 400);
    }
    const viewerId = (url.searchParams.get('viewerId') || '').trim();
    const viewerName = sanitizeCfName(url.searchParams.get('name') || '');
    const [messages, moderators] = await Promise.all([
      fetchCfMessages(streamId, env),
      fetchCfModerators(env),
    ]);
    const cleanViewerId = isPersonalCfModViewerId(viewerId) ? viewerId : '';
    const isMod = moderators.some(
      (m) =>
        (Boolean(cleanViewerId) && isPersonalCfModViewerId(m.viewerId) && m.viewerId === cleanViewerId) ||
        (Boolean(viewerName) && m.key === viewerName.toLowerCase())
    );
    return jsonResp({ messages, moderators, isMod });
  }

  if (url.pathname === '/api/live-chat/messages' && method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      streamId?: unknown;
      viewerId?: unknown;
      senderName?: unknown;
      text?: unknown;
      replyTo?: { id?: unknown; senderName?: unknown; text?: unknown };
    };
    const streamId = typeof body.streamId === 'string' ? body.streamId.trim() : '';
    if (!validStreamIds.has(streamId)) {
      return jsonResp({ error: 'Unknown live stream' }, 400);
    }
    const adminAuth = await verifyCfAdminToken(request.headers.get('authorization'), env);
    const viewerId =
      typeof body.viewerId === 'string' && body.viewerId.trim()
        ? body.viewerId.trim().slice(0, 80)
        : 'anon';
    const senderName = adminAuth.valid
      ? adminAuth.displayName
      : sanitizeCfName(body.senderName);
    const cleanText = sanitizeCfText(body.text);

    if (!senderName || !cleanText) {
      return jsonResp({ error: 'Name and message text are required.' }, 400);
    }
    if (!adminAuth.valid && containsBlockedProfanity(senderName)) {
      return jsonResp({ error: 'Display name contains blocked words.' }, 400);
    }
    if (containsBlockedProfanity(cleanText)) {
      return jsonResp({ error: 'Message blocked: inappropriate language is not allowed.' }, 400);
    }

    const now = Date.now();
    const prevAt = cfRateLimit.get(viewerId) || 0;
    if (!adminAuth.valid && now - prevAt < 1000) {
      return jsonResp({ error: 'Slow down a moment before sending again.' }, 429);
    }
    cfRateLimit.set(viewerId, now);

    const [moderators, existingMsgs] = await Promise.all([
      fetchCfModerators(env),
      fetchCfMessages(streamId, env),
    ]);
    const cleanModId = isPersonalCfModViewerId(viewerId) ? viewerId : '';
    const isMod = moderators.some(
      (m) =>
        (Boolean(cleanModId) && isPersonalCfModViewerId(m.viewerId) && m.viewerId === cleanModId) ||
        m.key === senderName.toLowerCase()
    );
    const role: ChatRole = adminAuth.valid ? 'admin' : isMod ? 'moderator' : 'viewer';

    let replyTo: LiveChatReplyRef | undefined;
    let replyToTelegramMessageId: number | undefined;
    const rawReplyId =
      body.replyTo && typeof (body.replyTo as { messageId?: unknown; id?: unknown }).messageId === 'string'
        ? (body.replyTo as { messageId: string }).messageId
        : body.replyTo && typeof body.replyTo.id === 'string'
          ? body.replyTo.id
          : '';
    if (body.replyTo && rawReplyId) {
      const rName = sanitizeCfName(body.replyTo.senderName);
      const rText = sanitizeCfText(body.replyTo.text).slice(0, 120);
      if (rName && rText) {
        replyTo = { messageId: rawReplyId.slice(0, 64), senderName: rName, text: rText };
      }
      const parentMsg = existingMsgs.find((m) => m.id === rawReplyId);
      if (typeof parentMsg?.telegramMessageId === 'number') {
        replyToTelegramMessageId = parentMsg.telegramMessageId;
      }
    }

    const lastTs = existingMsgs.length > 0 ? existingMsgs[existingMsgs.length - 1].createdAt : 0;
    const createdAt = now <= lastTs ? lastTs + 1 : now;

    const randomHex = toBase64Url(crypto.getRandomValues(new Uint8Array(6)));
    const message: LiveChatMessage = {
      id: `m_${createdAt.toString(36)}_${randomHex}`,
      streamId,
      viewerId: adminAuth.valid ? 'admin' : viewerId,
      senderName,
      role,
      text: cleanText,
      ...(replyTo ? { replyTo } : {}),
      createdAt,
    };

    const tgMsgId = await sendTelegramGroupMessage(message, env, replyToTelegramMessageId);
    if (tgMsgId) {
      message.telegramMessageId = tgMsgId;
    }
    await persistCfMessage(message, env);
    return jsonResp({ ok: true, message }, 201);
  }

  if (url.pathname.startsWith('/api/live-chat/messages/') && method === 'DELETE') {
    const streamId = (url.searchParams.get('streamId') || '').trim();
    const messageId = decodeURIComponent(
      url.pathname.slice('/api/live-chat/messages/'.length)
    ).trim();
    if (!validStreamIds.has(streamId) || !messageId) {
      return jsonResp({ error: 'Invalid streamId or messageId' }, 400);
    }
    const body = (await request.json().catch(() => ({}))) as {
      viewerId?: unknown;
      senderName?: unknown;
    };
    const adminAuth = await verifyCfAdminToken(request.headers.get('authorization'), env);
    const rawViewerId =
      typeof body.viewerId === 'string' && body.viewerId.trim()
        ? body.viewerId.trim()
        : (url.searchParams.get('viewerId') || '').trim();
    const viewerId = isPersonalCfModViewerId(rawViewerId) ? rawViewerId : '';
    const senderName = sanitizeCfName(
      typeof body.senderName === 'string' && body.senderName.trim()
        ? body.senderName
        : url.searchParams.get('senderName') || ''
    );
    const moderators = await fetchCfModerators(env);
    const isMod = moderators.some(
      (m) =>
        (Boolean(viewerId) && isPersonalCfModViewerId(m.viewerId) && m.viewerId === viewerId) ||
        (Boolean(senderName) && m.key === senderName.toLowerCase())
    );
    if (!adminAuth.valid && !isMod) {
      return jsonResp({ error: 'Only admin or moderators can delete messages.' }, 403);
    }

    const existingMsgs = await fetchCfMessages(streamId, env);
    const target = existingMsgs.find((m) => m.id === messageId);
    if (target && !adminAuth.valid && target.role === 'admin') {
      return jsonResp({ error: 'Moderators cannot delete admin messages.' }, 403);
    }

    const removed = await deleteCfMessageStore(streamId, messageId, env);
    if (removed?.telegramMessageId) {
      await deleteTelegramGroupMessage(removed.telegramMessageId, env);
    }
    return jsonResp({ ok: true });
  }

  if (url.pathname === '/api/live-chat/telegram-webhook' && method === 'POST') {
    const expectedSecret = (env.TELEGRAM_WEBHOOK_SECRET || '').trim();
    if (expectedSecret) {
      const provided = (request.headers.get('x-telegram-bot-api-secret-token') || '').trim();
      if (!provided || !(await constantTimeSha256Equal(provided, expectedSecret))) {
        return jsonResp({ error: 'Invalid webhook secret' }, 403);
      }
    }
    const update = (await request.json().catch(() => null)) as {
      message?: {
        message_id?: number;
        chat?: { id?: number | string };
        from?: { is_bot?: boolean; first_name?: string; username?: string };
        text?: string;
        reply_to_message?: { message_id?: number; text?: string };
      };
    } | null;

    const tgMsg = update?.message;
    const rawGroupId = (env.TELEGRAM_GROUP_ID || '').trim();
    const migratedId = cfMigratedTelegramGroupId;
    const incomingChatId = String(tgMsg?.chat?.id ?? '');
    const chatMatches =
      (!rawGroupId && !migratedId) ||
      (rawGroupId && incomingChatId === rawGroupId) ||
      (migratedId && incomingChatId === migratedId);

    if (tgMsg?.text && !tgMsg.from?.is_bot && chatMatches) {
      const cleanText = sanitizeCfText(tgMsg.text);
      const senderName = sanitizeCfName(tgMsg.from?.first_name || tgMsg.from?.username || 'Telegram') || 'Telegram';
      const liveStreams = INITIAL_LIVE_STREAMS.filter((s) => Boolean(s.isLive));
      let targetStreamId =
        liveStreams.find((s) => !s.isOffline)?.id || liveStreams[0]?.id || '';
      let replyTo: LiveChatReplyRef | undefined;

      if (typeof tgMsg.reply_to_message?.message_id === 'number') {
        const replyTgId = tgMsg.reply_to_message.message_id;
        for (const s of liveStreams) {
          const list = await fetchCfMessages(s.id, env);
          const matched = list.find((m) => m.telegramMessageId === replyTgId);
          if (matched) {
            targetStreamId = s.id;
            replyTo = {
              messageId: matched.id,
              senderName: matched.senderName,
              text: matched.text.slice(0, 90),
            };
            break;
          }
        }
      }

      if (cleanText && !containsBlockedProfanity(cleanText) && validStreamIds.has(targetStreamId)) {
        const now = Date.now();
        const chatMsg: LiveChatMessage = {
          id: `m_${now.toString(36)}_tg_${tgMsg.message_id || '0'}`,
          streamId: targetStreamId,
          viewerId: 'telegram-group',
          senderName: `${senderName} (TG)`,
          role: 'telegram',
          text: cleanText,
          ...(replyTo ? { replyTo } : {}),
          telegramMessageId: tgMsg.message_id,
          createdAt: now,
        };
        await persistCfMessage(chatMsg, env);
      }
    }
    return jsonResp({ ok: true });
  }

  return null;
}

function injectMetaTagsIntoHtml(html: string, tagsHtml: string): string {
  const block = `<!-- SEO_META_START -->\n    ${tagsHtml}\n    <!-- SEO_META_END -->`;
  if (/<!--\s*SEO_META_START\s*-->[\s\S]*?<!--\s*SEO_META_END\s*-->/.test(html)) {
    return html.replace(/<!--\s*SEO_META_START\s*-->[\s\S]*?<!--\s*SEO_META_END\s*-->/, block);
  }
  const stripped = html
    .replace(/<title>[\s\S]*?<\/title>/gi, '')
    .replace(/<meta[^>]+name=["']description["'][^>]*>/gi, '')
    .replace(/<meta[^>]+property=["']og:[^"']+["'][^>]*>/gi, '')
    .replace(/<meta[^>]+name=["']twitter:[^"']+["'][^>]*>/gi, '')
    .replace(/<link[^>]+rel=["']canonical["'][^>]*>/gi, '')
    .replace(/<script[^>]+type=["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/gi, '');
  return stripped.replace(/<\/head>/i, `  ${block}\n  </head>`);
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();

    if (url.pathname.startsWith('/api/')) {
      try {
        const proxied = await proxyShareOrThumbApi(request, url, env);
        if (proxied) {
          return proxied;
        }
        const cfHandled = await handleCloudflareLiveApi(request, url, env);
        if (cfHandled) {
          return cfHandled;
        }
        return env.ASSETS.fetch(request);
      } catch {
        return jsonResp({ error: 'Temporary gateway error' }, 502);
      }
    }

    if (
      (method !== 'GET' && method !== 'HEAD') ||
      (url.pathname !== '/index.html' && /\.[a-z0-9]{1,8}$/i.test(url.pathname))
    ) {
      return env.ASSETS.fetch(request);
    }

    // Fetch "/" (never "/index.html") because Cloudflare Pages pretty-URLs redirects "/index.html" -> "/" with 308
    let assetRes = await env.ASSETS.fetch(
      new Request(new URL('/', url.origin).toString(), { method: 'GET' })
    );
    if (assetRes.status >= 300 && assetRes.status < 400) {
      const loc = assetRes.headers.get('location');
      if (loc) {
        assetRes = await env.ASSETS.fetch(
          new Request(new URL(loc, url.origin).toString(), { method: 'GET' })
        );
      }
    }
    const contentType = assetRes.headers.get('content-type') || '';
    if (!assetRes.ok || !contentType.includes('text/html')) {
      return assetRes;
    }

    const s = (url.searchParams.get('s') || '').trim();
    const auth = (url.searchParams.get('auth') || '').trim();
    const rawId = (url.searchParams.get('id') || '').trim();
    const rawPage = (url.searchParams.get('page') || '').trim();

    let matchedVideo: VideoItem | null = null;
    let startSeconds: number | undefined;
    let shareThumbnailUrl: string | undefined;
    let page: AppView = 'welcome';

    if (s && auth) {
      const secretSeed = (env.SHARE_LINK_SECRET || '').trim() || DEFAULT_SHARE_KEY_SEED;
      let resolved: { video: VideoItem; startSeconds?: number; thumbnailUrl?: string } | null = null;
      if (s.startsWith('c1.')) {
        resolved = await resolveFallbackC1Token(s, auth);
      } else {
        resolved =
          (await resolveViaEdgeProxy(s, auth, env, url.origin)) ??
          (await resolveServerTokenLocally(s, auth, secretSeed, url.origin));
      }
      if (resolved) {
        matchedVideo = resolved.video;
        startSeconds = resolved.startSeconds;
        if (typeof resolved.thumbnailUrl === 'string' && resolved.thumbnailUrl.trim()) {
          shareThumbnailUrl = resolved.thumbnailUrl.trim();
        }
        page = 'watch';
      }
    } else if (rawId) {
      matchedVideo = findCatalogVideo(rawId);
      if (matchedVideo) {
        page = 'watch';
        const rawT = Number.parseInt(url.searchParams.get('t') || '0', 10);
        if (Number.isSafeInteger(rawT) && rawT > 0) {
          startSeconds = rawT;
        }
      }
    } else if (rawPage === 'live' || rawPage === 'welcome') {
      page = rawPage;
    }

    const needsLiveThumbnails =
      page === 'live' || Boolean(matchedVideo?.isLive && !shareThumbnailUrl);
    const liveThumbnails = needsLiveThumbnails
      ? await fetchEdgeLiveThumbnails(env, url.origin)
      : undefined;

    const meta = buildPageMetadata({
      page,
      video: matchedVideo,
      origin: url.origin,
      requestUrl: `${url.pathname}${url.search}`,
      startSeconds,
      liveThumbnails,
      shareThumbnailUrl,
    });
    const html = await assetRes.text();
    const injected = injectMetaTagsIntoHtml(html, renderMetaTagsHtml(meta));

    const headers = new Headers(assetRes.headers);
    headers.set('content-type', 'text/html; charset=utf-8');
    headers.set('cache-control', 'no-store, max-age=0');
    headers.delete('content-length');
    return new Response(method === 'HEAD' ? null : injected, {
      status: assetRes.status,
      headers,
    });
  },
};
