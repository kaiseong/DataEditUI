/**
 * Video type definitions
 */

// Video information structure
export interface VideoInfo {
  filename: string;
  url: string;
  isSegmented?: boolean;
  segmentStart?: number;
  segmentEnd?: number;
  segmentDuration?: number;
  // Single-channel feed (info.json feature shape [h, w, 1]) — rendered with
  // the viridis colormap instead of raw grayscale.
  isGrayscale?: boolean;
  // Width / height as info.json records the video (the player lays the
  // cameras out with it until each video tells its own).
  aspect?: number;
  // [low, high] normalized luminance band the colormap spans, derived from the
  // feature's q10/q90 in meta/stats.json. Undefined → span the full 0..1.
  colormapRange?: [number, number];
}

// Adjacent episode video info for preloading
export interface AdjacentEpisodeVideos {
  episodeId: number;
  videosInfo: VideoInfo[];
}
