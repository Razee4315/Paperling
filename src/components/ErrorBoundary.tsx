import { Component, ReactNode } from "react";
import { revealMainWindow } from "../utils/appWindow";
// A class component cannot use hooks, so this reads the dictionary directly:
// t() resolves the current locale at call time.
import { t } from "../i18n";

interface Props {
    children: ReactNode;
}

interface State {
    hasError: boolean;
}

export class ErrorBoundary extends Component<Props, State> {
    constructor(props: Props) {
        super(props);
        this.state = { hasError: false };
    }

    static getDerivedStateFromError(): State {
        return { hasError: true };
    }

    componentDidCatch() {
        // Error messages and component props can include private note text
        // or credentials. Never echo raw exceptions to the UI or console.
        // A crash during App's mount means its reveal effect never ran and the
        // window (created hidden) would stay invisible. Show it here so the user
        // actually sees this fallback UI instead of a running-but-hidden app.
        revealMainWindow();
    }

    // A real reload, not just clearing the error: the app restores its tabs and
    // unsaved text once per page load, so a remount stayed on the spinner for
    // good, and typing there replaced the crash backups. BOOT-09.
    handleReload = () => {
        window.location.reload();
    };

    render() {
        if (this.state.hasError) {
            return (
                <div className="h-screen overflow-y-auto bg-[var(--bg-primary)] text-[var(--text-primary)] p-6">
                    <div className="flex min-h-full flex-col items-center justify-center gap-6 max-w-md mx-auto text-center">
                        <span className="material-symbols-outlined text-[48px] text-[var(--danger)]" aria-hidden="true">
                            error
                        </span>
                        <h1 role="alert" className="text-xl font-bold">{t("dialog.errorTitle")}</h1>
                        <p className="text-sm text-[var(--text-secondary)] leading-relaxed">
                            {t("dialog.errorBody")}
                        </p>
                        <button
                            onClick={this.handleReload}
                            className="flex items-center gap-2 bg-[var(--accent)] text-[var(--accent-text)] font-medium text-sm px-6 py-2.5 rounded-lg hover:opacity-90 transition-opacity"
                        >
                            <span className="material-symbols-outlined text-[20px]" aria-hidden="true">refresh</span>
                            {t("dialog.tryAgain")}
                        </button>
                    </div>
                </div>
            );
        }

        return this.props.children;
    }
}
