/**
 * Deterministic FSRS-5 spaced-repetition scheduler for BookBridge trainer cards,
 * parameterized directly from BOOKBRIDGE_CONFIG.trainer (SSOT).
 *
 * State values match Python's fsrs.State:
 *   1 = Learning, 2 = Review, 3 = Relearning
 */
export interface FsrsConfig {
  retention: number;
  learning_steps_s: readonly number[];
  relearning_steps_s: readonly number[];
  max_interval_days: number;
  fuzzing: boolean;
}

export type RatingName = "again" | "hard" | "good" | "easy";

export interface CardStateInput {
  state: number;
  step: number | null;
  stability: number | null;
  difficulty: number | null;
  due: number; // unix seconds
  last_review: number | null; // unix seconds
}

export interface CardStateOutput {
  state: number;
  step: number | null;
  stability: number;
  difficulty: number;
  due: number; // unix seconds
  last_review: number; // unix seconds
  lapsed: boolean;
}

const W = [
  0.40255, 1.18385, 3.173, 15.69105, 7.1949, 0.5345, 1.4604, 0.0046, 1.54575,
  0.1192, 1.01925, 1.9395, 0.11, 0.29605, 2.2698, 0.2315, 2.9898, 0.51655,
  0.6621,
];
const DECAY = -0.5;
const FACTOR = Math.pow(0.9, 1 / DECAY) - 1;
const DAY_SEC = 86400;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

function initStability(g: number): number {
  return Math.max(0.1, W[g - 1]);
}

function initDifficulty(g: number): number {
  return clamp(W[4] - Math.exp(W[5] * (g - 1)) + 1, 1, 10);
}

function nextDifficulty(d: number, g: number): number {
  const d0 = initDifficulty(4);
  const nextD = d - W[6] * (g - 3);
  const meanReverted = W[7] * d0 + (1 - W[7]) * nextD;
  return clamp(meanReverted, 1, 10);
}

function retrievability(elapsedDays: number, stability: number): number {
  if (stability <= 0) return 0;
  return Math.pow(1 + (FACTOR * Math.max(0, elapsedDays)) / stability, DECAY);
}

function nextRecallStability(d: number, s: number, r: number, g: number): number {
  const hardPenalty = g === 2 ? W[15] : 1;
  const easyBonus = g === 4 ? W[16] : 1;
  return (
    s *
    (Math.exp(W[8]) *
      (11 - d) *
      Math.pow(s, -W[9]) *
      (Math.exp((1 - r) * W[10]) - 1) *
      hardPenalty *
      easyBonus +
      1)
  );
}

function nextForgetStability(d: number, s: number, r: number): number {
  return (
    W[11] *
    Math.pow(d, -W[12]) *
    (Math.pow(s + 1, W[13]) - 1) *
    Math.exp((1 - r) * W[14])
  );
}

function nextIntervalDays(s: number, retention: number, maxDays: number, fuzzing: boolean): number {
  const raw = (s / FACTOR) * (Math.pow(retention, 1 / DECAY) - 1);
  let days = Math.max(1, Math.round(raw));
  if (fuzzing && days > 2) {
    const spread = Math.max(1, Math.round(days * 0.05));
    const rand = crypto.getRandomValues(new Uint32Array(1))[0] / 0xffffffff;
    days = Math.max(1, days + Math.round((rand * 2 - 1) * spread));
  }
  return clamp(days, 1, maxDays);
}

export function reviewCard(
  card: CardStateInput,
  ratingName: RatingName,
  nowSec: number,
  cfg: FsrsConfig,
): CardStateOutput {
  const grade = (["again", "hard", "good", "easy"].indexOf(ratingName) + 1) as 1 | 2 | 3 | 4;
  const isNew = card.last_review === null || card.stability === null || card.difficulty === null;
  const elapsedDays = isNew ? 0 : Math.max(0, (nowSec - card.last_review!) / DAY_SEC);

  let s = isNew ? initStability(grade) : card.stability!;
  let d = isNew ? initDifficulty(grade) : nextDifficulty(card.difficulty!, grade);

  if (!isNew) {
    const r = retrievability(elapsedDays, s);
    s = grade === 1 ? nextForgetStability(d, s, r) : nextRecallStability(d, s, r, grade);
  }
  s = Math.max(0.1, s);

  const steps = card.state === 2 || card.state === 3 ? cfg.relearning_steps_s : cfg.learning_steps_s;
  const curStep = card.step ?? 0;

  // Determine next state + due
  if (card.state === 2) {
    // Reviewing a learned card
    if (grade === 1) {
      const waitSec = steps.length ? steps[0] : DAY_SEC;
      return {
        state: 3,
        step: 0,
        stability: s,
        difficulty: d,
        due: nowSec + waitSec,
        last_review: nowSec,
        lapsed: true,
      };
    }
    const days = nextIntervalDays(s, cfg.retention, cfg.max_interval_days, cfg.fuzzing);
    return {
      state: 2,
      step: null,
      stability: s,
      difficulty: d,
      due: nowSec + days * DAY_SEC,
      last_review: nowSec,
      lapsed: false,
    };
  }

  // Learning (1) or Relearning (3)
  const targetState = card.state === 3 ? 3 : 1;
  if (grade === 1) {
    const waitSec = steps.length ? steps[0] : 60;
    return {
      state: targetState,
      step: 0,
      stability: s,
      difficulty: d,
      due: nowSec + waitSec,
      last_review: nowSec,
      lapsed: false,
    };
  }
  if (grade === 2) {
    const waitSec = steps.length ? steps[Math.min(curStep, steps.length - 1)] : 300;
    return {
      state: targetState,
      step: curStep,
      stability: s,
      difficulty: d,
      due: nowSec + waitSec,
      last_review: nowSec,
      lapsed: false,
    };
  }
  if (grade === 3) {
    const nextStep = curStep + 1;
    if (nextStep < steps.length) {
      return {
        state: targetState,
        step: nextStep,
        stability: s,
        difficulty: d,
        due: nowSec + steps[nextStep],
        last_review: nowSec,
        lapsed: false,
      };
    }
    const days = nextIntervalDays(s, cfg.retention, cfg.max_interval_days, cfg.fuzzing);
    return {
      state: 2,
      step: null,
      stability: s,
      difficulty: d,
      due: nowSec + days * DAY_SEC,
      last_review: nowSec,
      lapsed: false,
    };
  }

  // grade === 4 (easy): graduate immediately
  const days = Math.max(1, nextIntervalDays(s, cfg.retention, cfg.max_interval_days, cfg.fuzzing));
  return {
    state: 2,
    step: null,
    stability: s,
    difficulty: d,
    due: nowSec + days * DAY_SEC,
    last_review: nowSec,
    lapsed: false,
  };
}
