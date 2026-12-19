/**
 * Prefetch: predict which files a task will need, then warm a cache for them without blocking the main path.
 *
 * `predict` ranks tree paths from the prompt alone (explicit mentions, file mentions, test/source pairing, identifier
 * matches across naming styles, directory hints) and returns at most `budget` candidates, each with the reason it
 * ranked. `warm` loads those candidates with bounded concurrency and never throws, so a slow or broken loader costs
 * nothing but a `failed` entry. `score` turns a hit/miss count from a later evaluation into precision and utility.
 *
 * Everything here is a pure function of its arguments except the loads themselves: the same prompt and tree always
 * rank the same way, whatever order the tree is given in.
 */
export { predict } from "./predict.js"
export { warm, type WarmTarget } from "./warm.js"
export { score } from "./score.js"
export {
  SIGNALS,
  WEIGHTS,
  type Candidate,
  type PredictInput,
  type ScoreReport,
  type Signal,
  type WarmFailure,
  type WarmOptions,
  type WarmResult,
} from "./types.js"