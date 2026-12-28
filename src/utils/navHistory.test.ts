import { describe, it, expect, vi } from "vitest";
import { createNavController, emptyNavHistory, navigateBack, navigateForward, navTargetLabel, recordNavigation } from "./navHistory";

const A = { path: "C:/a.md", line: 10 };
const B = { path: "C:/b.md", line: 1 };
const C = { path: "C:/c.md", line: 5 };

describe("navigation history (NAV-13)", () => {
    it("goes back and forward like a browser", () => {
        let h = recordNavigation(emptyNavHistory(), A); // A -> B
        h = recordNavigation(h, B); // B -> C
        const back1 = navigateBack(h, C)!;
        expect(back1.target).toEqual(B);
        const back2 = navigateBack(back1.history, B)!;
        expect(back2.target).toEqual(A);
        expect(navigateBack(back2.history, A)).toBeNull();
        const fwd = navigateForward(back2.history, A)!;
        expect(fwd.target).toEqual(B);
        expect(navigateForward(fwd.history, B)!.target).toEqual(C);
    });

    it("a new jump clears forward history and ignores duplicate entries", () => {
        let h = recordNavigation(emptyNavHistory(), A);
        h = navigateBack(h, B)!.history;
        expect(h.forward).toEqual([B]);
        h = recordNavigation(h, A);
        h = recordNavigation(h, A);
        expect(h.forward).toEqual([]);
        expect(h.back).toEqual([A]);
    });
});

