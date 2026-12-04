export function configuredThemeName(base: string, fingerprint: string): string {
  return `studio-toml-${encodeURIComponent(base)}-${fingerprint}`;
}

export function usesThemeBase(name: string | undefined, base: string): boolean {
  if (name === base) return true;
  const prefix = configuredThemeName(base, "");
  return name?.startsWith(prefix) === true && /^[a-f0-9]{64}$/u.test(name.slice(prefix.length));
}
