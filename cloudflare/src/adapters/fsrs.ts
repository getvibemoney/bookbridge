/**
 * Single source of truth for FSRS-5 spaced-repetition scheduling.
 * Re-exported from web-next/src/lib/fsrs so Worker and Local-First modes never diverge.
 */
export {
  reviewCard,
  type CardStateInput,
  type CardStateOutput,
  type FsrsConfig,
  type RatingName,
} from "../../web-next/src/lib/fsrs";
