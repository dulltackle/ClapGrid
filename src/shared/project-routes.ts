/** 项目 POST 接口。GET（包括试听和进度查询）只读，不进入修改权交接。 */
export const projectRoutes = {
  submitSpeech: { panel: '/api/speech/submit', codex: '/api/codex/speech/submit' },
  setVoice: { panel: '/api/speech/voice', codex: '/api/codex/speech/voice' },
  submitSpeechBatch: { panel: '/api/speech/batch', codex: '/api/codex/speech/batch' },
  submitExport: { panel: '/api/exports/submit', codex: '/api/codex/exports/submit' },
  previewSegment: { panel: '/api/visual-previews/submit', codex: '/api/codex/visual-previews/submit' },
  checkPage: { panel: '/api/page/check', codex: '/api/codex/page/check' },
  pageFrames: { panel: '/api/page/frames', codex: '/api/codex/page/frames' },
  importVideo: { panel: '/api/video/import', codex: '/api/codex/import-video' },
  importMaterial: { panel: '/api/material/import', codex: '/api/codex/import-material' },
  renameMaterial: { panel: '/api/material/rename', codex: '/api/codex/rename-material' },
  saveExportSettings: { panel: '/api/export-settings', codex: '/api/codex/export-settings' },
  setBackgroundMusic: { panel: '/api/background-music', codex: '/api/codex/background-music' },
  addSegment: { panel: '/api/segments/add' },
  editSegment: { panel: '/api/segments/edit' },
  modifyBatch: { panel: '/api/segments/modify', codex: '/api/codex/modify' },
  processSegments: { codex: '/api/codex/process' },
  prepareEdit: { codex: '/api/codex/prepare-edit' },
  setProjectStyle: { panel: '/api/project-style', codex: '/api/codex/project-style' },
  importStyle: { panel: '/api/style/import', codex: '/api/codex/import-style' },
  importPage: { panel: '/api/page/import', codex: '/api/codex/import-page' },
  querySegments: { shared: '/api/segments/query' },
  contactSheet: { shared: '/api/exports/contact-sheet' },
  cancelExport: { shared: '/api/exports/cancel' },
} as const;

export type ProjectOperation = keyof typeof projectRoutes;
