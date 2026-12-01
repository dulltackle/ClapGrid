import { directoryStore } from './directory-store.mjs';

const SUPPORTED_NEEDS = ['image-generation'];

/** 风格可选声明制作所需能力；只接受行内列表，取值不可重复。只在导入时校验。 @param {string | undefined} header */
function validateNeeds(header) {
  const lines = header?.match(/^needs:.*$/gm) ?? [];
  if (lines.length === 0) return;
  const usage = `正确写法如 needs: [image-generation]；支持的取值：${SUPPORTED_NEEDS.join('、')}`;
  const list = lines.length === 1 ? lines[0]?.match(/^needs:[ \t]*\[(.*)\][ \t]*$/)?.[1] : undefined;
  if (list === undefined) throw new Error(`STYLE.md 的 needs 必须写成单行的行内列表，${usage}`);
  if (!list.trim()) return;
  const values = list.split(',').map(item => item.trim().replace(/^"([^"]*)"$/, '$1').replace(/^'([^']*)'$/, '$1'));
  const unknown = values.filter(value => !SUPPORTED_NEEDS.includes(value));
  if (unknown.length) throw new Error(`STYLE.md 的 needs 含不支持的取值：${unknown.map(value => value || '（空）').join('、')}，${usage}`);
  if (new Set(values).size !== values.length) throw new Error(`STYLE.md 的 needs 含重复取值，${usage}`);
}

/** @param {Map<string, Buffer>} files */
function styleHeader(files) {
  return files.get('STYLE.md')?.toString('utf8').match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
}

/** @param {string} text @param {boolean} [inlineListItem] */
function metadataText(text, inlineListItem = false) {
  const value = text.trim();
  const quoted = value.match(/^"([^"]*)"$/)?.[1] ?? value.match(/^'([^']*)'$/)?.[1];
  if (quoted !== undefined) return quoted.trim();
  if (/^[\[\]{}|>#'"]|^[-?](?:\s|$)/.test(value)) return undefined;
  if (inlineListItem && /[\[\]{}]|:(?:\s|$)|\s#/.test(value)) return undefined;
  return value;
}

/** @param {string} header @param {'summary' | 'uses'} key @param {string} example */
function metadataLine(header, key, example) {
  const lines = [...header.matchAll(new RegExp('^' + key + ':([^\\r\\n]*)(\\r?\\n(?:[ \\t]*(?:#[^\\r\\n]*)?\\r?\\n)*[ \\t]+[^ \\t\\r\\n#])?', 'gm'))];
  if (lines.length === 0) return undefined;
  if (lines.length > 1 || lines[0]?.[2]) throw new Error('STYLE.md 的 ' + key + ' 只能声明一次且须写在单行，正确写法如 ' + example);
  return lines[0]?.[1];
}

/** @param {string} header */
function recommendationMetadata(header) {
  const summaryExample = 'summary: 用图示讲清结构和因果。';
  const usesExample = 'uses: [讲清内部结构, 比较数量与占比]';
  const summaryLine = metadataLine(header, 'summary', summaryExample);
  const summary = summaryLine === undefined ? null : metadataText(summaryLine);
  if (summaryLine !== undefined && !summary) throw new Error('STYLE.md 的 summary 须为非空的单行文本，正确写法如 ' + summaryExample);
  const usesLine = metadataLine(header, 'uses', usesExample);
  const list = usesLine?.trim().match(/^\[(.*)\]$/)?.[1];
  if (usesLine !== undefined && list === undefined) throw new Error('STYLE.md 的 uses 须为单行的行内列表，正确写法如 ' + usesExample);
  const uses = list?.trim() ? list.split(',').map(item => metadataText(item, true)) : [];
  if (!uses.every(value => !!value) || new Set(uses).size !== uses.length) throw new Error('STYLE.md 的 uses 不能包含空项、英文逗号、无效短语或重复用途，正确写法如 ' + usesExample);
  return { summary: summary ?? null, uses };
}

/** @param {Map<string, Buffer>} files */
function styleMetadata(files) {
  const header = styleHeader(files);
  /** @param {string | undefined} block @param {string} indent @param {string} key */
  const field = (block, indent, key) => {
    const raw = block?.match(new RegExp(`^${indent}${key}:[ \\t]*(.+)$`, 'm'))?.[1]?.trim();
    return raw?.replace(/^"([^"]*)"$/, '$1').replace(/^'([^']*)'$/, '$1');
  };
  const id = field(header, '', 'id');
  const version = field(header, '', 'version');
  if (!id || !version) throw new Error('STYLE.md 头部必须包含 id 与 version');
  const sourceBlock = header?.match(/^source:[ \t]*\r?\n((?: {2}[^\r\n]+(?:\r?\n|$))*)/m)?.[1];
  const sourceId = field(sourceBlock, '  ', 'id');
  const sourceVersion = field(sourceBlock, '  ', 'version');
  if (/^source:/m.test(header ?? '') && (!sourceId || !sourceVersion)) throw new Error('STYLE.md 的 source 必须包含 id 与 version');
  return { id, version, source: sourceId && sourceVersion ? { id: sourceId, version: sourceVersion } : null, ...recommendationMetadata(header ?? '') };
}

/** @param {string} projectDirectory */
export function styleStore(projectDirectory) {
  const store = directoryStore(projectDirectory, 'styles', files => {
    if (!files.has('STYLE.md') || !files.has('example/index.html')) throw new Error('风格必须包含 STYLE.md 和 example/index.html');
    if (!files.has('lib/subtitle.js')) throw new Error('风格必须包含字幕模块 lib/subtitle.js');
    styleMetadata(files);
    validateNeeds(styleHeader(files));
  }, '风格');
  return {
    /** @param {string} styleId */
    read(styleId) {
      try {
        const snapshot = store.read(styleId);
        return { ...snapshot, metadata: styleMetadata(snapshot.files) };
      }
      catch (error) { throw new Error(`风格不可用：${error instanceof Error ? error.message : String(error)}`); }
    },
    /** @param {string} sourceDirectory @param {string} workspaceDirectory */
    import(sourceDirectory, workspaceDirectory) {
      const result = store.import(sourceDirectory, workspaceDirectory);
      return { styleId: result.contentId, fileCount: result.fileCount, bytes: result.bytes };
    },
  };
}
