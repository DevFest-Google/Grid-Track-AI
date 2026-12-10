import { conservativeDecision } from './decision-policy.mjs';

export const benefitFloorPp = 4;
export const weatherModelName = 'Calendar + dispatch + weather + storage';
export const checkModelName = 'Calendar + dispatch';
const hourMs = 3600000;
const localOffset = 5.5 * hourMs;

export function weatherAt(sites, localHour) {
  const boundary = Math.ceil((localHour - localOffset) / hourMs) * hourMs;
  return sites.flatMap(site => {
    const left = site.get(boundary);
    const right = site.get(boundary + hourMs);
    if (!left || !right || [...left, ...right].some(value => !Number.isFinite(value))) return [null, null];
    return [(left[0] + right[0]) / 2 / 800, (Math.min(left[1], 18) / 12) ** 3];
  });
}

export function gridFeatures(stamp, day2, week) {
  const weekend = [0, 6].includes(new Date(stamp).getUTCDay()) ? 1 : 0;
  return day2.map((share, hour) => {
    const angle = hour * Math.PI / 12;
    return [1, Math.sin(angle), Math.cos(angle), Math.sin(angle * 2), Math.cos(angle * 2),
      Math.sin(angle * 3), Math.cos(angle * 3), weekend, weekend * Math.cos(angle), share,
      week.reduce((sum, day) => sum + day[hour], 0) / week.length];
  });
}

export const gridFeature = (row, hour) => row.features[hour];
export const weatherFeature = (row, hour) => [...gridFeature(row, hour), ...row.weather[hour]];
export const storageFeature = (row, hour) => [...weatherFeature(row, hour),
  (row.storage ?? 900) / 1000, Number(row.storage === null), ((row.storage ?? 900) / 1000) * Math.cos(hour * Math.PI / 12)];
export function predictShare(weights, features) {
  if (weights.length !== features.length) throw new Error('Model coefficients do not match the feature schema');
  return Math.max(0, Math.min(1, features.reduce((sum, value, i) => sum + value * weights[i], 0)));
}

export function fallbackWindow(job, primary, check) {
  return conservativeDecision(job, [primary, check], benefitFloorPp);
}
