import { IMAGE_LIMIT, isExcerptImage } from './excerpts.js';

export function installAnswerShot({ quote, notify, getBook, pageNumber }) {
  const button = document.getElementById('answer-shot');
  const messages = document.getElementById('messages');
  let overlays = [];
  let selection;

  function cancel() {
    overlays.forEach((overlay) => overlay.remove());
    overlays = [];
    selection = null;
    button.setAttribute('aria-pressed', 'false');
  }

  function point(event, overlay) {
    const rect = overlay.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(rect.width, event.clientX - rect.left)),
      y: Math.max(0, Math.min(rect.height, event.clientY - rect.top)),
    };
  }

  function regionTo(event) {
    const end = point(event, selection.overlay);
    const { start } = selection;
    return { x: Math.min(start.x, end.x), y: Math.min(start.y, end.y),
      width: Math.abs(start.x - end.x), height: Math.abs(start.y - end.y) };
  }

  async function capture(target, region, book, page) {
    button.disabled = true;
    try {
      const { toCanvas } = await import('html-to-image');
      await document.fonts.ready;
      const original = target.getBoundingClientRect();
      const width = Math.ceil(region.width);
      const height = Math.ceil(region.height);
      const pixelRatio = Math.min(2, 1600 / Math.max(width, height));
      const canvas = await toCanvas(target, {
        width, height, pixelRatio, backgroundColor: '#fffefa',
        filter: (node) => !node.classList?.contains('katex-mathml'),
        style: { width: `${original.width}px`, height: `${original.height}px`,
          transformOrigin: '0 0', transform: `translate(${-region.x}px, ${-region.y}px)` },
      });
      let image = canvas.toDataURL('image/jpeg', .86);
      while (image.length > IMAGE_LIMIT && canvas.width > 1 && canvas.height > 1) {
        const scaled = document.createElement('canvas');
        scaled.width = Math.max(1, Math.floor(canvas.width * .8));
        scaled.height = Math.max(1, Math.floor(canvas.height * .8));
        scaled.getContext('2d').drawImage(canvas, 0, 0, scaled.width, scaled.height);
        canvas.width = scaled.width;
        canvas.height = scaled.height;
        canvas.getContext('2d').drawImage(scaled, 0, 0);
        image = canvas.toDataURL('image/jpeg', .84);
      }
      if (!isExcerptImage(image)) throw new Error('请缩小选区后重试。');
      if (getBook() !== book) throw new Error('课本已切换，请重新截图。');
      quote({ bookId: 'chat-answer', book: '讲解师回答', page, method: '问答截图', image,
        width: canvas.width, height: canvas.height });
    } catch (error) { notify(`截图失败：${error.message}`); }
    finally { button.disabled = false; }
  }

  button.onclick = () => {
    if (overlays.length) { cancel(); return; }
    const targets = messages.querySelectorAll('.message.assistant > .formatted');
    if (!targets.length) { notify('还没有讲解师回答可以截图。'); return; }
    button.setAttribute('aria-pressed', 'true');
    notify('拖动框选要截取的回答区域。');
    const book = getBook();
    const page = pageNumber();
    for (const target of targets) {
      const overlay = document.createElement('div');
      overlay.className = 'shot-region';
      const box = document.createElement('div');
      box.className = 'shot-region-box';
      overlay.append(box);
      target.append(overlay);
      overlays.push(overlay);
      overlay.onpointerdown = (event) => {
        if (event.button !== 0 || selection) return;
        selection = { overlay, start: point(event, overlay), id: event.pointerId };
        overlay.setPointerCapture(event.pointerId);
        event.preventDefault();
        event.stopPropagation();
      };
      overlay.onpointermove = (event) => {
        if (selection?.id !== event.pointerId || selection.overlay !== overlay) return;
        const region = regionTo(event);
        box.style.cssText = `left:${region.x}px;top:${region.y}px;width:${region.width}px;height:${region.height}px`;
      };
      overlay.onpointerup = (event) => {
        if (selection?.id !== event.pointerId || selection.overlay !== overlay) return;
        const region = regionTo(event);
        cancel();
        if (region.width > 8 && region.height > 8) capture(target, region, book, page);
      };
      overlay.onpointercancel = cancel;
    }
  };
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && overlays.length) cancel();
  });
  return { cancel };
}