describe("navigation targets and successful jumps", () => {
    const setup = () => {
        let shown = emptyNavHistory();
        const nav = createNavController((next) => { shown = next; });
        const targets = () => [navTargetLabel(shown.back), navTargetLabel(shown.forward)];
        return { nav, targets, snapshot: () => shown };
    };

    it("shows the next filename and line without exposing parent directories", () => {
        const { nav, targets, snapshot } = setup();
        expect(targets()).toEqual([undefined, undefined]);
        nav.record({ path: "C:\\Private\\Draft 2.md", line: 42 });
        expect(targets()).toEqual(["Draft 2.md:42", undefined]);
        nav.record({ path: "c:/private/Draft 2.md", line: 42 });
        expect(snapshot().back).toHaveLength(1);
        nav.record({ path: "/notes/日本語.md", line: 3 });
        expect(targets()).toEqual(["日本語.md:3", undefined]);
    });

    it("drops Forward only after a successful new jump from an untitled buffer", async () => {
        const { nav, targets } = setup();
        nav.record(A);
        nav.record(B);
        await nav.move("back", C, () => true, vi.fn());
        expect(await nav.follow(null, "/locked.md", async () => false)).toBeNull();
        expect(targets()).toEqual(["a.md:10", "c.md:5"]);
        expect(await nav.follow(null, "/notes/next.md", async () => true)).toBe("/notes/next.md");
        expect(targets()).toEqual(["a.md:10", undefined]);
    });

    it("keeps POSIX backslashes and strips directional overrides from a hint only", () => {
        const path = "/work/drafts\\title\u202E.md";
        const entry = { path, line: 7 };
        expect(navTargetLabel([entry])).toBe("drafts\\title.md:7");
        expect(entry.path).toBe(path);
    });

    it("leaves an unrelated open alone when the requested stack is empty", async () => {
        const { nav, targets } = setup();
        const activate = vi.fn(() => true);
        const reveal = vi.fn();
        await nav.move("back", A, activate, reveal);
        await nav.move("forward", A, activate, reveal);
        expect(activate).not.toHaveBeenCalled();
        expect(reveal).not.toHaveBeenCalled();
        expect(targets()).toEqual([undefined, undefined]);
    });

    it("uses the committed stacks even before the title bar rerenders", () => {
        const { nav, targets } = setup();
        const later = { ...A, line: 18 };
        const last = { ...A, line: 25 };
        const reveal = vi.fn();
        nav.record(A);
        nav.record(later);
        void nav.move("back", last, () => true, reveal);
        expect(targets()).toEqual(["a.md:10", "a.md:25"]);
        void nav.move("back", later, () => true, reveal);
        expect(targets()).toEqual([undefined, "a.md:18"]);
        void nav.move("forward", A, () => true, reveal);
        expect(reveal.mock.calls).toEqual([[later], [A], [later]]);
        expect(targets()).toEqual(["a.md:10", "a.md:25"]);
    });

    it("renames both stacks at path boundaries and retries the renamed file", async () => {
        const { nav, targets, snapshot } = setup();
        const adjacent = { path: "C:/Notes2/keep.md", line: 2 };
        nav.record(adjacent);
        nav.record({ path: "c:/notes/First.md", line: 7 });
        nav.record(B);
        await nav.move("back", { path: "C:\\Notes\\Sub\\Next.md", line: 11 }, () => true, vi.fn());
        nav.rename("C:\\Notes", "C:\\Work");
        nav.rename("c:/work/first.md", "C:\\Work\\Start.md");
        const before = snapshot();
        expect(before.back).toEqual([adjacent, { path: "C:\\Work\\Start.md", line: 7 }]);
        expect(before.forward).toEqual([{ path: "C:\\Work\\Sub\\Next.md", line: 11 }]);
        expect(targets()).toEqual(["Start.md:7", "Next.md:11"]);
        const reveal = vi.fn();
        await nav.move("back", B, async () => false, reveal);
        expect(snapshot()).toBe(before);
        await nav.move("back", B, async ({ path }) => path === "C:\\Work\\Start.md", reveal);
        expect(reveal).toHaveBeenCalledOnce();
        expect(reveal).toHaveBeenCalledWith(before.back[1]);
    });

    it("keeps literal POSIX names and the latest origin during a delayed navigation", async () => {
        const { nav, snapshot } = setup();
        nav.record({ path: "/Old/file\\part.md", line: 9 });
        nav.record(A);
        const loading = nav.move("back", { path: "/Old/b.md", line: 5 }, async () => true, vi.fn());
        nav.rename("/Old", "/New");
        await loading;
        expect(snapshot().back).toEqual([{ path: "/New/file\\part.md", line: 9 }]);
        expect(snapshot().forward).toEqual([{ path: "/New/b.md", line: 5 }]);
        const following = nav.follow({ path: "/New/b.md", line: 5 }, A.path, async () => true);
        nav.rename("/New/b.md", "/New/B.md");
        expect(await following).toBe(A.path);
        expect(snapshot().back[1]).toEqual({ path: "/New/B.md", line: 5 });
    });

    it("preserves both stacks after a failed Back, Forward or new link and allows retry", async () => {
        const { nav, snapshot, targets } = setup();
        const reveal = vi.fn();
        nav.record(A);
        nav.record(B);
        await nav.move("back", C, async () => true, reveal);
        expect(reveal).toHaveBeenCalledWith(B);
        expect(targets()).toEqual(["a.md:10", "c.md:5"]);
        const before = snapshot();
        await nav.move("back", B, async () => false, reveal);
        await nav.move("forward", B, async () => false, reveal);
        expect(await nav.follow(B, "/locked.md", async () => false)).toBeNull();
        expect(snapshot()).toBe(before);
        expect(reveal).toHaveBeenCalledOnce();
        await nav.move("back", B, async () => true, reveal);
        expect(reveal).toHaveBeenLastCalledWith(A);
        expect(targets()).toEqual([undefined, "b.md:1"]);
        expect(await nav.follow(A, C.path, async () => true)).toBe(C.path);
        expect(targets()).toEqual(["a.md:10", undefined]);
    });

    it("retains an absolute UNC path when its parent changes spelling", () => {
        const { nav, snapshot } = setup();
        nav.record({ path: "//Server/Share/Notes/Note.md", line: 3 });
        nav.rename("\\\\server\\share\\notes", "\\\\Server\\Share\\NOTES");
        expect(snapshot().back[0].path).toBe("\\\\Server\\Share\\NOTES\\Note.md");
    });

    it("only retraces successful links from the linked note, including after rename or Forward", async () => {
        const { nav } = setup();
        await nav.follow(A, B.path, async () => true);
        expect(nav.returnTarget(C)).toBeNull();
        expect(nav.returnTarget(null)).toBeNull();
        expect(nav.returnTarget(B)).toEqual(A);
        nav.rename(B.path, "C:/renamed.md");
        const renamed = { ...B, path: "C:/renamed.md" };
        expect(nav.returnTarget(renamed)).toEqual(A);
        expect(nav.returnTarget(B)).toBeNull();
        await nav.move("back", renamed, () => true, vi.fn());
        expect(nav.returnTarget(A)).toBeNull();
        await nav.move("forward", A, () => true, vi.fn());
        expect(nav.returnTarget(renamed)).toEqual(A);
        nav.record(renamed);
        expect(nav.returnTarget(renamed)).toBeNull();
        expect(nav.returnTarget({ ...renamed, line: 42 })).toEqual(renamed);
    });

    it("removes a trashed folder from both stacks without losing similarly named siblings", async () => {
        const { nav, snapshot } = setup();
        const sibling = { path: "C:/Notes2/keep.md", line: 3 };
        nav.record(sibling);
        nav.record({ path: "C:/Notes/Sub/remove.md", line: 6 });
        nav.record(B);
        await nav.move("back", { path: "c:/notes/other.md", line: 4 }, () => true, vi.fn());
        nav.remove("C:\\Notes");
        expect(snapshot()).toEqual({ back: [sibling], forward: [] });
        const reveal = vi.fn();
        const pending = nav.move("back", B, async () => true, reveal);
        nav.remove(sibling.path);
        await pending;
        expect(reveal).not.toHaveBeenCalled();
        expect(snapshot()).toEqual(emptyNavHistory());
    });

    it("does not push the current location back to Forward when revisiting via a tab", async () => {
        const { nav, snapshot } = setup();
        nav.record(A);
        nav.record(B);
        await nav.move("back", { ...B }, () => true, vi.fn());
        expect(snapshot()).toEqual({ back: [A], forward: [] });
    });

    it("tracks a linked destination through a rename without reviving it on recreation", async () => {
        const { nav } = setup();
        const opening = nav.follow(A, B.path, async () => true);
        expect(nav.isPending()).toBe(true);
        nav.rename(B.path, C.path);
        expect(await opening).toBe(C.path);
        expect(nav.returnTarget(C)).toEqual(A);
        nav.remove(C.path);
        expect(nav.returnTarget(C)).toBeNull();
        expect(nav.isPending()).toBe(false);
    });

    it("guards the activation microtask and releases a rejected request", async () => {
        const { nav } = setup();
        nav.record(A);
        const moving = nav.move("back", B, async () => true, vi.fn());
        expect(nav.isPending()).toBe(true);
        await moving;
        expect(nav.isPending()).toBe(false);
        await expect(nav.move("forward", A, async () => { throw new Error("read"); }, vi.fn())).rejects.toThrow("read");
        expect(nav.isPending()).toBe(false);
    });

    it("ignores a late read when a newer in-page jump has already won", async () => {
        const { nav, targets } = setup();
        const reveal = vi.fn();
        let finish!: (opened: boolean) => void;
        nav.record(A);
        const pending = nav.move("back", B, () => new Promise<boolean>((resolve) => { finish = resolve; }), reveal);
        expect(targets()).toEqual(["a.md:10", undefined]);
        nav.record(B);
        finish(true);
        await pending;
        expect(targets()).toEqual(["b.md:1", undefined]);
        expect(reveal).not.toHaveBeenCalled();
    });
});
