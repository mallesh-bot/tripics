// Every face-pipeline threshold lives here.
// ALL OF THESE ARE STARTING VALUES: tune them on real trip photos and videos.
import { join, resolve } from 'node:path';

const env = process.env;

export const faceConfig = {
  modelsDir: resolve(env.MODELS_DIR || './models'),
  detModel: 'det_10g.onnx', // SCRFD-10GF
  recModel: 'w600k_r50.onnx', // ArcFace R50, 512-d

  // Detection (SCRFD)
  detSize: 640,
  detScore: 0.5,
  nmsIou: 0.4,

  // Indexing quality gate
  maxSide: 1920, // photos and video frames are downscaled to this before detection
  indexScore: 0.6,
  minFacePx: 28, // smaller box side, measured in the downscaled image
  blurMin: 8, // variance of Laplacian / variance of brightness (x1000): dark faces aren't "blurry"
  minNorm: 16, // length of the raw ArcFace output: below this a face is rarely recognisable

  // A new person can only be created from clear faces. Small, soft or partial ones
  // (a face in a car mirror) may join someone who exists, never start someone new.
  anchorScore: 0.78,
  anchorPx: 36,
  anchorNorm: 18,

  // Selfie
  selfieScore: 0.5,
  selfieCrops: [0.35, 0.8], // centre crops to retry, as a fraction of each side

  embedBatch: 16,

  // Grouping (cosine)
  assignSimilarity: 0.5, // new face joins a person at or above this
  weakSimilarity: 0.4, // ...or at this, when it is clearly closer to them than to anyone else
  weakMargin: 0.1,
  videoWeight: 0.1, // how much a video face moves a person's centroid, next to a photo face's 1
  clusterDistance: 0.7, // average-linkage cut for unassigned faces
  clusterMinPhotos: 2, // distinct photos/videos needed to create a person

  // "Find photos of me"
  searchSimilarity: 0.4,
  searchLimit: 1000, // nearest faces pulled from the HNSW index (pgvector's ef_search maximum)

  // Video
  videoFps: 2,
  videoMinTrackFrames: 3, // shorter appearances are dropped unless the face is clear (see anchor*)
  videoTopCrops: 3, // crops averaged per track (1 is faster, 3-5 more accurate)
  videoSameFace: 0.65, // two tracks this alike are one person, even if the tracker saw both at once

  // ByteTrack
  trackHigh: 0.5, // detections at or above this are matched first and can start tracks
  trackLow: 0.1, // weaker detections only extend existing tracks
  trackNew: 0.6,
  trackMatchIou: 0.2, // first association
  trackLowMatchIou: 0.5, // second association (weak detections)
  trackMaxLost: 4, // sampled frames a track survives unmatched (2 s at 2 fps)
};

export const modelPath = (name) => join(faceConfig.modelsDir, name);
