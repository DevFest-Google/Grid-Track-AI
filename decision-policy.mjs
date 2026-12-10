import { schedule } from './schedule.mjs';

/**
 * Rank feasible windows by the smallest predicted benefit across aligned forecasts.
 * The floor is a percentage of job kWh for a fossil-share profile.
 * Return null when the usual run is infeasible and neither action can be justified.
 */
export function conservativeDecision(job, profiles, floorPp) {
  if (profiles.length < 2 || !(floorPp >= 0)) {
    throw new Error('The cautious policy requires two forecasts and a nonnegative benefit floor.');
  }
  const [primary, ...checks] = profiles.map(profile => schedule(job, profile, 1, true));
  const usualIsFeasible = job.baseline >= job.earliest && job.baseline + job.duration <= job.deadline;
  const floor = primary.energyKwh * floorPp / 100;
  const referenceBenefits = checks.map(option => new Map(option.candidates.map(candidate =>
    [candidate.start, option.baselineScore - candidate.score])));
  const ranked = primary.candidates.map(window => {
    const benefits = [primary.baselineScore - window.score, ...referenceBenefits.map(scores => scores.get(window.start))];
    return { start: window.start, minBenefit: Math.min(...benefits) };
  });
  const best = ranked.reduce((winner, candidate) => candidate.minBenefit > winner.minBenefit ? candidate : winner);
  if (best.minBenefit <= floor + 1e-9) {
    return { start: usualIsFeasible ? job.baseline : null, held: true, minBenefit: best.minBenefit, floor };
  }
  return { ...best, held: false, floor };
}
