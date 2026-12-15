import { directoryStore } from './directory-store.mjs';

export function subtitleStore(projectDirectory: string) {
  return directoryStore(projectDirectory, 'subtitles', files => {
    if (!files.has('subtitle.js')) throw new Error('字幕模块必须包含 subtitle.js');
  }, '字幕模块');
}
