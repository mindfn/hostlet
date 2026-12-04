interface Version {
  major: number;
  minor: number;
  patch: number;
  prerelease?: string;
}

export function cliVersion(stdout: string): Version | undefined {
  const firstLine = stdout.split('\n', 1)[0].trim();
  const version = /^(?:agy\s+)?v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i.exec(firstLine);
  if (!version) return;
  const prerelease = version[4];
  if (prerelease?.split('.').some((part) => /^0\d+$/.test(part))) return;
  return { major: Number(version[1]), minor: Number(version[2]), patch: Number(version[3]), prerelease };
}

export function atLeast({ major, minor, patch, prerelease }: Version, [minMajor, minMinor, minPatch]: readonly [number, number, number]) {
  if (major !== minMajor) return major > minMajor;
  if (minor !== minMinor) return minor > minMinor;
  return patch > minPatch || (patch === minPatch && !prerelease);
}
