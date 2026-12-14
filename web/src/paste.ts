/**
 * The files a paste should attach; none when it should paste its text as usual. Excel and Word put
 * a picture of the selection next to the text, and the text is what the user copied. Files copied
 * in a file manager can bring their own names along as text (macOS does); those still attach.
 */
export function filesToAttach(clip: Pick<DataTransfer, 'files' | 'getData'>): File[] {
  const files = [...clip.files];
  const text = clip.getData('text/plain').trim();
  if (!files.length || !text) return files;
  const names = new Set(files.map((f) => f.name));
  return text.split(/\r?\n/).every((line) => names.has(line.split(/[\\/]/).pop()!)) ? files : [];
}
