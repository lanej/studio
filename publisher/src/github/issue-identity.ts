export function parseGitHubIssue(url: string) {
  const match =
    /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/([1-9][0-9]*)\/?$/u.exec(
      url,
    );
  const [, owner, repository, issue] = match ?? [];
  if (
    owner === undefined ||
    repository === undefined ||
    issue === undefined ||
    [".", ".."].includes(owner) ||
    [".", ".."].includes(repository)
  ) {
    throw new Error("Expected a github.com issue URL");
  }

  return { owner, repository, issue };
}

export function canonicalIssue(url: string): string {
  const { owner, repository, issue } = parseGitHubIssue(url);
  return `https://github.com/${owner.toLowerCase()}/${repository.toLowerCase()}/issues/${issue}`;
}

export function validIssue(url: string): string | undefined {
  try {
    return canonicalIssue(url);
  } catch {
    return undefined;
  }
}
