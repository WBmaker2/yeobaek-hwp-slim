/**
 * 크기가 제각각인 사진들에 상한(cap)을 하나 정해 예산 안에 넣을 때,
 * "모든 사진을 cap 이하로 줄이면 예산 안에 들어간다"를 만족하는 가장 큰 cap을 구한다.
 *
 * 작은 사진은 그대로 두고(원래 크기가 cap보다 작으므로), 큰 사진만 cap으로 눌리는 구조다.
 * 반환값은 바이트 단위로 내림한다. 예산이 0 이하이면 0.
 */
export function waterFillCap(sizes: number[], budget: number): number {
  if (sizes.length === 0 || budget <= 0) return 0;
  let total = 0;
  let max = 0;
  for (const size of sizes) {
    total += size;
    if (size > max) max = size;
  }
  if (total <= budget) return max;

  let lo = 0;
  let hi = Math.ceil(max);
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    let used = 0;
    for (const size of sizes) used += Math.min(size, mid);
    if (used <= budget) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** 상한 cap을 적용했을 때 예상 사용량 (Σmin(크기, cap)) */
export function cappedTotal(sizes: number[], cap: number): number {
  let total = 0;
  for (const size of sizes) total += Math.min(size, cap);
  return total;
}
