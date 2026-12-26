import { HomeSlide, ImageItem, VideoItem } from '../types/media';

export const HERO_STUDIO_IMAGE = '/src/assets/images/welcome_broadcast_studio_1798255941762.jpg';
export const HOME_STAGE_IMAGE = '/src/assets/images/home_live_stage_1798255943023.jpg';

export const INITIAL_HOME_SLIDES: HomeSlide[] = [
  {
    id: 'slide-live-broadcast',
    title: 'PBB EXTRA · Live 1080p Broadcast Feed',
    category: 'Live Stream',
    imageSrc: HERO_STUDIO_IMAGE,
    addedAt: 'Live',
  },
  {
    id: 'slide-live-stage',
    title: 'Real-Time Chat & Instant DVR Replay',
    category: 'Live Studio',
    imageSrc: HOME_STAGE_IMAGE,
    addedAt: 'Live',
  },
];

export const INITIAL_VIDEOS: VideoItem[] = [];

export const INITIAL_LIVE_STREAMS: VideoItem[] = [
  {
    id: 'live-pbb-extra-2',
    title: 'PBB EXTRA',
    creator: 'CollabEXTRA',
    category: 'Studio',
    durationLabel: 'Live',
    durationSeconds: 0,
    resolution: '1080p',
    publishedAt: 'Live',
    description: 'PBB EXTRA live stream.',
    thumbnailSrc: '',
    videoUrl:
      'https://prod-fastly-p.video.pscp.tv/Transcoding/v1/hls/2vyKVWgmYYpXXK/non_transcode/pdxa/x-media-live-stream-pdxa/tw_master_dynamic_delta.m3u8?type=live&ladder=la1',
    streamType: 'hls',
    isLive: true,
  },
];

export const INITIAL_IMAGES: ImageItem[] = [
  {
    id: 'img-broadcast-lounge',
    title: 'CollabEXTRA Broadcast Lounge',
    photographer: 'CollabEXTRA',
    category: 'Architecture',
    cameraSpec: '35mm · f/4.0 · ISO 200',
    capturedAt: 'December 2026',
    description:
      'Minimalist broadcast monitoring room configured for real-time PBB EXTRA streaming.',
    src: HERO_STUDIO_IMAGE,
  },
  {
    id: 'img-live-stage',
    title: 'Live Production Stage',
    photographer: 'CollabEXTRA',
    category: 'Architecture',
    cameraSpec: '35mm · f/2.8 · ISO 400',
    capturedAt: 'December 2026',
    description:
      'Studio camera framing and acoustic backdrop inside the live broadcast set.',
    src: HOME_STAGE_IMAGE,
  },
];
