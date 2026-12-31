/** Bound the whole request, including reading its response body. Abort the underlying request too. */
export async function withRequestDeadline<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    timeoutMs: number,
    timeoutMessage: string,
    parent?: AbortSignal | null,
): Promise<T> {
    const controller = new AbortController();
    const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
    if (signal.aborted) throw signal.reason;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                    const error = new Error(timeoutMessage);
                    reject(error);
                    controller.abort(error);
                }, timeoutMs);
            }),
            operation(signal),
        ]);
    } finally {
        clearTimeout(timer);
    }
}
