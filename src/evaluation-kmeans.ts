function squaredDistance(a: number[], b: number[]) {
  return a.reduce((sum, value, i) => sum + (value - b[i]) ** 2, 0);
}

function assign(vectors: number[][], centers: number[][]) {
  const sizes = centers.map(() => 0);
  const errors: number[] = [];
  const assignments = vectors.map((vector, index) => {
    let closest = 0;
    let distance = squaredDistance(vector, centers[0]);
    for (let cluster = 1; cluster < centers.length; cluster++) {
      const candidate = squaredDistance(vector, centers[cluster]);
      if (candidate < distance) {
        closest = cluster;
        distance = candidate;
      }
    }
    sizes[closest]++;
    errors[index] = distance;
    return closest;
  });

  for (let empty = 0; empty < sizes.length; empty++) {
    if (sizes[empty]) continue;
    // Ties keep the first article in the fixed input order.
    let farthest = -1;
    for (const [index, cluster] of assignments.entries()) {
      if (
        sizes[cluster] > 1 &&
        (farthest < 0 || errors[index] > errors[farthest])
      ) {
        farthest = index;
      }
    }
    sizes[assignments[farthest]]--;
    assignments[farthest] = empty;
    sizes[empty]++;
  }
  return { assignments, sizes };
}

function means(vectors: number[][], assignments: number[], sizes: number[]) {
  const sums = sizes.map(() => vectors[0].map(() => 0));
  for (const [index, vector] of vectors.entries()) {
    const sum = sums[assignments[index]];
    for (let coordinate = 0; coordinate < vector.length; coordinate++) {
      sum[coordinate] += vector[coordinate];
    }
  }
  return sums.map((sum, cluster) => sum.map((value) => value / sizes[cluster]));
}

export function kMeansGroups(vectors: number[][], groupCount: number) {
  if (!vectors.length) return [];
  const runs = 8;
  const maxIterations = 100;
  let seed = 0x243f6a88;
  let bestGroups: number[][] = [];
  let bestScore = Infinity;

  for (let run = 0; run < runs; run++) {
    const order = vectors.map((_, index) => index);
    for (let index = 0; index < groupCount; index++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const chosen =
        index + Math.floor((seed / 2 ** 32) * (order.length - index));
      [order[index], order[chosen]] = [order[chosen], order[index]];
    }
    let centers = order.slice(0, groupCount).map((index) => vectors[index]);
    let assignments: number[] = [];
    for (let iteration = 0; iteration < maxIterations; iteration++) {
      const next = assign(vectors, centers);
      const stable =
        assignments.length &&
        assignments.every((value, index) => value === next.assignments[index]);
      assignments = next.assignments;
      centers = means(vectors, assignments, next.sizes);
      if (stable) break;
    }
    const score = vectors.reduce(
      (sum, vector, index) =>
        sum + squaredDistance(vector, centers[assignments[index]]),
      0,
    );
    if (score >= bestScore) continue;
    bestScore = score;
    const groups: number[][] = centers.map(() => []);
    for (const [index, cluster] of assignments.entries())
      groups[cluster].push(index);
    bestGroups = groups.sort(([left], [right]) => left - right);
  }
  return bestGroups;
}
