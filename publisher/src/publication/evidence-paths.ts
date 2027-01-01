import { evidenceProgram, type EvidenceContract } from "./evidence-definition.js";

export function supportedEvidenceGlob(value: string): boolean {
  const pattern = value.startsWith("!") ? value.slice(1) : value;

  return (
    !/[\\\p{Cc}!?[\]{}+]/u.test(pattern) &&
    pattern
      .split("/")
      .every(
        (part) =>
          part !== "" && part !== "." && part !== ".." && (part === "**" || !part.includes("**")),
      )
  );
}

function segmentMatches(pattern: string, text: string): boolean {
  let star = -1;
  let retry = 0;
  let index = 0;
  let cursor = 0;
  while (index < text.length) {
    if (pattern[cursor] === "*") {
      star = cursor++;
      retry = index;
    } else if (pattern[cursor] === text[index]) {
      cursor++;
      index++;
    } else if (star !== -1) {
      cursor = star + 1;
      index = ++retry;
    } else {
      return false;
    }
  }
  return /^\**$/u.test(pattern.slice(cursor));
}

function globMatches(pattern: string, path: string): boolean {
  const parts = path.split("/");
  let positions = new Set([0]);
  for (const segment of pattern.split("/")) {
    const next = new Set<number>();
    if (segment === "**") {
      const first = Math.min(...positions);
      for (let index = first; index <= parts.length; index++) {
        next.add(index);
      }
    } else {
      for (const position of positions) {
        const part = parts[position];
        if (part !== undefined && segmentMatches(segment, part)) {
          next.add(position + 1);
        }
      }
    }

    positions = next;
    if (positions.size === 0) {
      return false;
    }
  }
  return positions.has(parts.length);
}

export function matchesEvidencePaths(patterns: string[], path: string): boolean {
  let included = false;
  for (const pattern of patterns) {
    const negative = pattern.startsWith("!");
    if (globMatches(negative ? pattern.slice(1) : pattern, path)) {
      included = !negative;
    }
  }
  return included;
}

export function triggeredEvidenceContracts(contracts: EvidenceContract[], changedPaths: string[]) {
  return contracts.flatMap((contract) => {
    const { id, paths } = contract;
    const matching = changedPaths.filter((path) => matchesEvidencePaths(paths, path));

    return matching.length === 0
      ? []
      : [
          {
            id,
            ...("kind" in contract ? { kind: contract.kind } : {}),
            ...evidenceProgram(contract),
            matchedPaths: matching.slice(0, 80),
            omittedPaths: Math.max(0, matching.length - 80),
          },
        ];
  });
}

export type TriggeredEvidenceContract = ReturnType<typeof triggeredEvidenceContracts>[number];
