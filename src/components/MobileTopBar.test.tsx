import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MobileMenu, MobileTopBar, WorkspaceContent } from "./MobileTopBar";
import { TabContextMenu } from "./TabContextMenu";
import { MobileBottomNav } from "./MobileBottomNav";

vi.mock("../utils/platform", () => ({ IS_MOBILE: true, IS_TOUCH: true }));

afterEach(cleanup);

it("keeps the phone history destination separate from the action and releases Menu before going back", () => {
    const seen: boolean[] = [];
    function Shell() {
        const [open, setOpen] = useState(true);
        return <MobileMenu open={open} onClose={() => setOpen(false)} items={[{
            id: "back", icon: "arrow_back", label: "Go back", target: "Draft.md:8",
            onSelect: () => seen.push(!!screen.queryByRole("menu")),
        }]} />;
    }
    render(<Shell />);
    const item = screen.getByRole("menuitem", { name: "Go back" });
    expect(item).toHaveAccessibleDescription("Draft.md:8");
    expect(item).toHaveTextContent("Draft.md:8");
    fireEvent.click(item);
    expect(seen).toEqual([false]);
});

it("the menu trigger toggles exactly once, including when mousedown precedes click", () => {
    function Shell() {
        const [open, setOpen] = useState(false);
        return <>
            <MobileTopBar fileName="test.md" isDirty menuOpen={open} onOpenMenu={() => setOpen(!open)} onOpenPalette={vi.fn()} />
            {open && <MobileMenu open onClose={() => setOpen(false)}
                items={[{ id: "new", label: "New note", icon: "add", onSelect: vi.fn() }]} />}
        </>;
    }
    render(<Shell />);
    const trigger = screen.getByRole("button", { name: "Menu" });
    trigger.focus();
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("menuitem")).toHaveFocus();
    fireEvent.mouseDown(trigger);
    fireEvent.click(trigger);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveFocus();
});

it("opens active-tab actions and dismisses only on a completed tap on the phone backdrop", () => {
    const opened = vi.fn();
    const action = vi.fn();
    function Shell() {
        const [open, setOpen] = useState(false);
        return <>
            <MobileTopBar fileName="note.md" isDirty onOpenMenu={vi.fn()} onOpenPalette={vi.fn()}
                onOpenTabActions={(x, y) => { opened(x, y); setOpen(true); }}
                onCloseTabActions={() => setOpen(false)} tabActionsOpen={open} />
            {open && <TabContextMenu x={58} y={79} onClose={() => setOpen(false)}
                actions={[{ label: "Close", icon: "close", onClick: action }]} />}
        </>;
    }
    render(<Shell />);
    const title = screen.getByRole("button", { name: "More actions for note.md" });
    expect(title).toHaveAttribute("aria-haspopup", "menu");
    title.getBoundingClientRect = () => ({ left: 58, bottom: 79 } as DOMRect);
    title.focus();
    fireEvent.click(title);
    expect(opened).toHaveBeenCalledExactlyOnceWith(58, 79);
    expect(title).toHaveAttribute("aria-expanded", "true");
    const outside = document.querySelector("[data-context-backdrop]")!;
    const pointer = { pointerType: "touch", pointerId: 1 };
    fireEvent.pointerDown(outside, pointer);
    fireEvent.pointerCancel(outside, pointer);
    fireEvent.click(outside, { detail: 1 });
    expect(screen.getByRole("menuitem")).toHaveFocus();
    fireEvent.pointerDown(outside, pointer);
    fireEvent.pointerUp(outside, pointer);
    fireEvent.mouseDown(outside);
    expect(title).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(outside, { detail: 1 });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(title).toHaveAttribute("aria-expanded", "false");
    expect(title).toHaveFocus();
    expect(opened).toHaveBeenCalledOnce();
    expect(action).not.toHaveBeenCalled();
    fireEvent.pointerDown(title, pointer);
    fireEvent.pointerUp(title, pointer);
    fireEvent.click(title, { detail: 1 });
    expect(opened).toHaveBeenCalledTimes(2);
});

