import { ArrowRight, Check, Eye, Forward, Loader2, Play, WifiOff } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { subscribeLiveViewerCounts } from '../services/viewerStats';
import { VideoItem } from '../types/media';
import {
  fetchServerLiveThumbnails,
  getLiveThumbnailsSnapshot,
  subscribeLiveThumbnails,
} from '../utils/liveThumbnails';
import { DEFAULT_SOCIAL_IMAGE, resolveSocialShareImageUrl } from '../utils/seoMetadata';
import { copyTextToClipboard, createAuthenticatedShareUrl } from '../utils/shareLink';
import { LiveStreamSnapshotThumbnail } from './LiveStreamSnapshotThumbnail';

interface LiveViewProps {
  streams: VideoItem[];
  onSelectStream: (stream: VideoItem) => void;
}

interface InfoCardItem {
  id: string;
  index: string;
  title: string;
  summary: string;
  eyebrow: string;
  body: string[];
}

function CloseSolidIcon() {
  return (
    <svg viewBox="0 0 20 20" fill="currentColor" className="w-5 h-5" aria-hidden="true">
      <path d="M6.28 5.22a.75.75 0 0 0-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 1 0 1.06 1.06L10 11.06l3.72 3.72a.75.75 0 1 0 1.06-1.06L11.06 10l3.72-3.72a.75.75 0 0 0-1.06-1.06L10 8.94 6.28 5.22Z" />
    </svg>
  );
}

const INFO_CARDS: InfoCardItem[] = [
  {
    id: 'about-collab-extra',
    index: '01.',
    title: 'About CollabEXTRA',
    summary:
      'Accessible only to viewers in selected countries who cannot directly access iWant.',
    eyebrow: 'About',
    body: [
      'CollabEXTRA is an independent, fan-made website created for viewers in selected countries and regions who cannot directly access iWant, providing a convenient way to watch PBB EXTRA live broadcasts in one place.',
      'This website is intended solely for viewers outside directly supported iWant territories who want to follow PBB EXTRA live moments without regional access barriers.',
      'CollabEXTRA is not affiliated with, endorsed by, sponsored by, or officially connected to Pinoy Big Brother (PBB), ABS-CBN, iWant, or any of their subsidiaries or partners.',
      'We do not claim ownership of any third-party content featured on this website. All respective rights, trademarks, and content belong to their original owners and copyright holders.',
      'Thank you for visiting CollabEXTRA!',
    ],
  },
  {
    id: 'live-playback-info',
    index: '02.',
    title: 'Live Playback Information',
    summary: 'HD live streaming, audio controls, stream availability, and troubleshooting tips.',
    eyebrow: 'Live Playback',
    body: [
      'CollabEXTRA streams the PBB EXTRA live broadcast in up to 1080p HD with real-time viewer chat, quality selection, Picture-in-Picture, and instant link sharing.',
      'Live streams start muted for smooth browser autoplay — tap or click the player or volume icon to unmute audio. Live availability follows the active broadcast schedule and will show offline when no broadcast is airing.',
      'If you experience buffering, loading delays, or sudden disconnections, this may be due to upstream broadcast stability or network conditions. Use the player retry button or refresh the page to reconnect.',
      'Thank you for watching with CollabEXTRA!',
    ],
  },
];

