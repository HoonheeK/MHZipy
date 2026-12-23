import pdfIcon from './pdf.png';
import mdIcon from './md.png';
import txtIcon from './txt.png';
import imageIcon from './image.png';
import videoIcon from './video.png';
import audioIcon from './audio.png';
import zipIcon from './zip.png';
import ps1Icon from './ps1.png';
import excelIcon from './excel.png';

export type MhzipyFileIconKind =
  | 'pdf'
  | 'md'
  | 'txt'
  | 'image'
  | 'video'
  | 'audio'
  | 'zip'
  | 'ps1'
  | 'excel';

export const MHZIPY_FILE_ICONS: Record<MhzipyFileIconKind, string> = {
  pdf: pdfIcon,
  md: mdIcon,
  txt: txtIcon,
  image: imageIcon,
  video: videoIcon,
  audio: audioIcon,
  zip: zipIcon,
  ps1: ps1Icon,
  excel: excelIcon,
};

const EXT_TO_KIND: Record<string, MhzipyFileIconKind> = {
  // PDF
  pdf: 'pdf',
  // Markdown
  md: 'md',
  markdown: 'md',
  mdown: 'md',
  mkdn: 'md',
  mdx: 'md',
  // Text & Log
  txt: 'txt',
  text: 'txt',
  log: 'txt',
  // Image (keep .ico on Windows shell so .ico files preview themselves)
  jpg: 'image',
  jpeg: 'image',
  png: 'image',
  webp: 'image',
  bmp: 'image',
  gif: 'image',
  svg: 'image',
  avif: 'image',
  jfif: 'image',
  tiff: 'image',
  tif: 'image',
  // Video
  mp4: 'video',
  mkv: 'video',
  webm: 'video',
  mov: 'video',
  avi: 'video',
  wmv: 'video',
  flv: 'video',
  m4v: 'video',
  '3gp': 'video',
  ts: 'video',
  asf: 'video',
  rmvb: 'video',
  // Audio
  mp3: 'audio',
  wav: 'audio',
  m4a: 'audio',
  flac: 'audio',
  ogg: 'audio',
  aac: 'audio',
  wma: 'audio',
  opus: 'audio',
  weba: 'audio',
  // Archive
  zip: 'zip',
  // PowerShell
  ps1: 'ps1',
  // Excel / Spreadsheets
  xlsx: 'excel',
  xls: 'excel',
  xlsm: 'excel',
  xlsb: 'excel',
  ods: 'excel',
  csv: 'excel',
  tsv: 'excel',
};

export function getMhzipyFileIconKind(extOrName: string): MhzipyFileIconKind | null {
  if (!extOrName) return null;
  const cleaned = extOrName.includes('.')
    ? extOrName.split('.').pop() || ''
    : extOrName;
  const lower = cleaned.trim().toLowerCase();
  return EXT_TO_KIND[lower] ?? null;
}

export function getMhzipyFileIconSrc(extOrName: string): string | null {
  const kind = getMhzipyFileIconKind(extOrName);
  return kind ? MHZIPY_FILE_ICONS[kind] : null;
}
