// The saved pane width, divider drag and keyboard range must agree.
export const MIN_RATIO = 0.2;
export const MAX_RATIO = 0.8;

export const clampRatio = (value: number): number =>
    Number.isFinite(value) ? Math.max(MIN_RATIO, Math.min(MAX_RATIO, value)) : 0.5;
