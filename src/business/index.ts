import { inspectPages } from './page-inspection.js';
import { type CheckPage, type PageFrames, type Segment, type SpeechTimestamp } from '../shared/contracts.js';
import { styleStore } from './styles.mjs';
import { pageStore } from './pages.js';
import { layerAssets } from '../shared/contracts.js';
import { SERVICE_CLEANUP_MS, beforeServiceDeadline, ServiceCleanupError } from '../service-cleanup.js';
import { projectAccess } from './project-access.js';
import { exportTasks } from './export-tasks.js';
import { verifyExportMedia } from './export-media.js';
import { defaultExportSettings, exportSettingsSchema, projectStyleSchema, setProjectStyleSchema, type SetProjectStyle, exportOutput, updateExportSettingsSchema, type UpdateExportSettings, type ExportStatus } from '../shared/contracts.js';
import { speechTasks } from './speech-tasks.js';
import { decodedSpeechDuration, type SpeechRuntime } from './speech.js';
import { setImmediate } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import { backgroundMusicBytes, backgroundMusicName, backgroundMusicPath, decodeBackgroundMusic, type BackgroundMusicSource } from './background-music.js';
import { backgroundMusicSchema, setBackgroundMusicSchema } from '../shared/contracts.js';
import { prepareMaterial, prepareVideo, validateImage, validateVideo, mediaPath, verifyMedia, discardImport } from './video-media.js';
import { importVideoSchema, importMaterialSchema, renameMaterialSchema, type ImportMaterial, type RenameMaterial, type ImportVideo } from '../shared/contracts.js';
import { ensureProjectGitIgnore, projectFormatVersion, projectPaths } from './project-paths.js';
import { DatabaseSync } from 'node:sqlite';
import { segmentMaterials, addSegmentSchema, editSegmentSchema, snapshotSchema, type Snapshot, batchSchema, type Batch, type ChangeResult, scopeSchema, selectionSchema, scopedOperationSchema, type SegmentScope, type ScopedOperation, type SegmentQueryResult } from '../shared/contracts.js';

function segmentTimestamps(timestamps: SpeechTimestamp[] | undefined, pause: number) {
  return pause ? timestamps?.map(word => ({ ...word, startTime: word.startTime + pause, endTime: word.endTime + pause })) : timestamps;
}

/** HTTP 和未来业务操作的唯一业务入口；数据库不向适配层开放。 */
export function openBusiness(directory: string, speechRuntime: SpeechRuntime = { key: () => '', configPath: '.env' }, verifyRuntime: () => void = () => {}) {
  const paths = projectPaths(directory);
  ensureProjectGitIgnore(paths.projectDirectory);
  const verify = () => { verifyRuntime(); paths.verify(); };
  mkdirSync(paths.mediaDirectory, { recursive: true });
  const db = new DatabaseSync(paths.database);
  try { return initializeBusiness(db, paths, speechRuntime, verify); }
  catch (error) {
    // 包含配音／导出模块的同步初始化；尚未对外受理任务，数据库由此处拥有。
    try { db.close(); }
    catch (cleanup) { throw new ServiceCleanupError([error, cleanup], false, directory, '业务初始化失败'); }
    throw error;
  }
}

