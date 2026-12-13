import type { z } from 'zod';
import { projectRoutes, type ProjectOperation } from '../shared/project-routes.js';
import {
  addSegmentSchema, batchSchema, editSegmentSchema, importMaterialSchema, importPageSchema,
  importVideoSchema, renameMaterialSchema, scopedOperationSchema, setBackgroundMusicSchema,
  setProjectStyleSchema, updateExportSettingsSchema,
} from '../shared/contracts.js';

type Rule = { handoff: 'codex' | 'never'; edit?: z.ZodType };

const rules: Record<ProjectOperation, Rule> = {
  submitSpeech: { handoff: 'codex' },
  setVoice: { handoff: 'codex' },
  submitSpeechBatch: { handoff: 'codex' },
  submitExport: { handoff: 'codex' },
  previewSegment: { handoff: 'codex' },
  checkPage: { handoff: 'codex' },
  pageFrames: { handoff: 'codex' },
  importVideo: { handoff: 'codex', edit: importVideoSchema },
  importMaterial: { handoff: 'codex', edit: importMaterialSchema },
  renameMaterial: { handoff: 'codex', edit: renameMaterialSchema },
  saveExportSettings: { handoff: 'codex', edit: updateExportSettingsSchema },
  setBackgroundMusic: { handoff: 'codex', edit: setBackgroundMusicSchema },
  addSegment: { handoff: 'never', edit: addSegmentSchema },
  editSegment: { handoff: 'never', edit: editSegmentSchema },
  modifyBatch: { handoff: 'codex', edit: batchSchema },
  processSegments: { handoff: 'codex', edit: scopedOperationSchema },
  prepareEdit: { handoff: 'codex' },
  setProjectStyle: { handoff: 'codex', edit: setProjectStyleSchema },
  importStyle: { handoff: 'codex', edit: importPageSchema },
  importPage: { handoff: 'codex', edit: importPageSchema },
  querySegments: { handoff: 'never' },
  contactSheet: { handoff: 'never' },
  cancelExport: { handoff: 'never' },
};

type Operation = { name: ProjectOperation; codex: boolean; handoff: boolean; edit?: z.ZodType };
const operations = new Map<string, Operation>();
for (const name of Object.keys(projectRoutes) as ProjectOperation[]) {
  const rule = rules[name];
  for (const [source, path] of Object.entries(projectRoutes[name])) {
    const codex = source === 'codex';
    operations.set(path, { name, codex, handoff: codex && rule.handoff === 'codex', edit: rule.edit });
  }
}

export function projectOperation(path: string, method: string | undefined) {
  if (method === 'GET' && path === projectRoutes.saveExportSettings.panel) return undefined;
  return operations.get(path);
}
