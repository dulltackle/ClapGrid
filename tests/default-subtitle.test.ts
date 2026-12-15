import { expect, test } from 'vitest';

async function loadSubtitle() {
  const { drawSubtitle } = await import(new URL('../src/business/default-subtitle.mjs', import.meta.url).href);
  return (text: string, t: number, duration: number, words?: { text: string; start: number; end: number }[]) => {
    const lines: string[] = [];
    const ctx = {
      font: '', globalAlpha: 1, textBaseline: '',
      strokeText() {},
      measureText: (text: string) => ({ width: Array.from(text).length * 40 }),
      fillText: (line: string) => lines.push(line),
    };
    drawSubtitle(ctx, text, t, duration, words);
    return { lines };
  };
}

const firstLine = '甲'.repeat(40);
const secondLine = '乙'.repeat(10) + '。';
const nextLine = '丙'.repeat(19) + '，' + '丁'.repeat(20);
const lastLine = '戊'.repeat(10) + '。';
const multiSentence = firstLine + secondLine + nextLine + lastLine;

test('默认字幕按字数比例换页，优先在句号处切分', async () => {
  const draw = await loadSubtitle();
  expect(draw(multiSentence, 5.09, 10.2).lines).toEqual([firstLine, secondLine]);
  expect(draw(multiSentence, 5.11, 10.2).lines).toEqual([nextLine, lastLine]);
});

test('默认字幕按每页首字的配音时间戳换页', async () => {
  const draw = await loadSubtitle();
  // 供应商可能把标点附在字上，也可能省略标点。
  const words = [
    { text: firstLine + secondLine, start: 0.1, end: 3.1 },
    { text: '丙', start: 3.2, end: 3.4 },
    { text: nextLine.slice(1) + lastLine.slice(0, -1), start: 3.4, end: 9.9 },
  ];
  expect(draw(multiSentence, 3.19, 10.2, words).lines).toEqual([firstLine, secondLine]);
  expect(draw(multiSentence, 3.2, 10.2, words).lines).toEqual([nextLine, lastLine]);
});

test('默认字幕保留有效页首的时间戳，允许最后一个字从配音末尾开始', async () => {
  const draw = await loadSubtitle();
  const words = [
    { text: firstLine + secondLine, start: 0.1, end: 3.1 },
    { text: nextLine + lastLine.slice(0, -2), start: 3.2, end: 10.1 },
    { text: '戊。', start: 10.2, end: 10.2 },
  ];
  expect(draw(multiSentence, 3.2, 10.2, words).lines).toEqual([nextLine, lastLine]);
  const atEnd = [words[0]!, { text: nextLine + lastLine, start: 10.2, end: 10.2 }];
  expect(draw(multiSentence, 5.11, 10.2, atEnd).lines).toEqual([nextLine, lastLine]);
});

test('默认字幕换页时把句末的闭合引号留在前页', async () => {
  const draw = await loadSubtitle();
  const first = '“' + '甲'.repeat(48) + '。”';
  const second = '乙'.repeat(50) + '。';
  const words = [{ text: first, start: 0.1, end: 2.5 }, { text: second, start: 2.6, end: 9.9 }];
  expect(draw(first + second, 2.59, 10, words).lines).toEqual([first.slice(0, 40), first.slice(40)]);
  expect(draw(first + second, 2.6, 10, words).lines).toEqual([second.slice(0, 40), second.slice(40)]);
});

test('默认字幕没有可用的页首时间戳时仍完整分页', async () => {
  const draw = await loadSubtitle();
  const text = '甲'.repeat(80) + '乙'.repeat(20);
  const words = [{ text: '其他文案', start: 0.2, end: 0.9 }];
  expect(draw(text, 7.99, 10, words).lines).toEqual(['甲'.repeat(40), '甲'.repeat(40)]);
  expect(draw(text, 8, 10, words).lines).toEqual(['乙'.repeat(20)]);
});

test('只有部分页首有时间戳时保留已知换页时刻，其余按区间字数分配', async () => {
  const draw = await loadSubtitle();
  const text = '甲\n乙\n丙\n丁\n戊\n己';
  const words = [{ text: '甲乙', start: 0, end: 2 }, { text: '丙丁戊己', start: 2, end: 9 }];
  expect(draw(text, 1.99, 9, words).lines).toEqual(['甲', '乙']);
  expect(draw(text, 2, 9, words).lines).toEqual(['丙', '丁']);
  expect(draw(text, 5.49, 9, words).lines).toEqual(['丙', '丁']);
  expect(draw(text, 5.5, 9, words).lines).toEqual(['戊', '己']);
});
