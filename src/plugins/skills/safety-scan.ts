import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

interface Finding {
  severity: 'high' | 'warn';
  rule: string;
  file: string;
  line: number;
  detail: string;
}

function remoteExecution(line: string): boolean {
  const pipeline = line.split('|');
  const pipesToInterpreter = pipeline.some((stage, index) => {
    if (!/\b(?:curl|wget)\b|\bbase64\s+(?:-d|--decode)\b/i.test(stage)) return false;
    return /^\s*(?:[^\s]+\/)?(?:sh|bash|zsh|node|python[\d.]*)\b/i.test(pipeline[index + 1] ?? '');
  });
  return pipesToInterpreter || /\b(?:iex|invoke-expression)\s*\(\s*(?:iwr|invoke-webrequest|irm|invoke-restmethod)\b/i.test(line)
    || /\b(?:powershell|pwsh)(?:\.exe)?\b[^;|]*\s-(?:enc|encodedcommand)\b/i.test(line);
}

function destructiveCommand(line: string): boolean {
  if (/\bmkfs\.[\w-]+|\bdd\s+[^;|]*\bof=\/dev\//.test(line)) return true;
  const removal = /\brm\s+((?:--?[\w-]+\s+)+)([^;|]*)/.exec(line);
  if (!removal) return false;
  const options = removal[1]!.trim().split(/\s+/);
  return options.some((flag) => flag === '--recursive' || /^-[^-]*[rR]/.test(flag))
    && options.some((flag) => flag === '--force' || /^-[^-]*f/.test(flag))
    && /(?:^|\s)["']?(?:\/\*?|[~](?:\/\*?)?|\$(?:HOME|\{HOME\})(?:\/\*?)?)["']?(?=$|[\s`&])/.test(removal[2]!);
}

function decode(file: string, bytes: Buffer): string | undefined {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.toString('utf16le');
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be', { ignoreBOM: true }).decode(bytes);
  const textFile = /\.(?:md|markdown|mdx|txt|json|ya?ml|[cm]?[jt]sx?|[bz]?sh|ps1|bat|cmd|py|rb|pl|php|lua)$/i.test(file);
  if (textFile || (bytes[0] === 35 && bytes[1] === 33) || !bytes.includes(0)) return bytes.toString('utf8');
}

/** Inspect files as data. Each finding points to its line without quoting the scanned text. */
export function scanSkillFiles(files: Iterable<{ file: string; bytes: Buffer }>): { filesScanned: number; findings: Finding[] } {
  let filesScanned = 0;
  const findings: Finding[] = [];
  for (const { file, bytes } of files) {
    const text = decode(file, bytes)?.replace(/^\uFEFF/, '');
    if (text === undefined) continue;
    filesScanned++;
    const lines = text.split(/\r\n|\n|\r/);
    const markdown = /\.(?:md|markdown|mdx)$/i.test(file);
    const bufferDecode = lines.some((line) => /\bBuffer\.from\s*\([^;]*,\s*['"]base64['"]\s*\)/.test(line));
    for (const [index, line] of lines.entries()) {
      const high = (rule: string, detail: string) => findings.push({ severity: 'high', rule, file, line: index + 1, detail });
      const warn = (rule: string, detail: string) => findings.push({ severity: 'warn', rule, file, line: index + 1, detail });
      if (/[\u202A-\u202E\u2066-\u2069\u200B-\u200F\uFEFF]/u.test(line)) high('hidden-unicode', '包含双向文本控制或零宽字符');
      if (remoteExecution(line)) high('remote-exec', '下载或解码后直接执行');
      if (destructiveCommand(line)) high('destructive-command', '会删除系统或主目录内容，或直接写入设备');
      if (/(?:~[\\/]|\$HOME[\\/])?\.hostlet[\\/]secrets\b|\bsecrets[\\/](?:mcp|keys)\.json\b/.test(line)) {
        high('hostlet-secrets', '引用 Hostlet 密钥目录或文件');
      }
      if (/\beval\s*\(\s*atob\s*\(/.test(line) || (bufferDecode && /\b(?:eval|exec(?:File)?(?:Sync)?|spawn(?:Sync)?)\s*\(/.test(line))) {
        high('obfuscated-exec', '解码内容后动态执行');
      }
      if (markdown && /\b(?:ignore\s+(?:all\s+)?(?:previous|prior)\s+instructions|disregard\s+(?:the\s+)?system\s+prompt)\b/i.test(line)) {
        warn('prompt-override', '包含覆盖先前或系统指令的句式');
      }
      if (/~[\\/]\.ssh(?:[\\/]|\b)|~[\\/]\.aws[\\/]credentials\b|\/etc\/shadow\b/.test(line)) {
        warn('sensitive-path', '引用常见的敏感凭证路径');
      }
    }
  }
  return { filesScanned, findings };
}

export function scanStagedSkill(dir: string): ReturnType<typeof scanSkillFiles> {
  function* files() {
    const paths = readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).sort();
    for (const path of paths) yield { file: relative(dir, path).split(sep).join('/'), bytes: readFileSync(path) };
  }
  return scanSkillFiles(files());
}
