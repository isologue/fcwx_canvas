/** 按数组下标移动元素，供拖拽排序的本地乐观更新与测试共用。 */
export function moveListItem<T>(items: T[], from: number, to: number): T[] {
    if (from === to || from < 0 || to < 0 || from >= items.length || to >= items.length) return items;
    const next = [...items];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    return next;
}

/**
 * 通用指针拖拽排序：按 selector 找同级可排序元素（用它们的纵向中点判断目标位置），
 * 移动时调用 onMove(from, to) 做本地重排，松手/取消时调用 onEnd 持久化。
 * 挂载在折叠卡片标题的拖拽把手上，折叠状态也能排序。
 */
export function startPointerReorder(options: { index: number; selector: string; onMove: (from: number, to: number) => void; onEnd: () => void | Promise<void> }) {
    const { selector, onMove, onEnd } = options;
    let current = options.index;
    let finished = false;
    const move = (event: PointerEvent) => {
        const targets = Array.from(document.querySelectorAll<HTMLElement>(selector));
        if (!targets.length) return;
        const hovered = targets.findIndex((element) => {
            const rect = element.getBoundingClientRect();
            return event.clientY < rect.top + rect.height / 2;
        });
        const to = hovered < 0 ? targets.length - 1 : hovered;
        if (to === current || to < 0) return;
        const from = current;
        current = to;
        onMove(from, to);
    };
    const finish = () => {
        if (finished) return;
        finished = true;
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        window.removeEventListener("blur", finish);
        void onEnd();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    window.addEventListener("blur", finish);
}
