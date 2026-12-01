// Converts an Office document to PDF with the locally installed Word/PowerPoint
// COM automation. This module is used by the local Node server.
//
// PowerPoint text/math fonts render badly through pdf.js, so slides are exported
// as PNG images and stitched into an image-only PDF instead: what you see in
// PowerPoint is exactly what the app shows.
const CONVERT_TIMEOUT = 180000;
const WORD_EXTENSIONS = ['doc', 'docx'];

export function createOfficeQueue(convert = convertOfficeToPdf) {
  const tasks = new Map();
  const completed = new Set();
  let pending = 0;
  let queue = Promise.resolve();
  return {
    start(data, extension) {
      if (pending >= 4) return null;
      const id = crypto.randomUUID();
      const task = { status: 'pending' };
      tasks.set(id, task);
      pending++;
      queue = queue.then(async () => {
        try {
          task.pdf = await convert(data, extension);
          if (task.pdf.length > 120 * 1024 * 1024) {
            delete task.pdf;
            throw new Error('转换后的 PDF 超过 120 MB。');
          }
          task.status = 'done';
        } catch (error) {
          task.status = 'error';
          task.error = error.message || '课件转换失败。';
        } finally {
          pending--;
          completed.add(id);
          if (completed.size > 4) {
            const oldest = completed.values().next().value;
            tasks.delete(oldest);
            completed.delete(oldest);
          }
          setTimeout(() => { tasks.delete(id); completed.delete(id); }, 5 * 60 * 1000).unref();
        }
      });
      return id;
    },
    get: (id) => tasks.get(id),
  };
}

export async function convertOfficeToPdf(buffer, extension) {
  if (!['doc', 'docx', 'ppt', 'pptx'].includes(extension)) throw new Error('不支持转换为 PDF 的文件类型。');
  const { execFile } = await import('node:child_process');
  const { mkdtemp, writeFile, readFile, readdir, rm, stat } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');

  const script = fileURLToPath(new URL('./convert.ps1', import.meta.url));
  const dir = await mkdtemp(join(tmpdir(), 'lecture-desk-convert-'));
  const input = join(dir, `input.${extension}`);
  const output = join(dir, 'output.pdf');
  const imageDir = join(dir, 'slides');
  const isWord = WORD_EXTENSIONS.includes(extension.toLowerCase());
  try {
    await writeFile(input, buffer);
    const args = [
      '-NoProfile', '-NonInteractive', '-STA',
      '-ExecutionPolicy', 'Bypass',
      '-File', script,
      '-Source', input, '-Target', output, '-Ext', extension,
      ...(isWord ? [] : ['-ImageDir', imageDir]),
    ];
    const result = await new Promise((resolve) => {
      execFile('powershell.exe', args, { timeout: CONVERT_TIMEOUT, windowsHide: true }, (error, stdout, stderr) => {
        resolve({ error, stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
    });
    if (result.error) {
      const detail = (result.stdout || result.stderr || result.error.message || '').trim();
      throw new Error(detail.includes('FAIL:') ? detail : `转换失败：${detail.slice(0, 200)}`);
    }
    if (isWord) {
      const pdf = await readFile(output);
      if (!pdf.length) throw new Error('转换失败：没有得到 PDF 内容。');
      return pdf;
    }
    return await slidesToPdf(imageDir, readFile, readdir, stat);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function slidesToPdf(imageDir, readFile, readdir, stat) {
  const { PDFDocument } = await import('pdf-lib');
  const names = (await readdir(imageDir)).filter((name) => /\.(png|jpe?g)$/i.test(name));
  if (!names.length) throw new Error('转换失败：没有导出任何幻灯片图片。');
  // PowerPoint names files Slide1.PNG, Slide2.PNG... — sort numerically.
  names.sort((a, b) => {
    const na = Number((a.match(/(\d+)/) || [])[1] || 0);
    const nb = Number((b.match(/(\d+)/) || [])[1] || 0);
    return na - nb;
  });
  const doc = await PDFDocument.create();
  for (const name of names) {
    const path = `${imageDir}/${name}`;
    const info = await stat(path);
    if (!info.size) continue;
    const bytes = await readFile(path);
    const image = /\.jpe?g$/i.test(name)
      ? await doc.embedJpg(bytes)
      : await doc.embedPng(bytes);
    const page = doc.addPage([image.width, image.height]);
    page.drawImage(image, { x: 0, y: 0, width: image.width, height: image.height });
  }
  const bytes = await doc.save();
  return Buffer.from(bytes);
}
