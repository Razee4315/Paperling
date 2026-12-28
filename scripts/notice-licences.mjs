// LEGAL-02. MIT-0 shares the opening grant with MIT but leaves out the
// condition to retain the notice. A shortest-text search picked MIT-0.
export const mitCondition = /the above copyright notice and this permission notice\s+shall be included in all copies or substantial portions/i;
export const mitZero = /MIT No Attribution \(MIT-0\)/i;

export function isMit(text) {
    const flat = text.replace(/\s+/g, " ");
    return !mitZero.test(flat) && /permission is hereby granted, free of charge/i.test(flat)
        && mitCondition.test(flat) && /the software is provided "as is"/i.test(flat);
}

// Choose MIT only for these exact, reviewed alternatives. A new release,
// an added AND term or a different expression must be reviewed again.
const mitChoices = new Set([
    "jszip 3.10.1 (MIT OR GPL-3.0-or-later)",
    "linux-raw-sys 0.12.1 Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT",
    "rustix 1.1.7 Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT",
]);

export function requiredTexts(packages, texts) {
    const used = new Set();
    for (const { name, version, licence } of packages) {
        const selected = mitChoices.has(`${name} ${version} ${licence}`) ? "MIT" : licence;
        const ids = (selected ?? "").split(/[\s()]+/).filter((id) => id && !/^(OR|AND|WITH)$/.test(id));
        if (!ids.length) throw new Error(`Missing licence for ${name} ${version}`);
        for (const id of ids) {
            if (!texts.get(id)?.trim()) throw new Error(`Missing ${id} licence text for ${name} ${version}`);
            used.add(id);
        }
    }
    if (used.has("MIT") && !isMit(texts.get("MIT"))) throw new Error("Invalid MIT licence text");
    return used;
}
