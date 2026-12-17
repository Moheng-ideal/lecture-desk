// Note board: a floating, resizable panel holding multiple independent notes.
// Each note is a vertical stack of A4-ish pages; scrolling to the bottom adds a
// fresh blank page. Ink is stored as normalised (0~1) strokes per page so the
// board can be resized without losing fidelity.
import { installBoardWindow } from './board-window.js';
import { eraseInsidePartial, inkContact, paintStrokes, traceInk } from './ink.js';
import { InkTools } from './ink-tools.js';
import { newId, readState, saveState } from './storage.js';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import {
  BACKGROUND_LABELS, createNote, dropNote, loadNotes, newPage,
  persistNote, strokeCount, uniqueTitle,
} from './notes.js';

const byId = (id) => document.getElementById(id);

export function installNoteBoard({ notify, allowFingerInk, snapshots, captureSelection }) {
  const board = document.getElementById('note-board');
  const pagesHost = document.getElementById('note-pages');
  let input;

  // --- pinch zoom (content only, the window keeps its size) ------------------
  let noteZoom = 1;
  let pinchState = null;
  const applyNoteZoom = () => {
    if (pagesHost) pagesHost.style.setProperty('--note-zoom', String(noteZoom));
  };
  if (pagesHost) {
    pagesHost.addEventListener('touchstart', (event) => {
      if (event.touches.length !== 2 || input?.stylus) return;
      stopInkInput();
      const [a, b] = event.touches;
      const distance = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      // Two fingers also pan the note stack; remember where the gesture began so
      // a finger-pen user can move the page without switching tools.
      pinchState = {
        distance: distance || 1, zoom: noteZoom,
        midX: (a.clientX + b.clientX) / 2, midY: (a.clientY + b.clientY) / 2,
        scrollTop: pagesHost.scrollTop, scrollLeft: pagesHost.scrollLeft,
      };
    }, { passive: true });
    pagesHost.addEventListener('touchmove', (event) => {
      if (!pinchState || event.touches.length !== 2) return;
      const [a, b] = event.touches;
      const distance = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      if (!distance) return;
      noteZoom = Math.min(3, Math.max(0.6, pinchState.zoom * distance / pinchState.distance));
      applyNoteZoom();
      const midX = (a.clientX + b.clientX) / 2;
      const midY = (a.clientY + b.clientY) / 2;
      pagesHost.scrollTop = pinchState.scrollTop - (midY - pinchState.midY);
      pagesHost.scrollLeft = pinchState.scrollLeft - (midX - pinchState.midX);
      event.preventDefault();
    }, { passive: false });
    const endPinch = (event) => {
      if (!pinchState || event.touches.length >= 2) return;
      pinchState = null;
      // Page width changed, so re-measure text formulas against the new width.
      requestAnimationFrame(() => {
        for (const bodyEl of pagesHost.querySelectorAll('.note-item-text .note-item-body')) {
          if (bodyEl.contentEditable === 'false' && bodyEl.__noteItem) {
            renderTextBody(bodyEl, bodyEl.__noteItem);
          }
        }
      });
    };
    pagesHost.addEventListener('touchend', endPinch, { passive: true });
    pagesHost.addEventListener('touchcancel', endPinch, { passive: true });
  }
  const listHost = document.getElementById('note-list');
  const titleLabel = document.getElementById('note-title');
  const backgroundSelect = document.getElementById('note-background');
  const openButton = document.getElementById('note-open');
  const closeButton = document.getElementById('note-close');

  let notes = [];
  let active = null;
  let mode = 'pen';
  let undos = [];
  let saveTimer = null;
  let lastPage = null;      // page that owns the most recent stroke/erase
  let lastCanvas = null;
  let pendingLasso = null;   // { page, path, canvas } lasso awaiting confirmation
  let suppressGrowUntil = 0; // ignore auto-page growth right after a deletion

  const stopInkInput = () => input?.finish(true);
  const window_ = installBoardWindow(board, stopInkInput, { width: 780, height: 640, keepVisible: true });

  const toolArea = board.querySelector('.board-tool-area');
  const toolsButton = document.createElement('button');
  toolsButton.id = 'note-ink-config';
  toolsButton.type = 'button';
  toolsButton.hidden = true;
  toolsButton.setAttribute('aria-expanded', 'false');
  toolArea.append(toolsButton);
  const noteTools = new InkTools(
    { get tool() { return mode; }, setTool(tool) { setTool(tool); } },
    {
      host: toolArea,
      button: toolsButton,
      modes: byId('note-tools'),
      prefix: 'note-',
      storageKey: 'noteInkTools',
      clear: () => clearCurrentPage(),
      clearLabel: '清空本页',
    },
  );

  function setTool(tool) {
    // Switching tool abandons any unconfirmed lasso cut.
    clearPendingLasso();
    if (mode !== tool) stopInkInput();
    mode = tool;
    for (const button of board.querySelectorAll('[data-note-tool]')) {
      button.setAttribute('aria-pressed', String(button.dataset.noteTool === tool));
    }
    const select = tool === 'select';
    // Ink only draws outside select mode; items stay draggable in every mode
    // because the item layer sits above the canvas.
    for (const canvas of pagesHost.querySelectorAll('.note-ink')) {
      canvas.style.pointerEvents = select ? 'none' : '';
    }
    for (const body of pagesHost.querySelectorAll('.note-item-text .note-item-body')) {
      if (!select) body.blur();
    }
    for (const pageEl of pagesHost.querySelectorAll('.note-page')) {
      pageEl.dataset.noteSelect = String(select);
    }
  }

  // --- persistence -----------------------------------------------------------
  function scheduleSave() {
    if (!active) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      try { await persistNote(active); } catch { notify('笔记保存失败，请检查本机存储空间。'); }
    }, 400);
  }

  async function flushSave() {
    clearTimeout(saveTimer);
    if (!active) return;
    try { await persistNote(active); } catch { notify('笔记保存失败。'); }
  }

  // --- note list -------------------------------------------------------------
  function renderList() {
    if (!listHost) return;
    listHost.replaceChildren();
    const head = document.createElement('div');
    head.className = 'note-list-head';
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'accent';
    add.textContent = '＋ 新建笔记';
    add.onclick = () => createAndSwitch();
    head.append(add);
    listHost.append(head);
    for (const note of notes) {
      const row = document.createElement('div');
      row.className = 'note-list-row' + (note.id === active?.id ? ' active' : '');
      const pick = document.createElement('button');
      pick.type = 'button';
      pick.className = 'note-list-pick';
      pick.innerHTML = '<strong></strong><small></small>';
      pick.querySelector('strong').textContent = note.title;
      pick.querySelector('small').textContent = `${note.pages.length} 页 · ${strokeCount(note)} 笔`;
      pick.onclick = () => switchTo(note);
      const rename = document.createElement('button');
      rename.type = 'button';
      rename.className = 'quiet';
      rename.textContent = '重命名';
      rename.onclick = () => renameNote(note);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'quiet';
      remove.textContent = '删除';
      remove.onclick = () => deleteNote(note);
      row.append(pick, rename, remove);
      listHost.append(row);
    }
  }

  async function createAndSwitch() {
    const note = createNote(uniqueTitle(notes));
    notes.unshift(note);
    await persistNote(note).catch(() => {});
    switchTo(note);
    renderList();
  }

  async function switchTo(note) {
    stopInkInput();
    await flushSave();
    active = note;
    lastPage = lastCanvas = null;
    undos = [];
    byId('note-undo').disabled = true;
    titleLabel.textContent = note.title;
    if (backgroundSelect) backgroundSelect.value = note.background;
    renderPages();
    renderList();
    listHost?.setAttribute('hidden', '');
    notify(`已切换到「${note.title}」。`);
  }

  async function renameNote(note) {
    const next = window.prompt('笔记名称', note.title);
    if (next == null) return;
    const title = next.trim().slice(0, 60);
    if (!title) return;
    note.title = title;
    await persistNote(note).catch(() => {});
    if (note.id === active?.id) titleLabel.textContent = title;
    renderList();
  }

  async function deleteNote(note) {
    if (notes.length <= 1) {
      notify('至少保留一篇笔记。');
      return;
    }
    if (!window.confirm(`删除「${note.title}」？此操作不可撤销。`)) return;
    notes = notes.filter((item) => item.id !== note.id);
    await dropNote(note.id).catch(() => {});
    if (note.id === active?.id) {
      active = null;
      const next = notes[0];
      switchTo(next);
    } else {
      renderList();
    }
  }

  // --- pages -----------------------------------------------------------------
  function canvasScale(canvas) {
    return Math.max(0.35, canvas.clientWidth / 900);
  }

  function paintPage(canvas, page, extra) {
    paintStrokes(canvas, page.strokes, canvasScale(canvas), extra, canvas.clientWidth);
  }

  function sizeCanvas(canvas) {
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    const width = Math.round(canvas.clientWidth * ratio);
    const height = Math.round(canvas.clientHeight * ratio);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
  }

  function rememberInk(page, before) {
    undos.push({ page, before });
    if (undos.length > 40) undos.shift();
    byId('note-undo').disabled = false;
  }

  // Confirmation flow for the lasso eraser: the user must tap 「擦除」 in the
  // note toolbar to actually cut. Any other action cancels the pending lasso.
  function clearPendingLasso() {
    if (!pendingLasso) return;
    const pending = pendingLasso;
    pendingLasso = null;
    const confirmBar = byId('note-eraser-confirm');
    if (confirmBar) confirmBar.hidden = true;
    paintPage(pending.canvas, pending.page);
  }

  function confirmPendingLasso() {
    const pending = pendingLasso;
    if (!pending) return;
    pendingLasso = null;
    const confirmBar = byId('note-eraser-confirm');
    if (confirmBar) confirmBar.hidden = true;
    const before = pending.page.strokes;
    pending.page.strokes = eraseInsidePartial(before, pending.path, noteTools.eraser.markerOnly);
    if (pending.page.strokes !== before) {
      rememberInk(pending.page, before);
      scheduleSave();
      syncRemove(pending.page, pending.canvas.closest('.note-page'));
    }
    paintPage(pending.canvas, pending.page);
  }

  const lassoConfirm = byId('note-eraser-confirm');
  if (lassoConfirm) {
    lassoConfirm.querySelector('[data-lasso="confirm"]').onclick = confirmPendingLasso;
    lassoConfirm.querySelector('[data-lasso="cancel"]').onclick = clearPendingLasso;
  }

  function bindInk(canvas, page) {
    const point = (event, fallback = .5) => {
      const box = canvas.getBoundingClientRect();
      const { nativePressure } = inkContact(event);
      return {
        x: Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)),
        y: Math.min(1, Math.max(0, (event.clientY - box.top) / box.height)),
        pressure: nativePressure > 0 ? nativePressure : event.pressure || fallback,
      };
    };
    const drawLasso = (path) => {
      const ctx = canvas.getContext('2d');
      if (!ctx || path.length < 2) return;
      const { width, height } = canvas;
      ctx.save();
      ctx.strokeStyle = '#506955';
      const ratio = canvas.width / Math.max(1, canvas.clientWidth);
      ctx.lineWidth = 2 * ratio;
      ctx.setLineDash([6 * ratio, 4 * ratio]);
      ctx.beginPath();
      path.forEach((point, index) => {
        const x = point.x * width;
        const y = point.y * height;
        if (index) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
      });
      ctx.closePath();
      ctx.stroke();
      ctx.restore();
    };
    canvas.onpointerdown = (event) => {
      if (event.button !== 0 || mode === 'select' || pinchState) return;
      const { touch, stylus } = inkContact(event);
      if (touch && !stylus && !event.isPrimary) return;
      if (input) {
        if (!stylus || input.stylus) return;
        stopInkInput();
      }
      const fingerPan = touch && !stylus && !allowFingerInk();
      const id = event.pointerId;
      const origin = { x: event.clientX, y: event.clientY, left: pagesHost.scrollLeft, top: pagesHost.scrollTop };
      const before = page.strokes;
      const start = point(event);
      const erasing = !fingerPan && mode === 'eraser';
      const lasso = erasing && noteTools.eraser.mode === 'lasso' ? [start] : null;
      const draft = !fingerPan && !erasing ? noteTools.stroke([start], canvas.clientWidth) : null;
      let previous = start;

      function erase(samples, p) {
        page.strokes = noteTools.erase(page.strokes, samples, p, canvas.clientWidth, canvas.clientHeight, canvasScale(canvas));
        paintPage(canvas, page);
      }

      function move(next) {
        if (fingerPan) {
          pagesHost.scrollLeft = origin.left + origin.x - next.clientX;
          pagesHost.scrollTop = origin.top + origin.y - next.clientY;
          return;
        }
        const p = point(next, previous.pressure);
        if (lasso) {
          lasso.push(p);
          paintPage(canvas, page);
          drawLasso(lasso);
        } else if (erasing) {
          erase([previous, p], p);
        } else {
          traceInk(draft.points, previous, p, canvas.getBoundingClientRect());
          paintPage(canvas, page, draft);
        }
        previous = p;
      }

      function finish(cancelled, lastEvent) {
        input = null;
        if (!fingerPan) {
          if (lasso?.length >= 3 && !cancelled) {
            // Keep the outline visible; only erase after an explicit confirmation
            // from the note toolbar (see note-eraser-confirm).
            page.strokes = before;
            pendingLasso = { page, path: lasso.slice(), canvas };
            paintPage(canvas, page);
            drawLasso(lasso);
            const confirm = byId('note-eraser-confirm');
            if (confirm) confirm.hidden = false;
            notify('已圈出要擦除的区域，点「擦除」确认，或点「取消」。');
          } else if (cancelled) {
            page.strokes = before;
            paintPage(canvas, page);
          } else if (draft) {
            if (lastEvent) traceInk(draft.points, previous, point(lastEvent, previous.pressure), canvas.getBoundingClientRect(), true);
            page.strokes = [...before, draft];
            if (page.strokes !== before) rememberInk(page, before);
            scheduleSave();
            syncRemove(page, canvas.closest('.note-page'));
            paintPage(canvas, page);
          } else {
            if (page.strokes !== before) {
              rememberInk(page, before);
              scheduleSave();
              syncRemove(page, canvas.closest('.note-page'));
            }
            paintPage(canvas, page);
          }
        }
        if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
      }

      input = { id, stylus, move, finish };
      canvas.setPointerCapture(id);
      if (!fingerPan) {
        lastPage = page;
        lastCanvas = canvas;
        if (pendingLasso) clearPendingLasso();
        if (erasing && !lasso) erase([start], start);
        if (draft) paintPage(canvas, page, draft);
      }
      event.preventDefault();
    };

    canvas.onpointermove = (event) => {
      if (input?.id !== event.pointerId) return;
      input.move(event);
      event.preventDefault();
    };
    canvas.onpointerup = (event) => {
      if (input?.id === event.pointerId) input.finish(false, event);
    };
    canvas.onpointercancel = canvas.onlostpointercapture = (event) => {
      if (input?.id === event.pointerId) input.finish(true);
    };
  }

  function appendPage() {
    if (!active) return;
    const page = newPage();
    active.pages.push(page);
    pagesHost.append(makePage(page));
    scheduleSave();
    renderList();
  }

  function isEmptyPage(page) {
    return page.strokes.length === 0 && (page.items || []).length === 0;
  }

  function syncRemove(page, element) {
    const button = element?.querySelector?.('.note-page-remove');
    if (button) button.hidden = !isEmptyPage(page);
  }

  function removePage(page) {
    if (!active) return;
    if (active.pages.length <= 1) {
      notify('至少保留一页笔记。');
      return;
    }
    const index = active.pages.indexOf(page);
    if (index < 0) return;
    active.pages.splice(index, 1);
    pagesHost.children[index]?.remove();
    if (lastPage === page) { lastPage = null; lastCanvas = null; }
    undos = [];
    byId('note-undo').disabled = true;
    // Deleting a page shortens the list while the viewport may still be at the
    // bottom; block the scroll-driven grow for a moment so the page does not
    // reappear immediately.
    suppressGrowUntil = performance.now() + 600;
    scheduleSave();
    renderList();
  }

  // --- page items (images / text boxes) --------------------------------------
  function applyTextStyle(body, item) {
    body.style.setProperty('--text-size', String(item.size ?? 0.028));
    if (item.color) body.style.color = item.color;
  }

  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, (char) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[char]));
  }

  // Renders $...$ (inline) and $$...$$ (display) with KaTeX; plain text is escaped.
  function renderNoteLatex(source) {
    const pattern = /\$\$([\s\S]+?)\$\$|\$([^$\n]+?)\$/g;
    let html = '';
    let index = 0;
    let match;
    const displayTex = [];
    while ((match = pattern.exec(source))) {
      html += escapeHtml(source.slice(index, match.index)).replace(/\n/g, '<br>');
      const tex = match[1] ?? match[2];
      const display = match[1] !== undefined;
      try {
        html += katex.renderToString(tex, { displayMode: display, throwOnError: false, output: 'html' });
        if (display) displayTex.push(tex);
      } catch {
        html += escapeHtml(match[0]);
      }
      index = match.index + match[0].length;
    }
    html += escapeHtml(source.slice(index)).replace(/\n/g, '<br>');
    return { html, displayTex };
  }

  // Heuristic: a line that is mostly math (few CJK chars but has LaTeX marks)
  // is rendered as one formula, with its Chinese words wrapped in \text{}.
  function looksMath(line) {
    const cjk = (line.match(/[\u4e00-\u9fff]/g) || []).length;
    if (cjk / Math.max(1, line.length) >= 0.45) return false;
    return /\\[a-zA-Z]+|[\^_]|[∫∑∏√π∞≈≤≥≠±×÷]/.test(line) || /[=<>]\s*\S/.test(line);
  }

  function renderMixedLatex(source) {
    const displayTex = [];
    const html = source.split('\n').map((line) => {
      if (!line.trim()) return '';
      if (looksMath(line)) {
        const tex = line.replace(/[\u4e00-\u9fff]+/g, (word) => `\\text{${word}}`);
        try {
          const rendered = katex.renderToString(tex, { displayMode: true, throwOnError: true, output: 'html' });
          displayTex.push(tex);
          return rendered;
        } catch { /* fall through to plain text */ }
      }
      return escapeHtml(line);
    }).join('<br>');
    return { html, displayTex };
  }

  // Finds the first occurrence of `char` at brace depth 0 (ignores \{ escapes).
  function topLevelIndex(tex, char) {
    let depth = 0;
    for (let i = 0; i < tex.length; i++) {
      const c = tex[i];
      if (c === '\\') { i++; continue; }
      if (c === '{') depth++;
      else if (c === '}') depth--;
      else if (c === char && depth === 0) return i;
    }
    return -1;
  }

  // Math does not reflow, so an over-wide formula is broken at its top-level "="
  // into a two-row aligned block. Returns null when that is not possible.
  function wrapLongFormula(tex) {
    if (/\\begin\{/.test(tex)) return null;
    const index = topLevelIndex(tex, '=');
    if (index <= 0) return null;
    const left = tex.slice(0, index).trim();
    const right = tex.slice(index).trim();
    if (!left || right.length < 2) return null;
    return `\\begin{aligned} ${left} \\\\ ${right} \\end{aligned}`;
  }

  // Paints rendered HTML and, once laid out, re-wraps any display formula that
  // actually overflows the box (breaking it at its top-level "=").
  function paintRichBody(body, result) {
    body.innerHTML = result.html;
    const displayTex = result.displayTex || [];
    requestAnimationFrame(() => {
      const width = body.clientWidth;
      if (!width) return;
      const displays = [...body.querySelectorAll('.katex-display')];
      displays.forEach((el, i) => {
        if (!displayTex[i]) return;
        // .katex-display is a block, so its offsetWidth always equals the box
        // width. Measure the inline formula inside to get the natural width.
        const inner = el.querySelector('.katex');
        const natural = Math.max(el.scrollWidth, inner ? inner.scrollWidth : 0);
        if (natural <= width + 2) return;
        const wrapped = wrapLongFormula(displayTex[i]);
        try {
          if (wrapped) el.outerHTML = katex.renderToString(wrapped, {
            displayMode: true, throwOnError: true, output: 'html',
          });
        } catch { /* Size the original formula if it could not be wrapped. */ }
        requestAnimationFrame(() => {
          const box = body.clientWidth;
          if (!box) return;
          const line = body.querySelectorAll('.katex-display')[i];
          const formula = line?.querySelector('.katex');
          if (formula && formula.scrollWidth > box + 2) {
            formula.style.transformOrigin = 'left top';
            formula.style.transform = `scale(${box / formula.scrollWidth})`;
            line.style.textAlign = 'left';
          }
        });
      });
    });
  }

  function paintFormula(body, tex) {
    let html;
    try {
      html = katex.renderToString(tex, { displayMode: true, throwOnError: true, output: 'html' });
    } catch {
      body.textContent = tex;
      return;
    }
    paintRichBody(body, { html, displayTex: [tex] });
  }

  // Copy/paste from OCR or web pages drags in zero-width characters that KaTeX
  // rejects (U+2061 function application, U+2062 invisible times, ...).
  function cleanTex(text) {
    return String(text).replace(/[\u200b-\u200f\u2060-\u2064\ufeff]/g, '');
  }

  function renderTextBody(body, item) {
    const source = cleanTex(item.text || '');
    if (!source) {
      body.textContent = '';
      return;
    }
    // Explicit markers win: $...$ inline, $$...$$ display.
    if (source.includes('$')) {
      paintRichBody(body, renderNoteLatex(source));
      return;
    }
    // A whole box of pure LaTeX (commands, no CJK) is rendered as one formula.
    if (/\\[a-zA-Z]+/.test(source) && !/[\u4e00-\u9fff]/.test(source)) {
      paintFormula(body, source);
      return;
    }
    // Mixed Chinese + formula text without $ markers.
    if (/\\[a-zA-Z]+|[\^_]|[∫∑∏√π∞≈≤≥≠±×÷]/.test(source)) {
      paintRichBody(body, renderMixedLatex(source));
      return;
    }
    body.textContent = source;
  }

  function removeItem(item) {
    const page = active?.pages.find((candidate) => (candidate.items || []).some((entry) => entry.id === item.id));
    if (!page) return;
    page.items = page.items.filter((entry) => entry.id !== item.id);
    const index = active.pages.indexOf(page);
    const pageEl = pagesHost.children[index];
    pageEl?.querySelector(`[data-item-id="${item.id}"]`)?.remove();
    scheduleSave();
    syncRemove(page, pageEl);
  }

  function buildTools(item, body) {
    const tools = document.createElement('div');
    tools.className = 'note-item-tools';
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.title = '删除';
    remove.setAttribute('aria-label', '删除这个元素');
    remove.onclick = (event) => { event.stopPropagation(); removeItem(item); };
    tools.append(remove);
    if (item.type === 'text') {
      const smaller = document.createElement('button');
      smaller.type = 'button';
      smaller.textContent = 'A−';
      smaller.title = '缩小字号';
      smaller.onclick = (event) => {
        event.stopPropagation();
        item.size = Math.max(0.016, (item.size ?? 0.028) - 0.004);
        applyTextStyle(body, item);
        scheduleSave();
      };
      const larger = document.createElement('button');
      larger.type = 'button';
      larger.textContent = 'A+';
      larger.title = '放大字号';
      larger.onclick = (event) => {
        event.stopPropagation();
        item.size = Math.min(0.08, (item.size ?? 0.028) + 0.004);
        applyTextStyle(body, item);
        scheduleSave();
      };
      const color = document.createElement('input');
      color.type = 'color';
      color.title = '字体颜色';
      color.value = item.color || '#242622';
      color.oninput = () => {
        item.color = color.value;
        applyTextStyle(body, item);
        scheduleSave();
      };
      tools.append(smaller, larger, color);
    }
    return tools;
  }

  function bindResize(handle, item, element) {
    let drag = null;
    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.stopPropagation();
      const page = element.closest('.note-page');
      const box = page?.getBoundingClientRect();
      drag = {
        id: event.pointerId, startX: event.clientX, startY: event.clientY,
        startLeft: box?.left ?? 0, startTop: box?.top ?? 0,
        w: item.w, h: item.h || 0.08,
      };
      handle.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    handle.addEventListener('pointermove', (event) => {
      if (!drag || drag.id !== event.pointerId) return;
      const page = element.closest('.note-page');
      if (!page) return;
      const box = page.getBoundingClientRect();
      const dx = (event.clientX - box.left) - (drag.startX - drag.startLeft);
      const dy = (event.clientY - box.top) - (drag.startY - drag.startTop);
      item.w = Math.min(0.95, Math.max(0.12, drag.w + dx / box.width));
      // Both images and text boxes resize freely on both axes.
      item.h = Math.min(0.9, Math.max(0.04, drag.h + dy / box.height));
      paintItemPosition(element, item);
      event.preventDefault();
    });
    const finish = (event) => {
      if (!drag) return;
      const resized = drag.w !== item.w || drag.h !== item.h;
      drag = null;
      scheduleSave();
      if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
      // Re-measure formulas after a resize so line wrapping follows the new width.
      if (resized && item.type === 'text') {
        const body = element.querySelector('.note-item-body');
        if (body && body.contentEditable === 'false') {
          requestAnimationFrame(() => renderTextBody(body, item));
        }
      }
    };
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('pointercancel', finish);
  }

  function makeItem(item) {
    const element = document.createElement('div');
    element.className = `note-item note-item-${item.type}`;
    element.dataset.itemId = item.id;
    const body = document.createElement(item.type === 'image' ? 'img' : 'div');
    body.className = 'note-item-body';
    body.__noteItem = item;
    if (item.type === 'image') {
      body.src = item.src;
      body.alt = item.alt || '课本截图';
      body.draggable = false;
    } else {
      body.contentEditable = 'false';
      body.spellcheck = false;
      body.dataset.placeholder = '请输入文本';
      applyTextStyle(body, item);
      renderTextBody(body, item);
      body.addEventListener('blur', () => {
        const source = body.textContent ?? '';
        item.text = source;
        body.contentEditable = 'false';
        renderTextBody(body, item);
        scheduleSave();
      });
    }
    element.append(body);
    element.append(buildTools(item, body));
    const handle = document.createElement('div');
    handle.className = 'note-item-handle';
    handle.title = '拖动调整大小';
    bindResize(handle, item, element);
    element.append(handle);
    paintItemPosition(element, item);
    bindItemDrag(element, item);
    return element;
  }

  function paintItemPosition(element, item) {
    element.style.left = `${item.x * 100}%`;
    element.style.top = `${item.y * 100}%`;
    element.style.width = `${item.w * 100}%`;
    if (item.h) element.style.height = `${item.h * 100}%`;
  }

  let editingItem = null;

  function setEditing(element) {
    if (editingItem === element) return;
    editingItem?.classList.remove('editing');
    editingItem = element;
    element?.classList.add('editing');
  }

  // Tapping anywhere outside the active item leaves the editing state.
  document.addEventListener('pointerdown', (event) => {
    if (!editingItem) return;
    if (event.target.closest?.('.note-item') === editingItem) return;
    editingItem.classList.remove('editing');
    editingItem = null;
  }, true);

  function beginTextEdit(body, item) {
    body.contentEditable = 'true';
    body.textContent = item?.text || '';
    body.focus();
    const range = document.createRange();
    range.selectNodeContents(body);
    range.collapse(false);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }

  function bindItemDrag(element, item) {
    let drag = null;
    let lastPress = 0;
    element.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      if (event.target.closest('.note-item-tools, .note-item-handle')) return;
      const now = performance.now();
      const double = now - lastPress < 350;
      lastPress = now;
      const body = element.querySelector('.note-item-body');
      // Double press on a text box enters editing. We detect it by hand because
      // preventDefault below suppresses the browser's own dblclick.
      if (double) {
        setEditing(element);
        if (item.type === 'text') beginTextEdit(body, item);
        event.preventDefault();
        return;
      }
      if (event.detail >= 2) return;
      // While the text box is being edited, a press inside it places the caret
      // instead of starting a drag. Drag it after leaving the edit state.
      if (body?.contentEditable === 'true' && event.target.closest('.note-item-body')) return;
      const page = element.closest('.note-page');
      const box = page?.getBoundingClientRect();
      drag = {
        id: event.pointerId, startX: event.clientX, startY: event.clientY,
        startLeft: box?.left ?? 0, startTop: box?.top ?? 0,
        x: item.x, y: item.y, dx: 0, dy: 0, moved: false,
      };
      element.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    element.addEventListener('pointermove', (event) => {
      if (!drag || drag.id !== event.pointerId) return;
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (!drag.moved && Math.hypot(dx, dy) < 5) return;
      if (!drag.moved) {
        drag.moved = true;
        element.classList.add('dragging');
      }
      drag.dx = dx;
      drag.dy = dy;
      // Visual-only transform keeps the drag on the GPU; the final position is
      // committed on pointerup so we never trigger layout each frame.
      element.style.transform = `translate(${dx}px, ${dy}px)`;
      event.preventDefault();
    });
    const finish = (event) => {
      if (!drag || drag.id !== event.pointerId) return;
      const moved = drag.moved;
      const { dx, dy, x, y, startX, startY } = drag;
      drag = null;
      element.classList.remove('dragging');
      element.style.transform = '';
      if (element.hasPointerCapture(event.pointerId)) element.releasePointerCapture(event.pointerId);
      if (!moved || !active) return;

      const fromPage = active.pages.find((candidate) =>
        (candidate.items || []).some((entry) => entry.id === item.id));
      let pageEl = element.closest('.note-page');
      const stack = document.elementsFromPoint(startX + dx, startY + dy);
      const targetPage = stack
        .map((entry) => entry.closest?.('.note-page'))
        .find((page) => page && page !== pageEl);

      if (targetPage && fromPage) {
        const targetIndex = [...pagesHost.children].indexOf(targetPage);
        const toPage = active.pages[targetIndex];
        if (toPage && toPage !== fromPage) {
          fromPage.items = fromPage.items.filter((entry) => entry.id !== item.id);
          toPage.items ||= [];
          toPage.items.push(item);
          targetPage.querySelector('.note-items')?.append(element);
          pageEl = targetPage;
          // Centre the item under the pointer on the new page.
          const box = targetPage.getBoundingClientRect();
          item.x = Math.min(1 - item.w, Math.max(0, (startX + dx - box.left) / box.width - item.w / 2));
          item.y = Math.min(0.94, Math.max(0, (startY + dy - box.top) / box.height - (item.h || 0.1) / 2));
        }
      }
      if (pageEl && !targetPage) {
        const box = pageEl.getBoundingClientRect();
        item.x = Math.min(1 - item.w, Math.max(0, x + dx / box.width));
        item.y = Math.min(0.94, Math.max(0, y + dy / box.height));
      } else if (pageEl && targetPage) {
        // Already positioned against the target page above.
      }
      paintItemPosition(element, item);
      scheduleSave();
    };
    element.addEventListener('pointerup', finish);
    element.addEventListener('pointercancel', finish);
  }

  function renderItems(page, layer) {
    layer.replaceChildren(...(page.items || []).map((item) => makeItem(item)));
  }

  // The page the user is actually looking at (top of the viewport wins).
  function visiblePage() {
    if (!active) return null;
    const host = pagesHost.getBoundingClientRect();
    let best = null;
    let bestDistance = Infinity;
    active.pages.forEach((page, index) => {
      const element = pagesHost.children[index];
      if (!element) return;
      const box = element.getBoundingClientRect();
      const distance = Math.abs(box.top - host.top);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = page;
      }
    });
    return best || active.pages[0];
  }

  // Where to drop a new item: centre of the part of the page the user can see,
  // so an insert right after pressing the button lands under their eyes.
  function visibleDrop(w, h) {
    const page = visiblePage();
    if (!page) return { x: 0.5 - w / 2, y: 0.5 - h / 2 };
    const index = active.pages.indexOf(page);
    const element = pagesHost.children[index];
    if (!element) return { x: 0.5 - w / 2, y: 0.5 - h / 2 };
    const pageBox = element.getBoundingClientRect();
    const hostBox = pagesHost.getBoundingClientRect();
    const coverTop = Math.max(pageBox.top, hostBox.top);
    const coverBottom = Math.min(pageBox.bottom, hostBox.bottom);
    const visible = pageBox.height ? Math.max(0, coverBottom - coverTop) / pageBox.height : 0;
    const centreY = pageBox.height ? ((coverTop + coverBottom) / 2 - pageBox.top) / pageBox.height : 0.5;
    const yCentre = visible > 0.15 ? centreY : 0.5;
    return {
      x: Math.max(0.02, Math.min(0.98 - w, 0.5 - w / 2)),
      y: Math.max(0.02, Math.min(0.98 - h, yCentre - h / 2)),
    };
  }

  function addItem(item) {
    const page = visiblePage();
    if (!page) return;
    page.items ||= [];
    page.items.push(item);
    const index = active.pages.indexOf(page);
    const element = pagesHost.children[index];
    const layer = element?.querySelector('.note-items');
    if (layer && element) renderItems(page, layer);
    scheduleSave();
  }

  function makePage(page) {
    const element = document.createElement('div');
    element.className = 'note-page';
    element.dataset.background = active.background;
    const layer = document.createElement('div');
    layer.className = 'note-items';
    const canvas = document.createElement('canvas');
    canvas.className = 'note-ink';
    canvas.setAttribute('aria-label', '笔记手写画布');
    element.dataset.noteSelect = String(mode === 'select');
    if (mode === 'select') canvas.style.pointerEvents = 'none';
    element.append(layer, canvas);
    renderItems(page, layer);
    const size = () => {
      // A4 proportions: derive the height from the measured width so the page
      // always has real geometry (aspect-ratio alone can collapse in flex/WebView).
      const width = element.clientWidth;
      const height = Math.round(width * 297 / 210);
      if (width > 0 && height > 0 && element.style.height !== `${height}px`) {
        element.style.height = `${height}px`;
      }
      // Text items scale with the page width (pinch zoom), not the viewport.
      if (width > 0) element.style.setProperty('--page-width', `${width}px`);
      sizeCanvas(canvas);
      paintPage(canvas, page);
    };
    requestAnimationFrame(size);
    if (typeof ResizeObserver === 'function') new ResizeObserver(size).observe(element);
    bindInk(canvas, page);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'note-page-remove';
    remove.textContent = '×';
    remove.title = '删除这张空白页';
    remove.setAttribute('aria-label', '删除这张空白页');
    remove.onclick = (event) => {
      event.stopPropagation();
      removePage(page);
    };
    element.append(remove);
    syncRemove(page, element);
    return element;
  }

  function renderPages() {
    if (!active) return;
    pagesHost.replaceChildren(...active.pages.map((page) => makePage(page)));
    lastCanvas = pagesHost.children[active.pages.indexOf(lastPage)]?.querySelector('.note-ink') || null;
    pagesHost.scrollTop = 0;
  }

  // Add a page as soon as the user reaches the end of the stack.
  pagesHost.addEventListener('scroll', () => {
    if (!active) return;
    if (performance.now() < suppressGrowUntil) return;
    const nearEnd = pagesHost.scrollTop + pagesHost.clientHeight >= pagesHost.scrollHeight - 140;
    if (nearEnd) appendPage();
  }, { passive: true });

  // --- toolbar ---------------------------------------------------------------
  for (const button of board.querySelectorAll('[data-note-tool]')) {
    button.onclick = (event) => noteTools.select(button.dataset.noteTool, event);
  }
  const undoButton = byId('note-undo');
  undoButton.onclick = () => {
    stopInkInput();
    const entry = undos.pop();
    if (!entry) return;
    const index = active.pages.indexOf(entry.page);
    const canvas = pagesHost.children[index]?.querySelector('.note-ink');
    if (canvas) {
      entry.page.strokes = entry.before;
      paintPage(canvas, entry.page);
      scheduleSave();
      syncRemove(entry.page, canvas.closest('.note-page'));
    }
    undoButton.disabled = !undos.length;
  };

  function clearCurrentPage() {
    stopInkInput();
    if (!lastPage || !lastCanvas) {
      notify('先在页面上写几笔，再清空。');
      return;
    }
    if (!lastPage.strokes.length) return;
    rememberInk(lastPage, lastPage.strokes);
    lastPage.strokes = [];
    paintPage(lastCanvas, lastPage);
    scheduleSave();
    syncRemove(lastPage, lastCanvas.closest('.note-page'));
  }

  const clearButton = document.getElementById('note-clear');
  if (clearButton) clearButton.onclick = () => clearCurrentPage();

  // --- insert image / text ---------------------------------------------------
  const pickLayer = byId('note-pick-image');
  const pickList = byId('note-pick-list');
  const pickClose = byId('note-pick-close');
  if (pickClose) pickClose.onclick = () => { if (pickLayer) pickLayer.hidden = true; };

  function insertImage(src) {
    const w = 0.5;
    const h = 0.36;
    const at = visibleDrop(w, h);
    addItem({ id: newId(), type: 'image', src, alt: '插入的图片', x: at.x, y: at.y, w, h });
    notify('已插入截图，切到「选择」可拖动位置。');
  }

  function renderPick(items, title, onPick) {
    if (!pickList) return;
    const titleEl = byId('note-pick-title');
    if (titleEl) titleEl.textContent = title;
    pickList.replaceChildren(...items.map((item) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'note-pick-item';
      if (item.image) {
        const img = document.createElement('img');
        img.src = item.image;
        img.alt = item.book ? `${item.book} 第 ${item.page} 页` : '课本截图';
        button.append(img);
      } else {
        button.classList.add('note-pick-quote');
        const text = document.createElement('span');
        text.textContent = (item.text || '').slice(0, 120) || '（空摘录）';
        button.append(text);
      }
      button.onclick = () => {
        if (pickLayer) pickLayer.hidden = true;
        onPick(item);
      };
      return button;
    }));
  }

  const insertImageButton = byId('note-insert-image');
  if (insertImageButton) insertImageButton.onclick = async () => {
    const captured = await captureSelection?.();
    if (captured?.image) { insertImage(captured.image); return; }
    const images = (await snapshots?.()) || [];
    renderPick(images, '插入哪张截图？', (item) => insertImage(item.image));
    if (pickLayer) pickLayer.hidden = false;
  };

  // Pick an existing picture (e.g. a tablet screenshot from the gallery).
  function readImageFile(file, maxSide = 1600) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const image = new Image();
      image.onload = () => {
        try {
          const scale = Math.min(1, maxSide / Math.max(image.width, image.height));
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(image.width * scale));
          canvas.height = Math.max(1, Math.round(image.height * scale));
          canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL('image/jpeg', 0.9));
        } catch (error) {
          reject(error);
        } finally {
          URL.revokeObjectURL(url);
        }
      };
      image.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('图片读取失败'));
      };
      image.src = url;
    });
  }

  const pickLocal = byId('note-pick-local');
  const pickFile = byId('note-pick-file');
  if (pickLocal && pickFile) {
    pickLocal.onclick = () => pickFile.click();
    pickFile.onchange = async () => {
      const file = pickFile.files?.[0];
      pickFile.value = '';
      if (!file) return;
      if (!file.type.startsWith('image/')) {
        notify('请选择图片文件。');
        return;
      }
      try {
        const dataUrl = await readImageFile(file);
        if (pickLayer) pickLayer.hidden = true;
        insertImage(dataUrl);
      } catch (error) {
        notify(`插入图片失败：${error.message}`);
      }
    };
  }

  // Quotes collected from the chat pane (right-side text selection).
  const insertQuoteButton = byId('note-insert-quote');
  if (insertQuoteButton) insertQuoteButton.onclick = async () => {
    const quotes = (await snapshots?.({ text: true })) || [];
    if (!quotes.length) {
      notify('还没有问答摘录，请在右侧讲解师回答上框选一段文字。');
      return;
    }
    renderPick(quotes, '插入哪段摘录？', (item) => {
      const w = 0.74;
      const h = 0.14;
      const at = visibleDrop(w, h);
      addItem({ id: newId(), type: 'text', text: item.text || '', x: at.x, y: at.y, w, h, size: 0.026 });
      notify('已插入问答摘录，双击可编辑。');
    });
    if (pickLayer) pickLayer.hidden = false;
  };

  const insertTextButton = byId('note-insert-text');
  if (insertTextButton) insertTextButton.onclick = () => {
    const page = visiblePage();
    if (!page) return;
    setTool('select');
    const w = 0.6;
    const h = 0.08;
    const at = visibleDrop(w, h);
    addItem({ id: newId(), type: 'text', text: '', x: at.x, y: at.y, w, h, size: 0.028 });
    notify('已添加文本框，双击输入文字。');
  };

  // --- PDF export ------------------------------------------------------------
  // Each page is composited onto a canvas (background + images + text + ink) and
  // embedded into an A4 PDF with pdf-lib.
  function drawBackground(ctx, width, height, background) {
    const scale = width / 600;
    ctx.strokeStyle = '#c9d6e2';
    ctx.fillStyle = '#c9d6e2';
    ctx.lineWidth = Math.max(1, scale);
    if (background === 'lined') {
      const step = 28 * scale;
      for (let y = step; y < height; y += step) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
        ctx.stroke();
      }
    } else if (background === 'grid') {
      const step = 28 * scale;
      for (let y = step; y < height; y += step) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
        ctx.stroke();
      }
      for (let x = step; x < width; x += step) {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, height);
        ctx.stroke();
      }
    } else if (background === 'dots') {
      const step = 24 * scale;
      for (let y = step; y < height; y += step) {
        for (let x = step; x < width; x += step) {
          ctx.beginPath();
          ctx.arc(x, y, 1.2 * scale, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
  }

  function wrapText(ctx, text, maxWidth) {
    const lines = [];
    for (const paragraph of String(text || '').split('\n')) {
      let line = '';
      for (const char of paragraph) {
        const next = line + char;
        if (ctx.measureText(next).width > maxWidth && line) {
          lines.push(line);
          line = char;
        } else {
          line = next;
        }
      }
      lines.push(line);
    }
    return lines;
  }

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = reject;
      image.src = src;
    });
  }

  async function renderNoteFormula(item, width) {
    const frame = document.createElement('div');
    frame.className = 'note-item-text';
    frame.style.cssText = `position:fixed;left:-10000px;top:0;width:${Math.ceil(item.w * width)}px;--page-width:${width}px;`;
    const body = document.createElement('div');
    body.className = 'note-item-body';
    applyTextStyle(body, item);
    frame.append(body);
    document.body.append(frame);
    try {
      renderTextBody(body, item);
      if (!body.querySelector('.katex')) return null;
      const { toCanvas } = await import('html-to-image');
      await document.fonts.ready;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return await toCanvas(body, { pixelRatio: 1 });
    } finally { frame.remove(); }
  }

  async function renderPageCanvas(page, background, width = 1240) {
    const height = Math.round(width * 297 / 210);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
    drawBackground(ctx, width, height, background);
    for (const item of page.items || []) {
      if (item.type === 'image') {
        try {
          const image = await loadImage(item.src);
          const w = item.w * width;
          const h = item.h ? item.h * height : w * (image.height / image.width);
          ctx.drawImage(image, item.x * width, item.y * height, w, h);
        } catch { /* skip broken image */ }
      } else {
        const rendered = await renderNoteFormula(item, width);
        if (rendered) {
          ctx.drawImage(rendered, item.x * width, item.y * height);
          continue;
        }
        const fontPx = Math.max(8, (item.size ?? 0.028) * width);
        ctx.fillStyle = item.color || '#242622';
        ctx.font = `${fontPx}px "Noto Sans SC", "Microsoft YaHei", sans-serif`;
        ctx.textBaseline = 'top';
        const maxWidth = item.w * width;
        const lines = wrapText(ctx, item.text, maxWidth);
        lines.forEach((line, index) => {
          ctx.fillText(line, item.x * width, item.y * height + index * fontPx * 1.45);
        });
      }
    }
    // Ink goes on a transparent layer so it can composite over the content.
    const ink = document.createElement('canvas');
    ink.width = width;
    ink.height = height;
    paintStrokes(ink, page.strokes, width / 900, null, width);
    ctx.drawImage(ink, 0, 0);
    return canvas;
  }

  const exportPdfButton = byId('note-export-pdf');
  if (exportPdfButton) exportPdfButton.onclick = async () => {
    if (!active) return;
    const { title, background, pages } = structuredClone(active);
    exportPdfButton.disabled = true;
    try {
      const { PDFDocument } = await import('pdf-lib');
      const pdf = await PDFDocument.create();
      const A4 = [595.28, 841.89];
      for (const page of pages) {
        const canvas = await renderPageCanvas(page, background);
        const image = await pdf.embedPng(canvas.toDataURL('image/png'));
        const pdfPage = pdf.addPage(A4);
        pdfPage.drawImage(image, { x: 0, y: 0, width: A4[0], height: A4[1] });
      }
      const bytes = await pdf.save();
      const blob = new Blob([bytes], { type: 'application/pdf' });
      const filename = `${(title || '笔记').replace(/[\\/:*?"<>|]/g, '_')}.pdf`;
      const { savePdfOnDevice } = await import('./pdf-export.js');
      if (await savePdfOnDevice(blob, filename)) notify(`已导出 ${pages.length} 页 PDF。`);
    } catch (error) {
      notify(`导出失败：${error?.message || '未知错误'}`);
    } finally {
      exportPdfButton.disabled = false;
    }
  };

  // Remove every page that has no ink, always keeping at least one page.
  const clearBlankButton = document.getElementById('note-clear-blank');
  if (clearBlankButton) clearBlankButton.onclick = () => {
    if (!active) return;
    const keep = active.pages.filter((page) => !isEmptyPage(page));
    const removed = active.pages.length - keep.length;
    if (removed <= 0) {
      notify('没有空白页可以清除。');
      return;
    }
    if (!keep.length) keep.push(active.pages[0] || newPage());
    active.pages = keep;
    lastPage = null;
    lastCanvas = null;
    undos = [];
    byId('note-undo').disabled = true;
    suppressGrowUntil = performance.now() + 600;
    renderPages();
    renderList();
    scheduleSave();
    notify(`已清除 ${removed} 张空白页。`);
  };

  if (backgroundSelect) {
    for (const [value, label] of Object.entries(BACKGROUND_LABELS)) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      backgroundSelect.append(option);
    }
    backgroundSelect.onchange = () => {
      if (!active) return;
      active.background = backgroundSelect.value;
      for (const element of pagesHost.querySelectorAll('.note-page')) element.dataset.background = active.background;
      scheduleSave();
    };
  }

  const listButton = document.getElementById('note-list-open');
  if (listButton) listButton.onclick = () => {
    renderList();
    listHost.hidden = !listHost.hidden;
  };

  // --- open / close ----------------------------------------------------------
  let opened = false;
  async function open() {
    if (!notes.length) {
      notes = await loadNotes();
      if (!notes.length) {
        const note = createNote('课堂笔记');
        await persistNote(note).catch(() => {});
        notes = [note];
      }
    }
    if (!active) active = notes[0];
    window_.reopen();
    board.hidden = false;
    opened = true;
    openButton?.setAttribute('aria-expanded', 'true');
    titleLabel.textContent = active.title;
    if (backgroundSelect) backgroundSelect.value = active.background || 'lined';
    // Restore the last used tool (await the read so a stale async callback cannot
    // overwrite the value the user just picked).
    renderPages();
    const savedTool = await readState('noteTool').catch(() => null);
    setTool(['pen', 'marker', 'eraser', 'select'].includes(savedTool) ? savedTool : 'pen');
    renderList();
  }

  async function close() {
    stopInkInput();
    saveState('noteTool', mode).catch(() => {});
    board.hidden = true;
    opened = false;
    openButton?.setAttribute('aria-expanded', 'false');
    noteTools.toggle(false);
    listHost?.setAttribute('hidden', '');
    await flushSave();
  }

  if (openButton) openButton.onclick = open;
  if (closeButton) closeButton.onclick = () => { close(); openButton?.focus(); };

  return {
    open,
    close,
    setTool,
    stopInkInput,
    toggle: () => (opened ? close() : open()),
  };
}