export function LiveView({ streams, onSelectStream }: LiveViewProps) {
  const [liveCounts, setLiveCounts] = useState<Record<string, number>>({});
  const [liveThumbnails, setLiveThumbnails] = useState<Record<string, string>>(() =>
    getLiveThumbnailsSnapshot()
  );
  const [shareStates, setShareStates] = useState<
    Record<string, 'idle' | 'loading' | 'copied' | 'error'>
  >({});
  const [selectedInfo, setSelectedInfo] = useState<InfoCardItem | null>(null);
  const shareTimersRef = useRef<Record<string, number>>({});
  const captureCallbacksRef = useRef<Record<string, () => Promise<string | null>>>({});

  useEffect(() => {
    const unsubCounts = subscribeLiveViewerCounts(setLiveCounts);
    const unsubThumbs = subscribeLiveThumbnails(setLiveThumbnails);
    void fetchServerLiveThumbnails();
    return () => {
      unsubCounts();
      unsubThumbs();
    };
  }, []);

  useEffect(() => {
    const timers = shareTimersRef.current;
    return () => {
      for (const timerId of Object.values(timers)) {
        window.clearTimeout(timerId);
      }
    };
  }, []);

  useEffect(() => {
    if (!selectedInfo) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSelectedInfo(null);
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [selectedInfo]);

  const handleRegisterCapture = useCallback(
    (streamId: string, captureFn: (() => Promise<string | null>) | null) => {
      if (captureFn) {
        captureCallbacksRef.current[streamId] = captureFn;
      } else {
        delete captureCallbacksRef.current[streamId];
      }
    },
    []
  );

  const handleShareCard = async (stream: VideoItem) => {
    if (stream.isOffline || shareStates[stream.id] === 'loading') return;

    setShareStates((prev) => ({ ...prev, [stream.id]: 'loading' }));
    try {
      const capturedDataUrl = (await captureCallbacksRef.current[stream.id]?.()) ?? null;
      const shareUrl = await createAuthenticatedShareUrl(stream, {
        thumbnailDataUrl: capturedDataUrl,
      });
      const copied = await copyTextToClipboard(shareUrl);
      setShareStates((prev) => ({ ...prev, [stream.id]: copied ? 'copied' : 'error' }));
    } catch {
      setShareStates((prev) => ({ ...prev, [stream.id]: 'error' }));
    }

    if (shareTimersRef.current[stream.id]) {
      window.clearTimeout(shareTimersRef.current[stream.id]);
    }
    shareTimersRef.current[stream.id] = window.setTimeout(() => {
      setShareStates((prev) => ({ ...prev, [stream.id]: 'idle' }));
      delete shareTimersRef.current[stream.id];
    }, 2200);
  };

  const currentOrigin = typeof window !== 'undefined' ? window.location.origin : '';

  return (
    <div className="space-y-8 sm:space-y-10 lg:space-y-12">
      {/* Header */}
      <section className="flex items-baseline justify-between gap-4 border-b border-[#E4E4DF] dark:border-[#2C2C28] pb-3 sm:pb-4">
        <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-[#161614] dark:text-[#F3F3EF]">
          Live
        </h1>
        <span className="text-xs sm:text-sm font-medium text-[#6B6B66] dark:text-[#A3A39D] tabular-nums">
          {streams.length} {streams.length === 1 ? 'channel' : 'channels'}
        </span>
      </section>

      {/* Live Stream Grid / Featured Single Channel */}
      {streams.length === 0 ? (
        <div className="bg-white dark:bg-[#1A1A18] border border-[#E4E4DF] dark:border-[#2C2C28] rounded-xl p-8 sm:p-10 text-center">
          <p className="text-sm font-medium text-[#161614] dark:text-[#F3F3EF]">
            No live streams available yet.
          </p>
        </div>
      ) : (
        <div
          className={
            streams.length === 1
              ? 'grid grid-cols-1 gap-6'
              : 'grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-5 lg:gap-6'
          }
        >
          {streams.map((stream) => {
            const isSingle = streams.length === 1;
            const isOffline = Boolean(stream.isOffline);
            const viewerCount = liveCounts[stream.id] ?? 0;
            const shareState = shareStates[stream.id] ?? 'idle';
            const cardUrl = currentOrigin
              ? `${currentOrigin}/?page=live&id=${encodeURIComponent(stream.id)}`
              : `/?page=live&id=${encodeURIComponent(stream.id)}`;
            const rawCardThumb =
              (!isOffline && liveThumbnails[stream.id]) ||
              stream.thumbnailSrc ||
              DEFAULT_SOCIAL_IMAGE;
            const cardThumbnailUrl = resolveSocialShareImageUrl(
              rawCardThumb,
              currentOrigin || undefined
            );

            return (
              <article
                key={stream.id}
                itemScope
                itemType="https://schema.org/VideoObject"
                aria-disabled={isOffline ? 'true' : undefined}
                className={`${
                  isSingle ? 'grid grid-cols-1 lg:grid-cols-12 items-stretch' : 'flex flex-col'
                } bg-white dark:bg-[#1A1A18] border border-[#E4E4DF] dark:border-[#2C2C28] rounded-2xl overflow-hidden transition-colors duration-150 ${
                  isOffline ? 'opacity-80 select-none cursor-not-allowed' : ''
                }`}
              >
                <meta itemProp="name" content={stream.title} />
                <meta itemProp="description" content={stream.description} />
                <meta itemProp="url" content={cardUrl} />
                <meta itemProp="thumbnailUrl" content={cardThumbnailUrl} />

                {/* Live Snapshot Thumbnail (display only) */}
                <div
                  className={`relative w-full aspect-video bg-[#1E1E1B] overflow-hidden ${
                    isSingle ? 'lg:col-span-7' : ''
                  }`}
                >
                  <LiveStreamSnapshotThumbnail
                    stream={stream}
                    intervalMs={60_000}
                    onRegisterCapture={handleRegisterCapture}
                  />

                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/65 via-transparent to-transparent z-20"
                  />

                  <div className="pointer-events-none absolute inset-x-0 bottom-0 z-20 px-3.5 py-2.5 flex items-end justify-between gap-2">
                    <span className="text-[11px] font-medium text-white/90 tracking-wide">
                      {stream.resolution}
                    </span>
                    <span
                      className={`inline-flex items-center gap-1.5 text-[11px] font-semibold ${
                        isOffline ? 'text-white/60' : 'text-white'
                      }`}
                    >
                      <span
                        className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                          isOffline
                            ? 'bg-white/40'
                            : viewerCount > 0
                              ? 'bg-red-500 animate-pulse'
                              : 'bg-white/70'
                        }`}
                      />
                      <span>{isOffline ? 'Offline' : 'Live'}</span>
                    </span>
                  </div>
                </div>

                {/* Card Body */}
                <div
                  className={`flex-1 flex flex-col justify-between gap-4 ${
                    isSingle ? 'lg:col-span-5 p-5 sm:p-6 lg:p-8' : 'p-4 sm:p-5'
                  }`}
                >
                  <div className="space-y-2">
                    <h2
                      className={`font-display font-bold tracking-tight text-[#161614] dark:text-[#F3F3EF] leading-snug text-balance ${
                        isSingle ? 'text-xl sm:text-2xl' : 'text-base sm:text-lg'
                      }`}
                    >
                      {stream.title}
                    </h2>
                    {isSingle && (
                      <p className="text-xs sm:text-sm text-[#64645E] dark:text-[#A3A39B] leading-relaxed">
                        Watch the {stream.title} live broadcast in real time with viewer chat, quality controls, and instant sharing.
                      </p>
                    )}

                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs font-medium text-[#6B6B66] dark:text-[#A3A39D] tabular-nums">
                      {isOffline ? (
                        <span className="inline-flex items-center gap-1.5">
                          <WifiOff className="w-3.5 h-3.5 shrink-0" />
                          <span>Stream offline</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5">
                          <span
                            className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                              viewerCount > 0
                                ? 'bg-red-500 animate-pulse'
                                : 'bg-[#A3A39D] dark:bg-[#5A5A54]'
                            }`}
                          />
                          <Eye className="w-3.5 h-3.5 shrink-0" />
                          <span>{viewerCount.toLocaleString()} watching</span>
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Card Actions */}
                  <div className="pt-3 border-t border-[#E4E4DF]/80 dark:border-[#2C2C28]/80 flex items-center justify-between gap-3">
                    <button
                      type="button"
                      disabled={isOffline}
                      onClick={() => {
                        if (!isOffline) {
                          onSelectStream(stream);
                        }
                      }}
                      className={
                        isOffline
                          ? 'inline-flex items-center justify-center gap-2 h-9 px-4 rounded-lg bg-[#E4E4DF] dark:bg-[#2C2C28] text-[#6B6B66] dark:text-[#A3A39D] text-xs font-semibold whitespace-nowrap shrink-0 cursor-not-allowed pointer-events-none'
                          : 'inline-flex items-center justify-center gap-2 h-9 px-4 rounded-lg bg-[#161614] dark:bg-[#F3F3EF] text-white dark:text-[#161614] text-xs font-semibold hover:bg-[#2C2C28] dark:hover:bg-[#E4E4DF] transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1D4ED8]'
                      }
                    >
                      {isOffline ? (
                        <>
                          <WifiOff className="w-3.5 h-3.5 shrink-0" />
                          <span>Stream Offline</span>
                        </>
                      ) : (
                        <>
                          <Play className="w-3.5 h-3.5 fill-current shrink-0" />
                          <span>Watch Now</span>
                        </>
                      )}
                    </button>

                    <button
                      type="button"
                      disabled={isOffline || shareState === 'loading'}
                      onClick={() => void handleShareCard(stream)}
                      aria-label={
                        isOffline
                          ? `${stream.title} is offline`
                          : shareState === 'copied'
                            ? `Link copied for ${stream.title}`
                            : `Share ${stream.title}`
                      }
                      title={
                        isOffline
                          ? 'Stream is offline'
                          : shareState === 'copied'
                            ? 'Link copied!'
                            : shareState === 'error'
                              ? 'Failed to copy link'
                              : 'Share live stream link'
                      }
                      className={`inline-flex items-center justify-center gap-1.5 min-h-[36px] px-1 bg-transparent border-0 text-xs font-medium transition-colors duration-150 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1D4ED8] ${
                        isOffline
                          ? 'text-[#64645E] dark:text-[#A3A39B] opacity-40 cursor-not-allowed pointer-events-none'
                          : shareState === 'copied'
                            ? 'cursor-pointer disabled:opacity-60 text-emerald-600 dark:text-emerald-400'
                            : shareState === 'error'
                              ? 'cursor-pointer disabled:opacity-60 text-amber-600 dark:text-amber-400'
                              : 'cursor-pointer disabled:opacity-60 text-[#64645E] dark:text-[#A3A39B] hover:text-[#161614] dark:hover:text-[#F3F3EF]'
                      }`}
                    >
                      {shareState === 'loading' ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                          <span>Sharing...</span>
                        </>
                      ) : shareState === 'copied' ? (
                        <>
                          <Check className="w-4 h-4 shrink-0" />
                          <span>Copied</span>
                        </>
                      ) : shareState === 'error' ? (
                        <>
                          <Forward className="w-4 h-4 shrink-0" />
                          <span>Failed</span>
                        </>
                      ) : (
                        <>
                          <Forward className="w-4 h-4 shrink-0" />
                          <span>Share</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* About CollabEXTRA & Live Playback Information */}
      <section aria-label="About and live playback information">
        <div className="flex items-baseline justify-between gap-4 border-b border-[#E4E4DF] dark:border-[#2C2C28] pb-3 mb-4 sm:mb-5">
          <h2 className="font-display text-lg sm:text-xl font-bold tracking-tight text-[#161614] dark:text-[#F3F3EF]">
            About &amp; Live Playback
          </h2>
          <span className="text-xs text-[#6B6B66] dark:text-[#A3A39D] tabular-nums">
            {INFO_CARDS.length} entries
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 lg:gap-6">
          {INFO_CARDS.map((card) => (
            <button
              key={card.id}
              type="button"
              onClick={() => setSelectedInfo(card)}
              className="text-left p-5 sm:p-6 rounded-2xl bg-white dark:bg-[#1A1A18] border border-[#E4E4DF] dark:border-[#2C2C28] hover:border-[#161614] dark:hover:border-[#52524D] transition-colors duration-150 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1D4ED8] flex flex-col justify-between gap-4"
            >
              <div className="space-y-2">
                <div className="flex items-center gap-2 text-xs text-[#64645E] dark:text-[#A3A39B]">
                  <span className="font-mono font-semibold text-[#1D4ED8] dark:text-[#60A5FA] tabular-nums">
                    {card.index}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{card.eyebrow}</span>
                </div>
                <h3 className="font-display text-base sm:text-lg font-bold text-[#161614] dark:text-[#F3F3EF]">
                  {card.title}
                </h3>
                <p className="text-xs sm:text-sm text-[#64645E] dark:text-[#A3A39B] leading-relaxed">
                  {card.summary}
                </p>
              </div>
              <span className="inline-flex items-center gap-1 text-xs font-semibold text-[#1D4ED8] dark:text-[#60A5FA]">
                <span>Read details</span>
                <ArrowRight className="w-3.5 h-3.5 shrink-0" />
              </span>
            </button>
          ))}
        </div>
      </section>

      {/* Info Detail Modal */}
      {selectedInfo && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={selectedInfo.title}
          className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4"
          onClick={() => setSelectedInfo(null)}
        >
          <div
            className="w-full max-w-lg bg-white dark:bg-[#1A1A18] text-[#161614] dark:text-[#F3F3EF] rounded-2xl border border-[#E4E4DF] dark:border-[#2C2C28] overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4 px-6 py-5 border-b border-[#E4E4DF] dark:border-[#2C2C28]">
              <div>
                <p className="text-xs font-medium text-[#1D4ED8] dark:text-[#60A5FA] mb-1">
                  {selectedInfo.eyebrow}
                </p>
                <h2 className="font-display text-xl font-bold tracking-tight text-[#161614] dark:text-[#F3F3EF]">
                  {selectedInfo.title}
                </h2>
              </div>

              <button
                type="button"
                onClick={() => setSelectedInfo(null)}
                aria-label="Close details modal"
                className="min-h-[44px] min-w-[44px] -mr-2 -mt-1 flex items-center justify-center rounded-lg text-[#52524D] dark:text-[#A3A39B] hover:bg-[#F1F1EE] dark:hover:bg-[#242421] hover:text-[#161614] dark:hover:text-[#F3F3EF] transition-colors duration-150 cursor-pointer shrink-0"
              >
                <CloseSolidIcon />
              </button>
            </div>

            <div className="px-6 py-5 space-y-3 max-h-[60vh] overflow-y-auto">
              {selectedInfo.body.map((paragraph, index) => (
                <p
                  key={index}
                  className="text-sm text-[#3F3F3A] dark:text-[#D4D4CE] leading-relaxed"
                >
                  {paragraph}
                </p>
              ))}
            </div>

            <div className="px-6 py-4 bg-[#F7F7F5] dark:bg-[#141413] border-t border-[#E4E4DF] dark:border-[#2C2C28] flex items-center justify-end">
              <button
                type="button"
                onClick={() => setSelectedInfo(null)}
                className="px-4 py-2.5 min-h-[44px] rounded-lg border border-[#D8D8D2] dark:border-[#363631] bg-white dark:bg-[#1A1A18] text-sm font-medium text-[#161614] dark:text-[#F3F3EF] hover:bg-[#F1F1EE] dark:hover:bg-[#242421] transition-colors duration-150 cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
