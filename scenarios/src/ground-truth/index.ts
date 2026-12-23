/**
 * The verifier's side of a scenario run: hidden fault labels and the checks that grade the
 * pipeline against them. Import only from the verifier CLI and tests (no-peeking-at-ground-truth).
 */
export {
  type ExpectedAnswer,
  expectedAnswer,
  type FailingBehavior,
  type FaultDomain,
  isFailing,
  LABELS,
  type Label,
  type SucceedingBehavior,
  TWINS,
} from './labels.ts';
export {
  type AttemptAccuracy,
  checkAttempts,
  type Mismatch,
  type ObservedAttempt,
  summariseTruth,
  type TruthRow,
  type TruthSummary,
} from './verify.ts';
