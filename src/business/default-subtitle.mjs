const graphemes = new Intl.Segmenter('zh-CN', { granularity: 'grapheme' });
const minPageSeconds = 1.8;

function wrap(ctx, chars, start, end, maxWidth) {
  const lines = [];
  let line = '';
  for (let i = start; i < end; i++) {
    const char = chars[i];
    if (char === '\n' || char === '\r\n') {
      lines.push(line);
      if (lines.length === 2) return { lines, end: i + 1 };
      line = '';
      continue;
    }
    if (line && ctx.measureText(line + char).width > maxWidth) {
      lines.push(line.trimEnd());
      if (lines.length === 2) return { lines, end: i };
      line = '';
    }
    if (line || char.trim()) line += char;
  }
  lines.push(line);
  return { lines, end };
}

function timestampStarts(chars, words, duration) {
  if (!words?.length) return;
  // 供应商可能省略标点或把标点附在字上，按去除标点和空白后的顺序对齐。
  const spoken = text => text.normalize('NFKC').replace(/[\p{P}\s]/gu, '');
  const parts = chars.map(spoken);
  const transcript = parts.join('');
  const starts = new Map();
  let offset = 0;
  let previous = 0;
  for (const { text, start } of words) {
    const part = spoken(text);
    if (!part) continue;
    if (!transcript.startsWith(part, offset) || !(start >= previous && start <= duration)) return;
    starts.set(offset, start);
    offset += part.length;
    previous = start;
  }
  if (offset !== transcript.length) return;
  offset = 0;
  return parts.map((part, index) => {
    const start = index === 0 ? 0 : starts.get(offset);
    offset += part.length;
    return start;
  });
}

function pages(ctx, chars, first, maxWidth, starts, duration) {
  const result = [];
  let fit = first;
  for (let start = 0; start < chars.length;) {
    if (fit.end === chars.length) {
      result.push({ lines: fit.lines, start: starts[start] });
      return result;
    }

    let split;
    let punctuation = 0;
    for (let end = start + 1; end <= fit.end; end++) {
      const last = chars[end - 1];
      if (!last.trim()) continue;
      // 句末标点后紧跟闭合引号或括号时，沿用该处的分页优先级。
      if (!/[\p{Pe}\p{Pf}]/u.test(last)) punctuation = /[。？！；]/u.test(last) ? 2 : /，/u.test(last) ? 1 : 0;
      let next = end;
      while (next < chars.length && !chars[next].trim()) next++;
      const time = starts[next];
      if (!(time > starts[start] && time < duration)) continue;
      const readable = time - starts[start] >= minPageSeconds && duration - time >= minPageSeconds;
      const rank = punctuation + (readable ? 3 : 0);
      if (!split || rank >= split.rank) split = { end, next, rank };
    }
    if (!split) return;
    result.push({ lines: wrap(ctx, chars, start, split.end, maxWidth).lines, start: starts[start] });
    start = split.next;
    fit = wrap(ctx, chars, start, chars.length, maxWidth);
  }
  return result;
}

function subtitleLines(ctx, text, maxWidth, t, duration, words) {
  const chars = Array.from(graphemes.segment(text.trim()), ({ segment }) => segment);
  const first = wrap(ctx, chars, 0, chars.length, maxWidth);
  if (first.end === chars.length) return first.lines;

  const timestamps = timestampStarts(chars, words, duration);
  let layout = timestamps && pages(ctx, chars, first, maxWidth, timestamps, duration);
  if (!layout) {
    // 词组内可能恰好需要换页。只在相邻已知时间之间按非空白字数分配，保留其他页首。
    let count = 0;
    const offsets = chars.map(char => char.trim() ? count++ : count);
    offsets.push(count);
    const starts = [0];
    let from = 0;
    for (let to = 1; to <= chars.length; to++) {
      const time = to === chars.length ? duration : timestamps?.[to];
      if (!(time > starts[from]) || (to < chars.length && time >= duration)) continue;
      const span = offsets[to] - offsets[from];
      for (let i = from + 1; i < to; i++) {
        starts[i] = starts[from] + (offsets[i] - offsets[from]) * (time - starts[from]) / span;
      }
      starts[to] = time;
      from = to;
    }
    layout = pages(ctx, chars, first, maxWidth, starts, duration);
  }
  return layout.findLast(page => page.start <= t)?.lines ?? layout[0].lines;
}

export const subtitleRegion = { x: 104, y: 880, width: 1712, height: 164 };

export function drawSubtitle(ctx, text, t, duration, words) {
  if (!text.trim()) return;
  const { x, y, width, height } = subtitleRegion;
  const maxWidth = width - 76;
  ctx.font = '400 52px "Noto Sans CJK SC", sans-serif';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';
  ctx.lineJoin = 'round';
  ctx.lineWidth = 8;
  ctx.strokeStyle = '#000';
  ctx.fillStyle = '#fff';
  const lines = subtitleLines(ctx, text, maxWidth, t, duration, words);
  lines.forEach((line, index) => {
    const baseline = y + height / 2 + (index - (lines.length - 1) / 2) * 66;
    ctx.strokeText(line, x + width / 2, baseline, maxWidth);
    ctx.fillText(line, x + width / 2, baseline, maxWidth);
  });
}
