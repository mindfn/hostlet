type Vector = Map<string, number>;

export function tfIdf(tokens: string[], frequency: Map<string, number>, passages: number): Vector {
  const vector: Vector = new Map();
  for (const token of tokens) vector.set(token, (vector.get(token) ?? 0) + 1);
  let norm = 0;
  for (const [term, count] of vector) {
    const weight = (1 + Math.log(count)) * (1 + Math.log((passages + 1) / ((frequency.get(term) ?? 0) + 1)));
    vector.set(term, weight);
    norm += weight * weight;
  }
  norm = Math.sqrt(norm);
  for (const [term, weight] of vector) vector.set(term, weight / norm);
  return vector;
}

function cosine(a: Vector, b: Vector): number {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let dot = 0;
  for (const [term, value] of small) dot += value * (large.get(term) ?? 0);
  return dot;
}

/** Greedy DPP with incremental Cholesky updates of the residual diagonal. */
export function diversify<T extends { score: number; vector: Vector }>(ranked: T[], limit: number): T[] {
  const residual = ranked.map(({ score }) => score * score);
  const factors = ranked.map((): number[] => []);
  const result: T[] = [];
  for (let step = 0; step < limit && step < ranked.length; step++) {
    const best = residual.indexOf(Math.max(...residual));
    const selected = ranked[best]!;
    const diagonal = Math.sqrt(residual[best]!);
    result.push(selected);
    residual[best] = -1;
    if (diagonal <= 1e-10) continue; // Fill remaining slots in rank order when vectors are identical.
    for (const [i, item] of ranked.entries()) {
      if (residual[i]! < 0) continue;
      const prior = factors[i]!;
      let value = selected.score * item.score * cosine(selected.vector, item.vector);
      for (let k = 0; k < prior.length; k++) value -= factors[best]![k]! * prior[k]!;
      const component = value / diagonal;
      prior.push(component);
      residual[i] = Math.max(0, residual[i]! - component * component);
    }
  }
  return result;
}
