import type {} from "micromark-extension-math";
import type { Root } from "mdast";
import type { Construct, State } from "micromark-util-types";
import { markdownLineEnding, markdownSpace } from "micromark-util-character";
import { codes } from "micromark-util-symbol";
import type { Plugin } from "unified";
import { visit } from "unist-util-visit";
import { displayMathEnd } from "./codeFence";

// #353: recognize TeX before Markdown consumes its escapes or treats a line
// containing "=" as a heading. Emit remark-math's own tokens so code, raw
// HTML, source positions and the sanitized KaTeX pipeline stay unchanged.
function texMath(flow: boolean, canStart?: (line: number) => boolean): Construct {
    const math = flow ? "mathFlow" : "mathText";
    const data = flow ? "mathFlowValue" : "mathTextData";
    const marker = flow ? "mathFlowFence" : "mathTextSequence";
    return {
        // A line starting with "- " or "> " can be part of the equation.
        concrete: flow,
        tokenize(effects, ok, nok) {
            if (canStart && !canStart(this.now().line - 1)) return nok;
            let opener: number;
            let close: number;
            const open: State = (code) => {
                if (code === codes.leftSquareBracket) close = codes.rightSquareBracket;
                else if (!flow && code === codes.leftParenthesis) close = codes.rightParenthesis;
                else return nok(code);
                opener = code;
                effects.consume(code);
                effects.exit(marker);
                return content;
            };
            const content: State = (code) => {
                if (code === null || (!flow && markdownLineEnding(code))) return nok(code);
                // A closing marker inside a Markdown code sample must not
                // complete an unfinished expression in the prose before it.
                if (code === codes.graveAccent) return nok(code);
                if (code === codes.backslash) {
                    const slash = effects.enter(marker);
                    effects.consume(code);
                    return (next) => {
                        if (next === null || (!flow && markdownLineEnding(next))) return nok(next);
                        // Don't let an unmatched opener swallow the next formula.
                        if (next === opener) return nok(next);
                        effects.consume(next);
                        effects.exit(marker);
                        if (next === close) {
                            effects.exit(math);
                            return flow ? tail : ok;
                        }
                        // TeX command or doubled backslash, including \\[4pt].
                        slash.type = data;
                        return content;
                    };
                }
                effects.enter(data);
                effects.consume(code);
                return text;
            };
            const text: State = (code) => {
                if (code === null || code === codes.backslash || code === codes.graveAccent || markdownLineEnding(code)) {
                    effects.exit(data);
                    return content(code);
                }
                effects.consume(code);
                return text;
            };
            const tail: State = (code) => {
                if (markdownSpace(code)) {
                    effects.enter("whitespace");
                    effects.consume(code);
                    effects.exit("whitespace");
                    return tail;
                }
                return code === null || markdownLineEnding(code) ? ok(code) : nok(code);
            };
            return (code) => {
                effects.enter(math);
                effects.enter(marker);
                effects.consume(code);
                return open;
            };
        },
    };
}

const remarkTexMath: Plugin<[], Root> = function () {
    const data = this.data();
    // A concrete block suppresses lists and quotes even during lookahead.
    // Check for a closing bracket before opening it. The parser is synchronous
    // and reused across chunks, so hold only the current chunk while parsing.
    const parser = this.parser!;
    let lines: string[] = [];
    this.parser = (source, file) => {
        lines = source.includes("\\[") ? source.split(/\r\n?|\n/) : [];
        try { return parser(source, file); } finally { lines = []; }
    };
    // For nested blocks, micromark has already removed the container prefix.
    const canStart = (i: number) => i < lines.length &&
        (!lines[i].trimStart().startsWith("\\[") || displayMathEnd(lines, i) >= i);

    (data.micromarkExtensions ??= []).push({
        flow: { [codes.backslash]: texMath(true, canStart) },
        text: { [codes.backslash]: texMath(false) },
    });
    // remark-math treats same-line $$...$$ as inline. Keep the paragraph's
    // line numbers but ask KaTeX for display layout for both display forms.
    return (tree, file) => {
        const source = String(file);
        visit(tree, "inlineMath", (node) => {
            const start = node.position?.start.offset;
            if (start === undefined || !node.data) return;
            if (source.startsWith("$$", start) || source.startsWith("\\[", start)) {
                node.data.hName = "span";
                node.data.hProperties = { className: ["math-display"] };
            }
        });
    };
};

export default remarkTexMath;