it("a cancelled dismissing press cannot swallow another pointer or assistive action", () => {
    const onOpenTabActions = vi.fn();
    const bar = (open: boolean) => <MobileTopBar fileName="note.md" isDirty onOpenMenu={vi.fn()}
        onOpenPalette={vi.fn()} onOpenTabActions={onOpenTabActions} tabActionsOpen={open} />;
    const { rerender } = render(bar(true));
    const title = screen.getByRole("button", { name: "More actions for note.md" });
    fireEvent.mouseDown(title);
    rerender(bar(false));
    fireEvent.pointerCancel(title);
    fireEvent.click(title, { detail: 1 });
    expect(onOpenTabActions).toHaveBeenCalledOnce();
    rerender(bar(true));
    fireEvent.mouseDown(title);
    rerender(bar(false));
    fireEvent.click(title, { detail: 0 });
    expect(onOpenTabActions).toHaveBeenCalledTimes(2);
});

it("toggles tab actions from a click-only assistive input", () => {
    function Shell() {
        const [open, setOpen] = useState(false);
        return <>
            <MobileTopBar fileName="note.md" isDirty onOpenMenu={vi.fn()} onOpenPalette={vi.fn()}
                onOpenTabActions={() => setOpen(true)} onCloseTabActions={() => setOpen(false)} tabActionsOpen={open} />
            {open && <TabContextMenu x={0} y={0} onClose={() => setOpen(false)}
                actions={[{ label: "Move", icon: "arrow_back", onClick: vi.fn() }]} />}
        </>;
    }
    render(<Shell />);
    const trigger = screen.getByRole("button", { name: "More actions for note.md" });
    trigger.focus();
    fireEvent.click(trigger, { detail: 0 });
    expect(screen.getByRole("menuitem")).toHaveFocus();
    fireEvent.click(trigger, { detail: 0 });
    expect(screen.queryByRole("menuitem")).toBeNull();
    expect(trigger).toHaveFocus();
});

it("isolates the covered shell while allowing its trigger and preserving other inert regions", () => {
    const shell = (open: boolean, mounted = false) => <div className="app-shell">
        <MobileTopBar fileName="note.md" isDirty menuOpen={open} onOpenMenu={vi.fn()} onOpenPalette={vi.fn()} onSave={vi.fn()} onOpenTabActions={vi.fn()} />
        <WorkspaceContent covered={open}>
            <main>Covered editor</main>
            <aside inert>Closed panel</aside>
            {mounted && <input aria-label="Delayed input" />}
            <nav data-panel="left" inert={mounted} aria-hidden={mounted}>Panel closing under menu</nav>
        </WorkspaceContent>
        <MobileMenu open={open} onClose={vi.fn()} items={[{ id: "new", label: "New", icon: "add", onSelect: vi.fn() }]} />
    </div>;
    const { rerender } = render(shell(false));
    const trigger = screen.getByRole("button", { name: "Menu" });
    trigger.focus();
    rerender(shell(true));
    expect(screen.getByText("Covered editor").closest("[inert]")).not.toBeNull();
    expect(screen.getByRole("menu").closest(".app-shell")).toBeNull();
    expect(screen.getByRole("menu").className).toContain("--safe-area-left");
    expect(screen.getByRole("menu").className).toContain("--safe-area-right");
    expect(trigger.closest("[inert]")).toBeNull();
    const controls = Array.from(trigger.parentElement!.querySelectorAll("button")).filter((button) => button !== trigger);
    expect(controls).toHaveLength(3);
    for (const button of controls) expect(button).toHaveAttribute("inert");
    const panel = screen.getByText("Panel closing under menu");
    rerender(shell(true, true));
    expect(screen.getByLabelText("Delayed input").closest("[inert]")).not.toBeNull();
    rerender(shell(false, true));
    expect(panel).toHaveAttribute("inert");
    for (const button of controls) expect(button).not.toHaveAttribute("inert");
    expect(screen.getByText("Covered editor").closest("[inert]")).toBeNull();
    expect(screen.getByText("Closed panel")).toHaveAttribute("inert");
    expect(trigger).toHaveFocus();
});

