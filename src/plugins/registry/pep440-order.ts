import type { VersionOrder } from "./registry";

interface PythonVersion {
  epoch: number;
  release: number[];
  /** What follows the release, as numbers that compare in PEP 440's order. */
  suffix: number[];
  prerelease: boolean;
}

/** PEP 440's public versions, with the spellings it normalizes. PyPI accepts no local versions. */
const VERSION = /^v?(?:(\d+)!)?(\d+(?:\.\d+)*)(?:[-_.]?(alpha|a|beta|b|preview|pre|rc|c)[-_.]?(\d*))?(?:-(\d+)|[-_.]?(post|rev|r)[-_.]?(\d*))?(?:[-_.]?(dev)[-_.]?(\d*))?$/i;

const PRERELEASE_RANKS: Record<string, number> = { alpha: 1, a: 1, beta: 2, b: 2, preview: 3, pre: 3, rc: 3, c: 3 };
/** A development release of the version itself comes before its first alpha. */
const DEVELOPMENT_RANK = 0;
const FINAL_RANK = 4;

/** Compares number by number; a missing one counts as zero, so `1.0` equals `1.0.0`. */
function compareNumbers(left: number[], right: number[]): number {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const [a, b] = [left[index] ?? 0, right[index] ?? 0];
    if (a !== b) return a < b ? -1 : 1;
  }
  return 0;
}

const numberOf = (digits: string | undefined) => Number(digits ?? 0);

function rankOf(pre: string | undefined, isDevelopment: boolean): number {
  if (pre !== undefined) return PRERELEASE_RANKS[pre.toLowerCase()]!;
  return isDevelopment ? DEVELOPMENT_RANK : FINAL_RANK;
}

/** Python's version order (PEP 440). */
export const pep440Order: VersionOrder<PythonVersion> = {
  parse(version) {
    const match = VERSION.exec(version);
    if (!match) return null;
    const [, epoch, release, pre, preNumber, implicitPost, postWord, postNumber, dev, devNumber] = match;
    const isPost = implicitPost !== undefined || postWord !== undefined;
    return {
      epoch: numberOf(epoch),
      release: release!.split(".").map(Number),
      suffix: [
        rankOf(pre, dev !== undefined && !isPost),
        numberOf(preNumber),
        isPost ? numberOf(implicitPost ?? postNumber) : -1,
        // A development release comes before the version it leads to.
        dev === undefined ? Infinity : numberOf(devNumber),
      ],
      prerelease: pre !== undefined || dev !== undefined,
    };
  },
  isPrerelease: ({ prerelease }) => prerelease,
  compare: (left, right) =>
    compareNumbers([left.epoch], [right.epoch]) || compareNumbers(left.release, right.release) || compareNumbers(left.suffix, right.suffix),
};
