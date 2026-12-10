export const scenario = [610, 600, 590, 580, 575, 580, 610, 590, 530, 470, 400, 350, 320, 310, 330, 380, 460, 580, 720, 760, 740, 700, 660, 630];

export function schedule(input, profile = scenario, unitScale = 0.001, showAlternatives = false) {
  const { powerKw, duration, earliest, deadline, baseline } = input;
  if (!Number.isFinite(powerKw) || powerKw <= 0 || powerKw > 1e6) {
    throw new Error('Enter equipment power greater than 0 and at most 1,000,000 kW.');
  }
  if (![duration, earliest, deadline, baseline].every(Number.isInteger) ||
      duration < 1 || earliest < 0 || deadline > 24 || baseline < 0 ||
      earliest + duration > deadline || baseline + duration > 24) {
    throw new Error('Use whole hours and fit both schedules within the same day.');
  }
  if (profile.length !== 24 || Array.from(profile).some(value => !Number.isFinite(value) || value < 0)) {
    throw new Error('The scheduling profile requires 24 nonnegative hourly values.');
  }
  const scoreAt = start => profile.slice(start, start + duration)
    .reduce((total, value) => total + powerKw * value * unitScale, 0);
  let start = earliest;
  let recommendedScore = scoreAt(start);
  const candidates = [{ start, finish: start + duration, score: recommendedScore }];
  for (let candidate = earliest + 1; candidate + duration <= deadline; candidate++) {
    const score = scoreAt(candidate);
    if (showAlternatives) candidates.push({ start: candidate, finish: candidate + duration, score });
    if (score < recommendedScore) {
      start = candidate;
      recommendedScore = score;
    }
  }
  const baselineScore = scoreAt(baseline);
  const result = { start, finish: start + duration, energyKwh: powerKw * duration,
    baselineScore, recommendedScore, change: recommendedScore - baselineScore };
  if (showAlternatives) {
    result.candidates = candidates.sort((a, b) => a.score - b.score);
  }
  return result;
}
