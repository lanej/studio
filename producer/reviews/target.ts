export function githubPullRequest(value: string) {
  const match =
    /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]{1,100})\/pull\/([1-9]\d{0,14})\/?$/u.exec(
      value,
    );
  const [, owner, name, number] = match ?? [];
  if (owner === undefined || name === undefined || number === undefined || name === "." || name === "..") return;
  const repository = `${owner.toLowerCase()}/${name.toLowerCase()}`;
  return { repository, number, url: `https://github.com/${repository}/pull/${number}` };
}

export function repositoryGuidelinePath(value: string): string {
  if (
    value.length > 4096 ||
    /[\\\u0000-\u001f]/u.test(value) ||
    value.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  )
    throw new Error("Review guidance must be a repository-relative file path.");
  return value;
}