function initializeBusiness(db: DatabaseSync, { projectDirectory, database, mediaDirectory }: ReturnType<typeof projectPaths>, speechRuntime: SpeechRuntime, verify: () => void) {
  db.exec('PRAGMA busy_timeout = 1000; PRAGMA synchronous = FULL;');
  const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
  if (version > projectFormatVersion) throw new Error('项目格式更新，请升级 ClapGrid');
  // 旧版通过数据库文件头判断兼容性，升级必须直接提交到主文件。
  if (version > 0 && version < projectFormatVersion) db.exec('PRAGMA journal_mode = DELETE');
  db.exec(`
    BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS project_style (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS export_settings (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS background_music (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS segments (
      id TEXT PRIMARY KEY,
      position INTEGER NOT NULL UNIQUE CHECK (position > 0),
      text TEXT NOT NULL,
      pause REAL NOT NULL DEFAULT 0,
      pause_revision INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS video_assets (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, duration REAL NOT NULL
    );
    CREATE TABLE IF NOT EXISTS segment_video (
      segment_id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, start REAL NOT NULL
    );
    CREATE TABLE IF NOT EXISTS segment_additional_videos (
      segment_id TEXT NOT NULL, position INTEGER NOT NULL, asset_id TEXT NOT NULL, start REAL NOT NULL,
      PRIMARY KEY (segment_id, position)
    );
    CREATE TABLE IF NOT EXISTS visual_assets (id TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS segment_visuals (segment_id TEXT PRIMARY KEY, materials TEXT NOT NULL, composition TEXT);
    CREATE TABLE IF NOT EXISTS project_identity (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      id TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  const segmentColumns = db.prepare('PRAGMA table_info(segments)').all();
  if (!segmentColumns.some(column => column.name === 'pause')) {
    db.exec('ALTER TABLE segments ADD COLUMN pause REAL NOT NULL DEFAULT 0; ALTER TABLE segments ADD COLUMN pause_revision INTEGER NOT NULL DEFAULT 0');
  }
  if (segmentColumns.some(column => column.name === 'visual_note')) {
    db.exec('ALTER TABLE segments DROP COLUMN visual_note');
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'export_tasks'").get()) {
      // 旧预览的输入快照也含说明。保留任务与产物，只清掉用于判断当前性的旧输入。
      db.exec(`UPDATE export_tasks SET value = json_set(value, '$.preview.input', '')
        WHERE json_type(value, '$.preview') = 'object'`);
    }
  }
  db.exec(`PRAGMA user_version = ${projectFormatVersion}; COMMIT; PRAGMA journal_mode = WAL;`);
  db.prepare('INSERT OR IGNORE INTO project_identity VALUES (1, ?, ?)')
    .run(randomUUID(), new Date().toISOString());
  function getProjectStyle() {
    const row = db.prepare('SELECT value FROM project_style WHERE singleton = 1').get();
    return row ? projectStyleSchema.parse(JSON.parse(String(row.value))) : null;
  }
  function getSnapshot(): Snapshot {
    const row = db.prepare('SELECT id, created_at FROM project_identity WHERE singleton = 1').get()!;
    return snapshotSchema.parse({
      project: { id: row.id, directory: projectDirectory, createdAt: row.created_at },
      storage: { database, mediaDirectory },
      exportSettings: getExportSettings(),
      backgroundMusic: getBackgroundMusic(),
      projectStyle: getProjectStyle(),
      segments: db.prepare('SELECT id, ROW_NUMBER() OVER (ORDER BY position) AS "order", text, pause, pause_revision AS pauseRevision FROM segments ORDER BY position').all().map(({ pauseRevision, ...segment }) => {
        const video = db.prepare('SELECT asset_id AS assetId, start FROM segment_video WHERE segment_id = ?').get(segment.id!);
        const additionalVideos = db.prepare('SELECT asset_id AS assetId, start FROM segment_additional_videos WHERE segment_id = ? ORDER BY position').all(segment.id!);
        const legacy = { ...segment, video: video ?? null, ...(additionalVideos.length ? { additionalVideos } : {}) };
        const visuals = db.prepare('SELECT materials, composition FROM segment_visuals WHERE segment_id = ?').get(segment.id!);
        if (!visuals) return legacy;
        const materials = JSON.parse(String(visuals.materials));
        // 文案变化使配音和预览过时；时长一致时保留现有画面编排。
        const visualVersion = createHash('sha256').update(JSON.stringify({ materials, ...(pauseRevision && { pause: segment.pause, pauseRevision }) })).digest('hex');
        return { ...legacy, materials, visualVersion, ...(visuals.composition ? { composition: JSON.parse(String(visuals.composition)) } : {}) };
      }),
      assets: [...db.prepare('SELECT id, name, duration FROM video_assets ORDER BY rowid').all(), ...db.prepare('SELECT value FROM visual_assets ORDER BY rowid').all().map(row => JSON.parse(String(row.value)))],
    });
  }
  function getExportSettings() {
    const row = db.prepare('SELECT value FROM export_settings WHERE singleton = 1').get();
    return exportSettingsSchema.parse(row ? JSON.parse(String(row.value)) : defaultExportSettings);
  }
  function getBackgroundMusic() {
    const row = db.prepare('SELECT value FROM background_music WHERE singleton = 1').get();
    return row ? backgroundMusicSchema.parse(JSON.parse(String(row.value))) : null;
  }
  async function getExportStatus(signal?: AbortSignal): Promise<ExportStatus> {
    const settings = getExportSettings();
    const backgroundMusic = getBackgroundMusic();
    const issues: string[] = [];
    try { await verifyExportMedia(settings, signal); } catch (error) { issues.push((error as Error).message); }
    return { settings, backgroundMusic, output: exportOutput, issues };
  }
  const access = projectAccess();
  // 所有项目变更共用事务边界；仅在提交成功后向 UI / MCP 发布快照。
  function commit(change: () => void, token?: string): Snapshot {
    access.assertWritable(token);
    verify();
    db.exec('BEGIN IMMEDIATE');
    try {
      change();
      const snapshot = getSnapshot();
      db.exec('COMMIT');
      return snapshot;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  const speech = speechTasks(db, mediaDirectory, speechRuntime, getSnapshot, verify, access, (scope, owner) => business.querySegments(scope, owner));
  const exports = exportTasks(db, {
    snapshot: getSnapshot, settings: getExportStatus, speech: speech.getSpeechStatus, previewSpeech: speech.getPreviewSpeech,
    verify, video: id => business.getMedia(id, 'source'), audio: speech.getSpeechRecording,
    access,
  });
  const tables = new Map<string, { owner?: string; ids: string[] }>();
  let closing: Promise<void> | undefined;
  const business = {
    connectTable(owner?: string) { const id = randomUUID(); tables.set(id, { owner, ids: [] }); return id; },
    assertTableOwner(tableId: string, owner?: string) {
      if (!tables.has(tableId) || tables.get(tableId)!.owner !== owner) throw new Error('表格连接已断开或无法确认当前对话面板，请明确指定片段或关闭重开。');
    },
    disconnectTable(id: string) { tables.delete(id); },
    selectSegments(tableId: string, ids: string[], owner?: string) {
      selectionSchema.parse({ tableId, ids });
      business.assertTableOwner(tableId, owner);
      const available = new Set(getSnapshot().segments.map(segment => segment.id));
      tables.set(tableId, { owner, ids: [...new Set(ids)].filter(id => available.has(id)) });
    },
    querySegments(input: SegmentScope, owner?: string): SegmentQueryResult {
      const scope = scopeSchema.parse(input);
      const segments = getSnapshot().segments;
      const connected = [...tables].filter(([, table]) => table.owner === owner).map(([tableId, { ids }]) => ({ tableId, ids: ids.filter(id => segments.some(segment => segment.id === id)) }));
      if (scope.kind === 'selected') {
        if (!scope.tableId && connected.length > 1) return { segments: [], availability: 'ambiguous', message: '当前对话连接多个面板，关联不明确，请明确指定片段。', tables: connected };
        const table = scope.tableId ? connected.find(table => table.tableId === scope.tableId) : connected[0];
        const selected = segments.filter(segment => table?.ids.includes(segment.id));
        return { segments: selected, availability: selected.length ? 'available' : 'unavailable', ...(!selected.length ? { message: '当前对话无可用勾选或面板关联已失效，请明确指定片段或重新勾选。' } : {}), tables: connected };
      }
      return { segments: segments.filter(segment => scope.kind === 'all' || (scope.kind === 'ids' ? scope.ids.includes(segment.id) : segment.text.includes(scope.textContains))), availability: 'available', tables: connected };
    },
    async processScope(token: string, input: ScopedOperation, owner?: string, fixedIds?: string[]) {
      access.editSignal(token);
      const operation = scopedOperationSchema.parse(input);
      // 在第一次让出执行权之前解析并复制目标；后续勾选、筛选及断线不能改变它。
      let matchedIds = fixedIds;
      if (!matchedIds) {
        const targets = business.querySegments(operation.scope, owner);
        if (targets.availability === 'ambiguous') throw new Error('当前对话面板关联不明确，请明确指定片段');
        if (targets.availability === 'unavailable') throw new Error('当前对话无可用选择，请明确指定片段或重新勾选');
        matchedIds = targets.segments.map(segment => segment.id);
      }
      const scope = operation.scope;
      const expectedById = new Map(operation.expected.map(segment => [segment.id, segment]));
      if (expectedById.size !== operation.expected.length) throw new Error('片段快照身份重复，请重新查询后提交');
      // 明确身份及原条件命中的旧目标也进入重读，以逐项反馈变化或删除。
      // 当前新命中的目标必须有查询快照；不能借条件变化静默扩展范围。
      const ids = scope.kind === 'selected' ? matchedIds
        : scope.kind === 'ids' ? [...new Set(scope.ids)]
        : [...new Set([
          ...operation.expected.filter(segment => scope.kind === 'all' || segment.text.includes(scope.textContains)).map(segment => segment.id),
          ...matchedIds,
        ])];
      const changes = ids.map(id => {
        const expected = expectedById.get(id);
        if (!expected) throw new Error('目标集合已变化，请重新查询后提交');
        return { ...operation.action, expected };
      });
      if (!changes.length) return { results: [], summary: { applied: 0, changed: 0, deleted: 0, failed: 0 } };
      return business.modifyBatch(token, { changes });
    },
    async importStyle(token: string, sourceDirectory: string, workspaceDirectory: string) {
      await access.verifyEdit(token); verify();
      return styleStore(projectDirectory).import(sourceDirectory, workspaceDirectory);
    },
    getProjectStylePoster(styleId: string) {
      verify();
      if (getProjectStyle()?.styleId === styleId) return styleStore(projectDirectory).read(styleId).files.get('poster.jpg');
    },
    async setProjectStyle(token: string, input: SetProjectStyle) {
      const { expected, styleId } = setProjectStyleSchema.parse(input);
      await access.verifyEdit(token);
      return commit(() => {
        if ((getProjectStyle()?.styleId ?? null) !== expected) throw new Error('项目风格已变化，请重新读取后修改');
        if (styleId === null) db.exec('DELETE FROM project_style WHERE singleton = 1');
        else {
          const { metadata } = styleStore(projectDirectory).read(styleId);
          db.prepare('INSERT OR REPLACE INTO project_style VALUES (1, ?)').run(JSON.stringify({ styleId, ...metadata }));
        }
      }, token).projectStyle;
    },
    async importPage(token: string, sourceDirectory: string, workspaceDirectory: string) {
      await access.verifyEdit(token); verify();
      return pageStore(projectDirectory).import(sourceDirectory, workspaceDirectory);
    },
    async importVideo(token: string, input: ImportVideo) {
      const signal = access.editSignal(token);
      const { sourcePath } = importVideoSchema.parse(input);
      verify();
      const id = randomUUID();
      try {
        const asset = await prepareVideo(mediaDirectory, id, sourcePath, signal);
        await access.verifyEdit(token);
        commit(() => { db.prepare('INSERT INTO video_assets VALUES (?, ?, ?)').run(asset.id, asset.name, asset.duration); }, token);
        return asset;
      } catch (error) { discardImport(mediaDirectory, id); throw error; }
    },
    async importMaterial(token: string, input: ImportMaterial) {
      const signal = access.editSignal(token);
      const { sourcePath, derivation } = importMaterialSchema.parse(input); verify();
      const id = randomUUID();
      try {
        const asset = await prepareMaterial(mediaDirectory, id, sourcePath, signal);
        await access.verifyEdit(token);
        commit(() => {
          if (derivation) {
            const findInput = db.prepare('SELECT id FROM visual_assets WHERE id = ? UNION ALL SELECT id FROM video_assets WHERE id = ?');
            for (const inputId of derivation.inputs) {
              if (!findInput.get(inputId, inputId)) throw new Error(`派生来源的输入素材不存在：${inputId}`);
            }
            asset.derivation = { ...derivation, createdAt: new Date().toISOString() };
          }
          db.prepare('INSERT INTO visual_assets VALUES (?, ?)').run(id, JSON.stringify(asset));
        }, token);
        return asset;
      } catch (error) { discardImport(mediaDirectory, id); throw error; }
    },
    async renameMaterial(token: string, input: RenameMaterial) {
      const { assetId, expectedName, name } = renameMaterialSchema.parse(input);
      await access.verifyEdit(token);
      const snapshot = commit(() => {
        const asset = getSnapshot().assets.find(asset => asset.id === assetId);
        if (!asset) throw new Error('素材不存在，请重新读取项目');
        if (asset.name !== expectedName) throw new Error('素材名称已变化，请重新读取后修改');
        const native = db.prepare('SELECT id FROM visual_assets WHERE id = ?').get(assetId);
        if (native) db.prepare('UPDATE visual_assets SET value = ? WHERE id = ?').run(JSON.stringify({ ...asset, name }), assetId);
        else db.prepare('UPDATE video_assets SET name = ? WHERE id = ?').run(name, assetId);
      }, token);
      return snapshot.assets.find(asset => asset.id === assetId)!;
    },
    getMedia(id: string, kind: 'source' | 'preview' | 'thumbnail') {
      verify();
      if (!getSnapshot().assets.some(asset => asset.id === id)) throw new Error('素材不存在');
      const asset = getSnapshot().assets.find(asset => asset.id === id)!;
      const path = mediaPath(mediaDirectory, id, asset.kind === 'image' && kind === 'preview' ? 'source' : kind);
      verifyMedia(path);
      return path;
    },
    getExportStatus,
    async setBackgroundMusic(token: string, expected: string | null, source: BackgroundMusicSource | null) {
      const signal = access.editSignal(token);
      setBackgroundMusicSchema.shape.expected.parse(expected);
      const check = () => {
        if ((getBackgroundMusic()?.id ?? null) !== expected) throw new Error('背景乐设置已变化，请重新读取后修改');
      };
      check(); verify();
      const music = source === null ? null : backgroundMusicSchema.parse({ id: randomUUID(), name: backgroundMusicName(source) });
      let ownedPath: string | undefined;
      try {
        if (music && source !== null) {
          const path = backgroundMusicPath(mediaDirectory, music.id);
          const file = await open(path, 'wx', 0o600);
          ownedPath = path;
          try {
            await file.writeFile(backgroundMusicBytes(source, signal), { signal });
            await file.sync();
          } finally { await file.close(); }
          await decodeBackgroundMusic(path, signal);
        }
        await access.verifyEdit(token);
        return commit(() => {
          check();
          if (music) db.prepare('INSERT OR REPLACE INTO background_music VALUES (1, ?)').run(JSON.stringify(music));
          else db.exec('DELETE FROM background_music WHERE singleton = 1');
        }, token).backgroundMusic;
      } catch (error) {
        if (ownedPath) await rm(ownedPath, { force: true });
        throw error;
      }
    },
    async setExportSettings(token: string, input: UpdateExportSettings) {
      const signal = access.editSignal(token);
      const parsed = updateExportSettingsSchema.safeParse(input);
      if (!parsed.success) throw new Error(parsed.error.issues.map(issue => issue.message).join('；'));
      const { expected, settings } = parsed.data;
      const check = () => {
        access.editSignal(token);
        if (JSON.stringify(getExportSettings()) !== JSON.stringify(expected)) throw new Error('导出设置已变化，请重新读取后修改');
      };
      check();
      await verifyExportMedia(settings, signal);
      await access.verifyEdit(token);
      check();
      commit(() => {
        check();
        db.prepare('INSERT OR REPLACE INTO export_settings VALUES (1, ?)').run(JSON.stringify(settings));
      }, token);
      return settings;
    },
    async getCurrentExportSettings() {
      access.assertAllowed('edit');
      const status = await getExportStatus();
      access.assertAllowed('edit');
      if (JSON.stringify(getExportSettings()) !== JSON.stringify(status.settings)) throw new Error('导出设置已变化，请重新读取');
      if (status.issues.length) throw new Error(status.issues.join('；'));
      return { ...status.settings, ...exportOutput };
    },
    getSpeechStatus: speech.getSpeechStatus,
    submitSpeech: speech.submitSpeech,
    submitSpeechBatch: speech.submitSpeechBatch,
    replaySpeech: speech.replaySpeech,
    replaySpeechBatch: speech.replaySpeechBatch,
    setVoice: speech.setVoice,
    async getVisualContext(segmentId: string, signal?: AbortSignal) {
      verify();
      const snapshot = getSnapshot(); const segment = snapshot.segments.find(segment => segment.id === segmentId);
      if (!segment) throw new Error('口播片段不存在');
      const audio = speech.getCurrentSpeech(segmentId);
      const speechDuration = await decodedSpeechDuration(audio.path, signal);
      const { pause, composition, visualVersion } = segment;
      const duration = pause + speechDuration;
      const latest = getSnapshot().segments.find(item => item.id === segmentId);
      if ((getProjectStyle()?.styleId ?? null) !== (snapshot.projectStyle?.styleId ?? null) || JSON.stringify(latest) !== JSON.stringify(segment) || speech.getCurrentSpeechAudio(segmentId) !== audio.path) throw new Error('制作输入已变化，请重新查询');
      return { projectStyle: snapshot.projectStyle, page: { canvas: { width: 1920, height: 1080 }, fps: snapshot.exportSettings.fps, assetUrls: Object.fromEntries(segmentMaterials(segment).map(id => [id, `/assets/${id}`])), limits: { files: 256, bytes: 33554432 }, readyTimeoutSeconds: 120, style: { moduleUrl: '/style/lib/', importTool: 'clapgrid_import_style', setTool: 'clapgrid_set_project_style', limits: { files: 256, bytes: 33554432 } } }, segment, assets: snapshot.assets.filter(asset => segmentMaterials(segment).includes(asset.id)), duration, pause, speechDuration, timestamps: segmentTimestamps(audio.timestamps, pause) ?? null,
        compositionCurrent: !!composition && composition.inputVersion === visualVersion && Math.abs(composition.duration - duration) <= 0.001 };
    },
    async inspectPage(input: CheckPage | PageFrames, signal: AbortSignal) {
      verify();
      signal.throwIfAborted();
      const release = access.beginTask('page-inspection');
      try {
        const snapshot = getSnapshot();
        const segment = snapshot.segments.find(segment => segment.id === input.segmentId);
        if (!segment) throw new Error('口播片段不存在');
        const plan = segment.composition;
        if (!plan || plan.inputVersion !== segment.visualVersion) throw new Error('画面编排缺失或待更新，请先保存当前编排');
        const layers = plan.layers.flatMap((layer, layerIndex) =>
          layer.kind === 'page' && (input.layerIndex === undefined || input.layerIndex === layerIndex) ? [{ layer, layerIndex }] : []);
        if (!layers.length) throw new Error('当前编排中没有匹配的页面图层');
        const sampling = 'sampling' in input ? input.sampling : undefined;
        if (sampling && layers.length !== 1) throw new Error('编排包含多个页面图层，请指定 layerIndex 后抽帧');
        let timestamps: SpeechTimestamp[] | undefined;
        let speechIssue: string | undefined;
        if (!sampling) {
          try { timestamps = segmentTimestamps(speech.getCurrentSpeech(segment.id).timestamps, segment.pause); }
          catch (error) { speechIssue = `无可用于对齐的配音：${(error as Error).message}`; }
        }
        return await inspectPages({ projectDirectory, segmentId: segment.id, text: segment.text, timestamps, speechIssue,
          styleId: snapshot.projectStyle?.styleId, settings: snapshot.exportSettings, layers, sampling, signal,
          asset(id) {
            const asset = snapshot.assets.find(asset => asset.id === id);
            if (!asset) throw new Error('页面声明的素材缺失');
            return { path: business.getMedia(id, 'source'), mime: asset.mime ?? (asset.kind === 'image' ? 'image/png' : 'video/mp4') };
          },
        });
      } finally { release(); }
    },
    submitPreview: exports.submitPreview,
    getVisualPreviews: exports.getVisualPreviews,
    submitExport: () => exports.submitExport(),
    getExportTasks: exports.getExportTasks,
    contactSheet: exports.contactSheet,
    cancelExport: exports.cancelExport,
    getExportFile: exports.getExportFile,
    getSpeechAudio: speech.getSpeechAudio,
    getCurrentSpeech: speech.getCurrentSpeech,
    getCurrentSpeechAudio: speech.getCurrentSpeechAudio,
    getSnapshot,
    acquire: access.acquire, release: access.release, retainEdit: access.retainEdit,
    getModification: () => access.getActivity().modification,
    getActivity() {
      const { modification, task } = access.getActivity();
      return { modification, taskLocked: task !== null };
    },
    owns: access.owns,
    addSegment(text: string, token?: string): Snapshot {
      access.assertWritable(token);
      addSegmentSchema.parse({ text });
      return commit(() => {
        db.prepare('INSERT INTO segments (id, position, text) SELECT ?, COALESCE(MAX(position), 0) + 1, ? FROM segments')
          .run(randomUUID(), text);
      }, token);
    },
    editSegment(id: string, text: string, token?: string): Snapshot {
      return business.updateSegment(id, { text }, token);
    },
    updateSegment(id: string, fields: { text: string }, token?: string): Snapshot {
      access.assertWritable(token);
      const patch = editSegmentSchema.parse({ id, ...fields });
      return commit(() => {
        const result = db.prepare('UPDATE segments SET text = ? WHERE id = ?').run(patch.text, id);
        if (result.changes !== 1) throw new Error('口播片段不存在，请刷新后重试。');
      }, token);
    },
    async modifyBatch(token: string, input: Batch) {
      access.editSignal(token);
      const { changes } = batchSchema.parse(input);
      const results: ChangeResult[] = [];
      // 同批删除造成的序号收缩不算外部变化，内容仍逐项重读核对。
      const submittedOrder = new Map(getSnapshot().segments.map(segment => [segment.id, segment.order]));
      const matches = (current: Segment, expected: Segment) => current.text === expected.text && current.pause === expected.pause
        && (submittedOrder.get(current.id) ?? current.order) === expected.order
        && JSON.stringify([current.materials, current.composition, current.visualVersion, current.video, current.additionalVideos ?? []])
          === JSON.stringify([expected.materials, expected.composition, expected.visualVersion, expected.video, expected.additionalVideos ?? []]);
      for (const [index, change] of changes.entries()) {
        await setImmediate();
        await access.verifyEdit(token);
        const id = 'expected' in change ? change.expected.id : undefined;
        try {
          // 每个目标都在持有修改权的事务内重新读取；比较与提交之间不让出执行权。
          let result: ChangeResult = { index, id, outcome: 'applied', message: '已完成' };
          let compositionSpeech: string | undefined;
          if (change.kind === 'video' || change.kind === 'videos' || change.kind === 'composition') {
            const current = getSnapshot().segments.find(segment => segment.id === id);
            if (!current) { results.push({ index, id, outcome: 'deleted', message: '口播片段已删除，已跳过' }); continue; }
            if (!matches(current, change.expected)) {
              results.push({ index, id, outcome: 'changed', message: '目标内容已变化，请重新查询', current }); continue;
            }
            if (change.kind === 'composition') {
              verify();
              if (!current.visualVersion) throw new Error('请先确认本句画面素材');
              const { plan } = change;
              const materials = segmentMaterials(current);
              if (plan.layers.some(layer => layerAssets(layer).some(id => !materials.includes(id)) || layer.to > plan.duration || layer.from >= layer.to || layer.x + layer.width > 1.000001 || layer.y + layer.height > 1.000001)) throw new Error('编排素材、空间或时间超出范围');
              for (const layer of plan.layers) if (layer.kind === 'page') pageStore(projectDirectory).read(layer.pageId);
              const background = plan.layers.filter(layer => layer.role === 'background');
              if (!background.length || background.some(layer => layer.z !== 0) || plan.layers.some(layer => layer.role === 'overlay' && layer.z === 0)) throw new Error('背景应位于底层，叠加素材须位于背景之上');
              const intervals = background.sort((a, b) => a.from - b.from); let end = 0;
              for (const layer of intervals) { if (Math.abs(layer.from - end) > 0.00001) throw new Error('背景必须连续覆盖整句，不能重叠或缺失'); end = layer.to; }
              if (Math.abs(end - plan.duration) > 0.00001 || materials.some(assetId => !plan.layers.some(layer => layerAssets(layer).includes(assetId)))) throw new Error('编排必须覆盖整句并使用本句全部素材');
              compositionSpeech = speech.getCurrentSpeechAudio(current.id);
              const duration = current.pause + await decodedSpeechDuration(compositionSpeech, access.editSignal(token));
              if (Math.abs(plan.duration - duration) > 0.001) throw new Error(`编排时长 ${plan.duration} 秒与片段时长 ${duration} 秒不一致，请更新编排`);
              await access.verifyEdit(token);
            }
          }
          const references = change.kind === 'videos' ? change.videos : change.kind === 'video' && change.assetId ? [{ assetId: change.assetId, start: change.start }] : [];
          for (const reference of references) {
            const asset = getSnapshot().assets.find(asset => asset.id === reference.assetId);
            if (!asset) throw new Error('素材不存在');
            const duration = await validateVideo(business.getMedia(asset.id, 'source'), access.editSignal(token));
            if (reference.start >= duration) throw new Error('视频起点必须大于等于零且严格小于视频时长');
            await access.verifyEdit(token);
          }
          if (change.kind === 'materials') {
            for (const assetId of change.assetIds) {
              const asset = getSnapshot().assets.find(asset => asset.id === assetId);
              if (!asset) throw new Error('素材不存在');
              const path = business.getMedia(asset.id, 'source');
              if (asset.kind === 'image') await validateImage(path, access.editSignal(token));
              else await validateVideo(path, access.editSignal(token));
              await access.verifyEdit(token);
            }
          }
          commit(() => {
            if (change.kind === 'reorder') {
              const currentIds = getSnapshot().segments.map(segment => segment.id);
              if (JSON.stringify(currentIds) !== JSON.stringify(change.expectedIds)) {
                result = { index, outcome: 'changed', message: '项目顺序或片段集合已变化，请重新查询后重排' }; return;
              }
              if (change.ids.length !== currentIds.length || new Set(change.ids).size !== currentIds.length || change.ids.some(id => !currentIds.includes(id))) {
                throw new Error('重排必须恰好包含全部片段身份');
              }
              // 先移至现有最大值之外，避免 UNIQUE 位置约束的交换冲突。
              const offset = Number(db.prepare('SELECT COALESCE(MAX(position), 0) AS maximum FROM segments').get()!.maximum);
              for (const [position, id] of change.ids.entries()) db.prepare('UPDATE segments SET position = ? WHERE id = ?').run(offset + position + 1, id);
              for (const [position, id] of change.ids.entries()) db.prepare('UPDATE segments SET position = ? WHERE id = ?').run(position + 1, id);
              return;
            }
            if (change.kind === 'paste') {
              const lines = change.text.split(/\r\n|\r|\n/).filter(line => line.trim().length > 0);
              for (const text of lines) db.prepare('INSERT INTO segments (id, position, text) SELECT ?, COALESCE(MAX(position), 0) + 1, ? FROM segments').run(randomUUID(), text);
              return;
            }
            if (change.kind === 'add') {
              const newId = randomUUID();
              if (change.relative) {
                const { anchor, placement, expectedIds } = change.relative;
                const current = getSnapshot().segments;
                const currentAnchor = current.find(segment => segment.id === anchor.id);
                if (!currentAnchor) { result = { index, outcome: 'deleted', message: '锚点口播片段已删除，请重新选择' }; return; }
                if (JSON.stringify(currentAnchor) !== JSON.stringify(anchor) || JSON.stringify(current.map(segment => segment.id)) !== JSON.stringify(expectedIds)) {
                  result = { index, outcome: 'changed', message: '锚点内容或项目顺序已变化，请重新选择后添加' }; return;
                }
                const ids = current.map(segment => segment.id);
                ids.splice(ids.indexOf(anchor.id) + (placement === 'after' ? 1 : 0), 0, newId);
                // 校验、移动位置与插入共享同一事务；失败不会遗留末尾片段。
                const offset = Number(db.prepare('SELECT COALESCE(MAX(position), 0) AS maximum FROM segments').get()!.maximum) + ids.length;
                for (const [position, segment] of current.entries()) db.prepare('UPDATE segments SET position = ? WHERE id = ?').run(offset + position + 1, segment.id);
                for (const [position, id] of ids.entries()) {
                  if (id === newId) db.prepare('INSERT INTO segments (id, position, text) VALUES (?, ?, ?)').run(id, position + 1, change.text);
                  else db.prepare('UPDATE segments SET position = ? WHERE id = ?').run(position + 1, id);
                }
                result.id = newId; return;
              }
              db.prepare('INSERT INTO segments (id, position, text) SELECT ?, COALESCE(MAX(position), 0) + 1, ? FROM segments')
                .run(newId, change.text);
              result.id = newId;
              return;
            }
            const current = getSnapshot().segments.find(segment => segment.id === id);
            if (!current) {
              result = { index, id, outcome: 'deleted', message: '口播片段已删除，已跳过' }; return;
            }
            if (!matches(current, change.expected)) {
              result = { index, id, outcome: 'changed', message: '目标内容已变化，请核对最新内容后重新提交', current }; return;
            }
            if (change.kind === 'edit') db.prepare('UPDATE segments SET text = ? WHERE id = ?').run(change.text, id!);
            else if (change.kind === 'pause') {
              if (current.pause !== change.seconds) db.prepare('UPDATE segments SET pause = ?, pause_revision = pause_revision + 1 WHERE id = ?').run(change.seconds, id!);
            }
            else if (change.kind === 'materials') {
              if (new Set(change.assetIds).size !== change.assetIds.length || change.assetIds.some(assetId => !getSnapshot().assets.some(asset => asset.id === assetId))) throw new Error('素材不存在或重复');
              db.prepare('INSERT INTO segment_visuals VALUES (?, ?, NULL) ON CONFLICT(segment_id) DO UPDATE SET materials = excluded.materials').run(id!, JSON.stringify(change.assetIds));
            } else if (change.kind === 'composition') {
              if (speech.getCurrentSpeechAudio(current.id) !== compositionSpeech) throw new Error('配音已变化，请重新查询后编排');
              db.prepare('UPDATE segment_visuals SET composition = ? WHERE segment_id = ?').run(JSON.stringify({ ...change.plan, inputVersion: current.visualVersion }), id!);
            } else if (change.kind === 'video' || change.kind === 'videos') {
              db.prepare('INSERT INTO segment_visuals VALUES (?, ?, NULL) ON CONFLICT(segment_id) DO UPDATE SET materials = excluded.materials, composition = NULL').run(id!, JSON.stringify([...new Set(references.map(reference => reference.assetId))]));
              db.prepare('DELETE FROM segment_video WHERE segment_id = ?').run(id!);
              db.prepare('DELETE FROM segment_additional_videos WHERE segment_id = ?').run(id!);
              const [first, ...rest] = references;
              if (first) db.prepare('INSERT INTO segment_video VALUES (?, ?, ?)').run(id!, first.assetId, first.start);
              for (const [position, reference] of rest.entries()) db.prepare('INSERT INTO segment_additional_videos VALUES (?, ?, ?, ?)').run(id!, position, reference.assetId, reference.start);
            } else {
              db.prepare('DELETE FROM segment_visuals WHERE segment_id = ?').run(id!);
              db.prepare('DELETE FROM segment_video WHERE segment_id = ?').run(id!);
              db.prepare('DELETE FROM segment_additional_videos WHERE segment_id = ?').run(id!);
              db.prepare('DELETE FROM segments WHERE id = ?').run(id!);
            }
          }, token);
          results.push(result);
        } catch (error) {
          results.push({ index, id, outcome: 'failed', message: error instanceof Error ? `保存失败：${error.message}` : '保存失败，本项未提交' });
        }
      }
      const summary = { applied: 0, changed: 0, deleted: 0, failed: 0 };
      for (const result of results) summary[result.outcome]++;
      return { results, summary };
    },
    close(deadline = Date.now() + SERVICE_CLEANUP_MS, requestsStopped: Promise<unknown> = Promise.resolve()) {
      return closing ??= (async () => {
        // 两类任务先同时收到取消；确认全部停止写入后才能关闭数据库。
        const results = await Promise.allSettled([
          beforeServiceDeadline(deadline, '在途请求停止', () => requestsStopped),
          beforeServiceDeadline(deadline, '配音任务停止', () => speech.close()),
          beforeServiceDeadline(deadline, '导出任务停止', () => exports.close()),
        ]);
        const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
        if (errors.length) throw new ServiceCleanupError(errors, false, projectDirectory, '业务关闭失败');
        await beforeServiceDeadline(deadline, '数据库关闭', () => db.close());
      })();
    },
  };
  return business;
}
