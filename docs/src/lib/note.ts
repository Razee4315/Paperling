import { marked, type Token } from "marked";

export const sample = `# Paper plane club

Today we're testing **paper planes**.

- [x] Fold the wings
- [ ] Take a test flight

> A gentle throw works best.`;

export const draft = "The plane was able to fly across the room.";
export const suggestion = "The plane flew across the room.";

// WEB-23: only build known elements. Raw HTML is text, images never fetch,
// and neither URLs nor any user-supplied attributes reach the DOM.
export function renderNote(doc: Document, source: string) {
  function render(tokens: Token[]) {
    const fragment = doc.createDocumentFragment();
    for (const token of tokens) {
      switch (token.type) {
        case "checkbox": // The parent list item owns its accessible checkbox.
        case "space":
          break;
        case "hr":
        case "br":
          fragment.append(doc.createElement(token.type));
          break;
        case "paragraph":
        case "heading":
        case "strong":
        case "em":
        case "del":
        case "blockquote":
        case "link": {
          const tag =
            token.type === "heading"
              ? "h" + Math.min(token.depth + 1, 6)
              : token.type === "paragraph"
                ? "p"
                : token.type === "link"
                  ? "u"
                  : token.type;
          const el = doc.createElement(tag);
          el.append(token.tokens ? render(token.tokens) : token.text);
          fragment.append(el);
          break;
        }
        case "list": {
          const list = doc.createElement(token.ordered ? "ol" : "ul");
          if (token.ordered && typeof token.start === "number")
            list.setAttribute("start", String(token.start));
          for (const item of token.items) {
            const li = doc.createElement("li");
            if (item.task) {
              li.className = "task";
              const box = doc.createElement("input");
              box.type = "checkbox";
              box.disabled = true;
              box.checked = Boolean(item.checked);
              box.setAttribute("aria-label", item.checked ? "Done" : "To do");
              li.append(box);
            }
            li.append(render(item.tokens));
            list.append(li);
          }
          fragment.append(list);
          break;
        }
        case "text":
          fragment.append(token.tokens ? render(token.tokens) : token.text);
          break;
        case "escape":
        case "image":
          fragment.append(token.text);
          break;
        case "code":
        case "codespan": {
          const code = doc.createElement(
            token.type === "code" ? "pre" : "code",
          );
          code.textContent = token.text;
          fragment.append(code);
          break;
        }
        case "table": {
          const table = doc.createElement("table");
          for (const [index, row] of [token.header, ...token.rows].entries()) {
            const tr = doc.createElement("tr");
            for (const cell of row) {
              const el = doc.createElement(index ? "td" : "th");
              el.append(render(cell.tokens));
              tr.append(el);
            }
            table.append(tr);
          }
          fragment.append(table);
          break;
        }
        default:
          fragment.append(token.raw);
      }
    }
    return fragment;
  }
  try {
    return render(marked.lexer(source));
  } catch {
    // Deeply nested or incomplete syntax should never freeze a stale preview.
    return doc.createTextNode(source);
  }
}
