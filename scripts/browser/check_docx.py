"""Validate the Word document produced by the browser's Welcome.md scenario."""

from io import BytesIO
import json
import re
import sys
import xml.etree.ElementTree as XML
from zipfile import ZipFile


def check(condition, message):
    if not condition:
        raise ValueError(message)


W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"


def text(node):
    return "".join(t.text or "" for t in node.iter(W + "t"))


def inspect(raw, addition):
    with ZipFile(BytesIO(raw)) as docx:
        parts = set(docx.namelist())
        check(sum(entry.file_size for entry in docx.infolist()) <= 16 * 1024 * 1024,
              "Unexpected size for the fixture document")
        check(docx.testzip() is None, "Damaged ZIP entry")
        check({"[Content_Types].xml", "_rels/.rels", "word/document.xml",
               "word/_rels/document.xml.rels", "word/styles.xml", "word/numbering.xml"} <= parts,
              "Incomplete .docx package")
        metadata = XML.fromstring(docx.read("docProps/core.xml"))
        dc = "{http://purl.org/dc/elements/1.1/}"
        check(metadata.findtext(dc + "title") == "Welcome", "Incorrect Word document title")
        check(metadata.findtext(dc + "creator") == "Paperling", "Incorrect Word document creator")
        document = XML.fromstring(docx.read("word/document.xml"))
        links = XML.fromstring(docx.read("word/_rels/document.xml.rels"))
        numbers = XML.fromstring(docx.read("word/numbering.xml"))
        paragraphs = list(document.iter(W + "p"))
        content = " ".join(" ".join(text(p).split()) for p in paragraphs)
        for expected in ("Welcome to the notes folder", "fake disk", "first item", "nested",
                         "const answer: number = 42;", "console.log(answer);", "☐", "☑", addition):
            check(expected in content, f"Missing text in Word output: {expected}")
        check(content.count("E = mc^2") == 1, "Formula was lost or duplicated")
        for task in (r"☐\s*a task\b", r"☑\s*done task\b"):
            check(re.search(task, content), "Checkbox is missing or associated with the wrong task")
        rows = [[text(cell).strip() for cell in row.findall(W + "tc")]
                for row in document.iter(W + "tr")]
        check(rows == [["Name", "Value"], ["a", "1"], ["b", "2"]], "Table lost a row or a column")
        references = {ref.get(W + "val") for ref in document.iter(W + "numId")} - {"0"}
        defined = {entry.get(W + "numId") for entry in numbers.iter(W + "num")}
        check(references and references <= defined, "Missing list numbering")
        external = [link for link in links if link.get("TargetMode") == "External"]
        check(all(link.get("Type", "").endswith("/hyperlink") and
                  link.get("Target") in ("https://example.com", "https://example.com/") for link in external),
              "Word document contains an unexpected external dependency")
        rel_id = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
        web = {link.attrib["Id"] for link in external}
        check(any(text(link).strip() == "link" and link.get(rel_id) in web
                  for link in document.iter(W + "hyperlink")), "Missing clickable web link")
        return {"paragraphs": len(paragraphs), "rows": len(rows), "lists": len(references),
                "links": len(external), "bytes": len(raw)}


if __name__ == "__main__":
    print(json.dumps(inspect(sys.stdin.buffer.read(), sys.argv[1])))
