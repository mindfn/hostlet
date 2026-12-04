export function isNativeFileName(name: string, { rejectDeviceNames = false, platform = process.platform } = {}): boolean {
  if (/[/\0]/.test(name)) return false;
  if (platform !== 'win32') return true;
  if (/[<>:"\\|?*\x00-\x1f]|[. ]$/.test(name)) return false;
  return !rejectDeviceNames || !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name);
}