it("releases the old focus trap and inert editor before running a menu command", () => {
    function Shell() {
        const [open, setOpen] = useState(false);
        return <div className="app-shell">
            <MobileTopBar fileName="note.md" isDirty menuOpen={open} onOpenMenu={() => setOpen(true)} onOpenPalette={vi.fn()} />
            <WorkspaceContent covered={open}><main><input aria-label="Edit here" /></main></WorkspaceContent>
            <MobileMenu open={open} onClose={() => setOpen(false)} items={[{
                id: "edit", label: "Edit", icon: "edit", onSelect: () => {
                    const field = screen.getByLabelText("Edit here");
                    if (!field.closest("[inert]")) field.focus();
                },
            }]} />
        </div>;
    }
    render(<Shell />);
    const trigger = screen.getByRole("button", { name: "Menu" });
    trigger.focus();
    fireEvent.click(trigger);
    const edit = screen.getByRole("menuitem");
    fireEvent.keyDown(edit, { key: "Escape", keyCode: 229 });
    expect(edit).toHaveFocus();
    fireEvent.click(edit);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByLabelText("Edit here")).toHaveFocus();
});

it("offers one search action, switches to Find in a note and isolates it under Menu", () => {
    const props = { isDirty: false, onOpenMenu: vi.fn(), onOpenPalette: vi.fn(), onFind: vi.fn() };
    const { rerender } = render(<MobileTopBar {...props} fileName={null} />);
    fireEvent.click(screen.getByRole("button", { name: "Search commands and notes" }));
    expect(props.onOpenPalette).toHaveBeenCalledOnce();
    rerender(<MobileTopBar {...props} fileName="Draft.md" />);
    const find = screen.getByRole("button", { name: "Find" });
    expect(screen.queryByRole("button", { name: "Search commands and notes" })).toBeNull();
    fireEvent.click(find);
    expect(props.onFind).toHaveBeenCalledOnce();
    expect(props.onOpenPalette).toHaveBeenCalledOnce();
    rerender(<MobileTopBar {...props} fileName="Draft.md" menuOpen />);
    expect(find).toHaveAttribute("inert");
});

it("offers a first save, announces later changes and keeps the button focused on success", () => {
    const props = { fileName: "Untitled", isDirty: false, hasPath: false, onOpenMenu: vi.fn(), onOpenPalette: vi.fn(), onSave: vi.fn() };
    const { rerender } = render(<MobileTopBar {...props} />);
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("Not saved yet");
    const save = screen.getByRole("button", { name: "Choose where to save this note" });
    expect(save).toHaveAttribute("data-tour", "save");
    save.focus();
    fireEvent.click(save);
    expect(props.onSave).toHaveBeenCalledOnce();

    rerender(<MobileTopBar {...props} fileName="saved.md" hasPath />);
    expect(save).toHaveAccessibleName("File saved");
    expect(save).toHaveFocus();
    expect(save).toHaveAttribute("aria-disabled", "true");
    expect(status).toHaveTextContent("Saved");
    fireEvent.click(save);
    expect(props.onSave).toHaveBeenCalledOnce();

    rerender(<MobileTopBar {...props} fileName="saved.md" hasPath isDirty />);
    expect(save).toHaveAccessibleName("File has unsaved changes. Save now");
    expect(status).toHaveTextContent("Unsaved changes");
    fireEvent.click(save);
    expect(props.onSave).toHaveBeenCalledTimes(2);

    rerender(<MobileTopBar {...props} fileName={null} />);
    expect(save).not.toBeInTheDocument();
    expect(status).toBeEmptyDOMElement();
});

it("Read and Edit announce the next action, while Files and Outline report pressed state", () => {
    const props = { hasFile: true, onSetMode: vi.fn(), onOpenFiles: vi.fn(), onToggleOutline: vi.fn(), outlineOpen: true };
    const { rerender } = render(<MobileBottomNav {...props} mode="preview" />);
    const edit = screen.getByRole("button", { name: "Edit" });
    expect(edit).not.toHaveAttribute("aria-pressed");
    expect(screen.getByRole("button", { name: "Outline" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(edit);
    expect(props.onSetMode).toHaveBeenCalledWith("code");
    const files = screen.getByRole("button", { name: "Files" });
    expect(files).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(files);
    expect(props.onOpenFiles).toHaveBeenCalledOnce();
    rerender(<MobileBottomNav {...props} mode="code" filesOpen outlineOpen={false} />);
    expect(files).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Outline" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("button", { name: "Read" })).not.toHaveAttribute("aria-pressed");
    fireEvent.click(screen.getByRole("button", { name: "Read" }));
    expect(props.onSetMode).toHaveBeenLastCalledWith("preview");
});
