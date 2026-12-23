/** Runs one search pattern to the end, off the UI thread. See regexProbe.ts. */
self.onmessage = (event: MessageEvent<{ texts: string[]; source: string; flags: string }>) => {
    const { texts, source, flags } = event.data;
    try {
        for (const text of texts) {
            const re = new RegExp(source, flags);
            let match: RegExpExecArray | null;
            while ((match = re.exec(text)) !== null) {
                if (match.index === re.lastIndex) re.lastIndex++;
            }
        }
    } catch { /* an invalid pattern is reported by the find bar itself */ }
    self.postMessage("done");
};
// The time limit counts from here, not from when the thread was asked for.
self.postMessage("ready");
