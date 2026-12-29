/**
 * From what a file dialog hands over to what a torrent is made of, and back.
 *
 * A browser gives a list of Files. One picked with "choose a folder" carries
 * `webkitRelativePath` ("album/disc 1/01.flac"); one picked on its own carries
 * only its name. `sourcesFrom` turns either into the paths a torrent lists.
 *
 * `matchFiles` is the way back. The files are picked once to make the torrent
 * and, if the tab was closed in between, a second time to upload them, and a
 * browser cannot be asked "the same ones as before". So the second selection
 * is matched against the torrent's own file list by size, name and folder, and
 * whatever does not line up is named instead of being sent to the wrong place.
 * The seedbox still checks every piece against the torrent afterwards; this
 * only decides which file goes where.
 */
import type { SourceFile } from './create';

export interface Picked {
  file: Blob;
  /** The file's own name. */
  name: string;
  /** Path as picked: folders included when a folder was chosen, else just the name. */
  relativePath: string;
}

export function pickedFrom(files: Iterable<File>): Picked[] {
  return Array.from(files, (file) => ({
    file,
    name: file.name,
    relativePath: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
  }));
}

export interface Selection {
  sources: SourceFile[];
  /** A name to start from: the folder that was picked, or the one file's name. Empty when loose files were picked. */
  suggestedName: string;
  /** One file and no folder: a single-file torrent, which is named after the file. */
  single: boolean;
  totalBytes: number;
}

export function sourcesFrom(picked: Picked[]): Selection {
  const totalBytes = picked.reduce((total, item) => total + item.file.size, 0);
  const split = picked.map((item) => item.relativePath.split('/').filter(Boolean));
  const first = split[0]?.[0] ?? '';
  // Everything under one picked folder: that folder is the torrent, and paths start below it.
  const oneFolder = picked.length > 0 && split.every((segments) => segments.length >= 2 && segments[0] === first);
  if (oneFolder) {
    return {
      sources: picked.map((item, index) => ({ path: (split[index] as string[]).slice(1), file: item.file })),
      suggestedName: first,
      single: false,
      totalBytes,
    };
  }
  if (picked.length === 1) {
    const only = picked[0] as Picked;
    return { sources: [{ path: [only.name], file: only.file }], suggestedName: only.name, single: true, totalBytes };
  }
  return {
    sources: picked.map((item, index) => ({ path: split[index] as string[], file: item.file })),
    suggestedName: '',
    single: false,
    totalBytes,
  };
}

/** One file of a torrent as the seedbox lists it. `path` is relative to the download folder, so it starts with the torrent's name. */
export interface ListedFile {
  index: number;
  path: string;
  length: number;
}

export interface FileMatch {
  matched: Map<number, Picked>;
  /** Torrent files nothing in the selection lines up with. */
  missing: ListedFile[];
}

function endsWithSegments(path: string[], tail: string[]): boolean {
  if (tail.length === 0 || tail.length > path.length) return false;
  return tail.every((segment, index) => path[path.length - tail.length + index] === segment);
}

export function matchFiles(listed: ListedFile[], picked: Picked[]): FileMatch {
  const matched = new Map<number, Picked>();
  const missing: ListedFile[] = [];
  const used = new Set<Picked>();
  const singleFile = listed.length === 1 && !(listed[0] as ListedFile).path.includes('/');

  for (const entry of listed) {
    if (entry.length === 0) continue; // the seedbox makes empty files itself
    const segments = entry.path.split('/').filter(Boolean);
    const base = segments[segments.length - 1] ?? '';
    // Below the torrent's own top folder, which a picked folder may or may not be called.
    const inner = singleFile ? segments : segments.slice(1);
    const sized = picked.filter((item) => !used.has(item) && item.file.size === entry.length);
    const named = sized.filter((item) => item.name === base);
    const placed = named.filter((item) => endsWithSegments(item.relativePath.split('/').filter(Boolean), inner));

    let choice: Picked | undefined;
    if (placed.length >= 1) choice = placed[0];
    else if (named.length === 1) choice = named[0];
    // A single-file torrent can be renamed when it is made; one file of the right size is that file.
    else if (singleFile && picked.length === 1 && sized.length === 1) choice = sized[0];

    if (choice) {
      matched.set(entry.index, choice);
      used.add(choice);
    } else {
      missing.push(entry);
    }
  }
  return { matched, missing };
}
