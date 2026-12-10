import timers from "node:timers/promises";

export async function waitBeforeRequest(
  wait: (milliseconds: number) => Promise<void> = timers.setTimeout,
  random: () => number = Math.random,
) {
  const fraction = Math.max(0, Math.min(1 - Number.EPSILON, random()));
  await wait(1_000 + Math.floor(fraction * 2_001));
}
