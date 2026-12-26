import semver from 'semver';

/** A non-empty semver range is the only compatibility declaration a plugin can use. */
export function hostletRange(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const range = value.trim();
  return range || undefined;
}

/** Empty or malformed host versions never satisfy a plugin range. */
export function hostletSatisfies(range: unknown, version: unknown): boolean {
  const requirement = hostletRange(range);
  if (!requirement || typeof version !== 'string' || !semver.valid(version.trim())) return false;
  try {
    return semver.satisfies(version.trim(), requirement, { includePrerelease: true });
  } catch {
    return false;
  }
}

export function hostletCompatibilityError(range: unknown, version: unknown): string {
  const requirement = hostletRange(range);
  const running = typeof version === 'string' && version.trim() ? version.trim() : '未知版本';
  return requirement
    ? `插件要求 Hostlet ${requirement}，当前宿主是 ${running}`
    : '插件没有声明兼容的 Hostlet 版本';
}
