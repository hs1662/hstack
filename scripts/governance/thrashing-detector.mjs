import { resolveAutonomyThresholds } from "./config.mjs";
import { DEFAULT_AUTONOMY_THRESHOLDS, computeEffectiveContextTokens } from "./constants.mjs";

export function evaluateThrashing({
  turnVerifyFailures = 0,
  turnConsecutiveVerifyFailures = 0,
  maxSameFileEdits = 0,
  mostEditedFile = "",
  inputTokens = null,
  cacheCreationTokens = null,
  cacheReadTokens = null,
  effectiveContextTokens = null,
  homeostasis = null,
  thresholds = DEFAULT_AUTONOMY_THRESHOLDS,
  config = null,
} = {}) {
  const resolved = config ? resolveAutonomyThresholds(undefined, config) : {
    ...DEFAULT_AUTONOMY_THRESHOLDS,
    ...(thresholds && typeof thresholds === "object" ? thresholds : {}),
  };

  const verifyFailures = Number.isFinite(turnVerifyFailures) ? Math.max(0, turnVerifyFailures) : 0;
  const consecutiveFailures = Number.isFinite(turnConsecutiveVerifyFailures)
    ? Math.max(0, turnConsecutiveVerifyFailures)
    : 0;
  const sameFileEdits = Number.isFinite(maxSameFileEdits) ? Math.max(0, maxSameFileEdits) : 0;
  const tokens =
    typeof effectiveContextTokens === "number" && Number.isFinite(effectiveContextTokens)
      ? Math.max(0, effectiveContextTokens)
      : computeEffectiveContextTokens({ inputTokens, cacheCreationTokens, cacheReadTokens });

  const reasons = [];
  if (verifyFailures >= resolved.thrashingVerifyFailures) {
    reasons.push("verify_failures_accumulated");
  }
  if (sameFileEdits >= resolved.thrashingSameFileEdits && verifyFailures >= 2) {
    reasons.push("same_file_churn_with_failures");
  }
  if (tokens !== null && tokens >= resolved.thrashingHighTokens && consecutiveFailures >= 2) {
    reasons.push("high_tokens_consecutive_failures");
  }
  if (homeostasis?.status === "distill_required") {
    reasons.push("homeostasis_cusum_distill");
  }

  return {
    thrashing: reasons.length > 0,
    earlyWarning: homeostasis?.status === "early_warning_csd",
    reasons,
    summary: {
      turnVerifyFailures: verifyFailures,
      turnConsecutiveVerifyFailures: consecutiveFailures,
      maxSameFileEdits: sameFileEdits,
      mostEditedFile: typeof mostEditedFile === "string" ? mostEditedFile : "",
      inputTokens: tokens,
      ...(homeostasis
        ? {
            homeostasisStatus: homeostasis.status ?? "stable",
            homeostasisScore: homeostasis.score ?? null,
            homeostasisCusum: homeostasis.cusum ?? null,
          }
        : {}),
    },
  };
}
