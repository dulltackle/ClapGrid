import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect } from 'vitest';
import { createBusinessMcp } from '../src/mcp/server.js';
import { fullPage, pageProject } from './helpers/page-project.js';
import { test, type ResourceFixtures } from './helpers/resource-test.js';

async function connect(url: string, openConnection: ResourceFixtures['openConnection']) {
  const server = openConnection(() => createBusinessMcp(url));
  const client = openConnection(() => new Client({ name: '免读文字自检测试', version: '1' }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  return client;
}

test('免读文字过短也能通过自检，并按图层局部时间列出', async ({ createDirectory, execBytes, startService, openConnection }) => {
  const p = await pageProject({ createDirectory, execBytes, startService }, 1, true);
  const background = await p.importPage('window.render=()=>{};window.READY=true');
  const overlay = await p.importPage(`
    window.DUR=0.4;
    window.render=()=>{};
    window.TEXTS=()=>[{text:'片尾署名',id:'credit',x:20,y:20,width:100,height:30,incidental:true}];
    window.READY=true;
  `);
  await p.save([fullPage(background, p.duration), {
    ...fullPage(overlay, 0.6), role: 'overlay', z: 1, from: 0.2, width: 0.5, height: 0.5,
  }]);
  const client = await connect(p.service.url, openConnection);
  const result = await client.callTool({ name: 'clapgrid_check_page', arguments: { segmentId: p.segmentId } });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  const { layers: [unchecked, passed] } = result.structuredContent as { layers: { text: unknown }[] };
  expect(unchecked!.text).toMatchObject({ status: 'not-checked' });
  expect(unchecked!.text).not.toHaveProperty('incidental');
  expect(passed!.text).toEqual({
    status: 'passed', issues: [], omittedIssues: 0, omittedIncidental: 0,
    incidental: [{ text: '片尾署名', id: 'credit', from: 0, to: expect.closeTo(0.4) }],
  });
}, 60000);

test('标记切换会分开阅读时段，连续出框和字幕遮挡各报告一次', async ({ createDirectory, execBytes, startService, openConnection }) => {
  const p = await pageProject({ createDirectory, execBytes, startService }, 2, true);
  const pageId = await p.importPage(`
    window.render=()=>{};
    window.TEXTS=t=>{
      const moving={text:'字',id:'moving',x:-3,y:950,width:120,height:30,incidental:(t>=0.2 && t<0.4) || t>=0.8};
      const scenery={text:'字',id:'scenery',x:20,y:20,width:100,height:30,incidental:true};
      const texts=t<0.6 ? [moving,scenery] : [scenery,moving];
      if(t<0.2) texts.push({text:'署名',x:20,y:60,width:100,height:30,incidental:true});
      return texts;
    };
    window.READY=true;
  `);
  await p.save([fullPage(pageId, p.duration)]);
  const client = await connect(p.service.url, openConnection);
  const result = await client.callTool({ name: 'clapgrid_check_page', arguments: { segmentId: p.segmentId } });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  const { layers: [checked] } = result.structuredContent as { layers: { text: { issues: unknown[]; incidental: unknown[]; status: string } }[] };
  expect(checked!.text.status).toBe('warnings');
  expect(checked!.text.issues).toHaveLength(4);
  expect(checked!.text.issues).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'reading-time', text: '字', from: 0, to: 0.2, requiredSeconds: expect.any(Number) }),
    expect.objectContaining({ kind: 'reading-time', text: '字', from: 0.4, to: 0.8, requiredSeconds: expect.any(Number) }),
    expect.objectContaining({ kind: 'out-of-frame', text: '字', from: 0, to: p.duration }),
    expect.objectContaining({ kind: 'subtitle-overlap', text: '字', from: 0, to: p.duration }),
  ]));
  expect(checked!.text.incidental).toHaveLength(4);
  expect(checked!.text.incidental).toEqual(expect.arrayContaining([
    { text: '字', id: 'moving', from: 0.2, to: 0.4 },
    { text: '字', id: 'moving', from: 0.8, to: p.duration },
    { text: '字', id: 'scenery', from: 0, to: p.duration },
    { text: '署名', from: 0, to: 0.2 },
  ]));
}, 60000);

test('省略标记和标为 false 的文字都检查阅读时长，免读清单为空', async ({ createDirectory, execBytes, startService, openConnection }) => {
  const p = await pageProject({ createDirectory, execBytes, startService });
  const pageId = await p.importPage(`
    window.render=()=>{};
    window.TEXTS=()=>[
      {text:'标题',x:20,y:20,width:100,height:30},
      {text:'图例',x:20,y:60,width:100,height:30,incidental:false},
    ];
    window.READY=true;
  `);
  await p.save([fullPage(pageId, p.duration)]);
  const client = await connect(p.service.url, openConnection);
  const result = await client.callTool({ name: 'clapgrid_check_page', arguments: { segmentId: p.segmentId } });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  expect(result.structuredContent).toMatchObject({ layers: [{ text: {
    status: 'warnings', incidental: [], issues: [
      { kind: 'reading-time', text: '标题', from: 0, to: p.duration },
      { kind: 'reading-time', text: '图例', from: 0, to: p.duration },
    ],
  } }] });
}, 60000);

test.for(["'true'", 'undefined'])('免读标记为 %s 时报告 TEXTS 返回值无效', { timeout: 60000 }, async (value, { createDirectory, execBytes, startService, openConnection }) => {
  const p = await pageProject({ createDirectory, execBytes, startService });
  const pageId = await p.importPage(`
    window.render=()=>{};
    window.TEXTS=()=>[{text:'署名',x:20,y:20,width:100,height:30,incidental:${value}}];
    window.READY=true;
  `);
  await p.save([fullPage(pageId, p.duration)]);
  const client = await connect(p.service.url, openConnection);
  const result = await client.callTool({ name: 'clapgrid_check_page', arguments: { segmentId: p.segmentId } });
  expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringContaining('TEXTS(0) 必须返回有效的文字和页面像素框数组') }] });
});
