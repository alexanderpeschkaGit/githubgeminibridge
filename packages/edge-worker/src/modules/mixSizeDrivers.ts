import type { MixSizeDriver, MixTopSizeDrivers } from '../types';

function resolveDriverFolder(filePath: string): string {
  const normalized = filePath.replace(/^\.?\/+/, '');
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length <= 1) {
    return '(root)';
  }
  if (segments.length >= 3 && (segments[0] === 'packages' || segments[0] === 'src')) {
    return `${segments[0]}/${segments[1]}/`;
  }
  return `${segments[0]}/`;
}

/** Formats character counts concisely for notices and diagnostics (e.g. 1.4M, 890k, 512). */
export function formatCompactChars(chars: number): string {
  const safe = Number.isFinite(chars) ? Math.max(0, chars) : 0;
  if (safe >= 1_000_000) {
    return `${(safe / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (safe >= 1_000) {
    return `${Math.round(safe / 1_000)}k`;
  }
  return String(Math.round(safe));
}

/**
 * Aggregates top folder and individual file character size drivers deterministically
 * (sorted by chars descending, then path ascending).
 */
export function computeTopSizeDrivers(
  files: ReadonlyArray<{ path: string; content: string }>,
  limit = 3,
): MixTopSizeDrivers {
  const safeLimit = Math.max(1, Math.floor(limit));
  const folderMap = new Map<string, { chars: number; fileCount: number }>();
  const fileDrivers: MixSizeDriver[] = [];

  for (const file of files) {
    const chars = file.content.length;
    const folder = resolveDriverFolder(file.path);
    const prev = folderMap.get(folder);
    if (prev) {
      prev.chars += chars;
      prev.fileCount += 1;
    } else {
      folderMap.set(folder, { chars, fileCount: 1 });
    }
    fileDrivers.push({
      path: file.path,
      chars,
      fileCount: 1,
      kind: 'file',
    });
  }

  const folders: MixSizeDriver[] = [...folderMap.entries()]
    .map(([folderPath, info]) => ({
      path: folderPath,
      chars: info.chars,
      fileCount: info.fileCount,
      kind: 'folder' as const,
    }))
    .sort((a, b) => b.chars - a.chars || a.path.localeCompare(b.path))
    .slice(0, safeLimit);

  const topFiles = fileDrivers
    .sort((a, b) => b.chars - a.chars || a.path.localeCompare(b.path))
    .slice(0, safeLimit);

  return { folders, files: topFiles };
}

/** Formats top folder and file size drivers into a single bounded notice line. */
export function formatTopSizeDriversLine(drivers?: MixTopSizeDrivers, maxChars = 320): string {
  if (!drivers || (drivers.folders.length === 0 && drivers.files.length === 0)) {
    return '';
  }
  const sections: string[] = [];
  if (drivers.folders.length > 0) {
    const folderText = drivers.folders
      .map((d) => `${d.path} (${formatCompactChars(d.chars)}, ${d.fileCount}f)`)
      .join(', ');
    sections.push(`Top folders: ${folderText}`);
  }
  if (drivers.files.length > 0) {
    const fileText = drivers.files.map((d) => `${d.path} (${formatCompactChars(d.chars)})`).join(', ');
    sections.push(`Largest files: ${fileText}`);
  }
  const line = sections.join('; ');
  return line.length > maxChars ? `${line.slice(0, maxChars - 3)}...` : line;
}
