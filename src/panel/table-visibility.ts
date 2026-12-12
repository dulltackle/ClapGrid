import { useEffect, useState, type RefObject } from 'react';

/** AG Grid 会保留视口外的行和编辑器，不能仅凭行节点存在判断表格可见。 */
export function useTableVisibility(grid: RefObject<HTMLElement | null>, empty: boolean) {
  const [visible, setVisible] = useState<'rows' | 'empty' | null>(null);
  const expected = empty ? 'empty' : 'rows';
  useEffect(() => {
    const root = grid.current!;
    const selector = empty ? '[data-empty-project]' : '.ag-row[row-id]';
    const observed = new Set<Element>();
    const shown = new Set<Element>();
    const update = () => setVisible(shown.size ? expected : null);
    const observer = new IntersectionObserver(entries => {
      for (const { target, intersectionRatio } of entries) {
        if (observed.has(target) && intersectionRatio > 0) shown.add(target);
        else shown.delete(target);
      }
      update();
    });
    const sync = () => {
      for (const node of observed) {
        if (root.contains(node) && node.matches(selector)) continue;
        observer.unobserve(node);
        observed.delete(node);
        shown.delete(node);
      }
      for (const node of root.querySelectorAll(selector)) {
        if (observed.has(node)) continue;
        observed.add(node);
        observer.observe(node);
      }
      update();
    };
    const changes = new MutationObserver(sync);
    changes.observe(root, { childList: true, subtree: true, attributeFilter: ['data-empty-project', 'row-id'] });
    sync();
    return () => { changes.disconnect(); observer.disconnect(); };
  }, [grid, empty, expected]);
  return visible === expected ? visible : 'rendering';
}
