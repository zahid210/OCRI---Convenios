"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type CSSProperties,
  type ReactNode,
} from "react";
import DOMPurify from "dompurify";
import {
  AlignCenter,
  AlignJustify,
  AlignLeft,
  AlignRight,
  Bold,
  Italic,
  List,
  ListOrdered,
  Redo,
  RemoveFormatting,
  Underline,
  Undo,
} from "lucide-react";

type Props = {
  initialHtml: string;
  css?: string;
  onChange: (html: string) => void;
};

function execDocCommand(doc: Document, command: string, value?: string): boolean {
  const fn = Reflect.get(doc, "execCommand") as
    | ((commandId: string, showUI?: boolean, val?: string) => boolean)
    | undefined;
  return typeof fn === "function" ? fn.call(doc, command, false, value) : false;
}

function queryDocCommandState(doc: Document, command: string): boolean {
  const fn = Reflect.get(doc, "queryCommandState") as
    | ((commandId: string) => boolean)
    | undefined;
  return typeof fn === "function" ? fn.call(doc, command) : false;
}

function queryDocCommandValue(doc: Document, command: string): string {
  const fn = Reflect.get(doc, "queryCommandValue") as
    | ((commandId: string) => string)
    | undefined;
  return typeof fn === "function" ? fn.call(doc, command) : "";
}

/** Geometría de la hoja A4, en px de CSS (96dpi). */
const PX_PER_MM = 96 / 25.4;
const PAGE_MM = 297;
const PAGE_MM_WIDTH = 210;
const PAGE_MARGIN_TOP_MM = 25;
const PAGE_MARGIN_BOTTOM_MM = 25;
/** Alto útil por hoja: 297 - 25 - 25. Es lo que el motor de PDF maqueta. */
const PAGE_CONTENT_MM = PAGE_MM - PAGE_MARGIN_TOP_MM - PAGE_MARGIN_BOTTOM_MM;
const PAGE_PX = PAGE_MM * PX_PER_MM;
const PAGE_WIDTH_PX = PAGE_MM_WIDTH * PX_PER_MM;
const PAGE_CONTENT_PX = PAGE_CONTENT_MM * PX_PER_MM;
const PAD_TOP_PX = PAGE_MARGIN_TOP_MM * PX_PER_MM;
const PAD_BOTTOM_PX = PAGE_MARGIN_BOTTOM_MM * PX_PER_MM;

/**
 * html-pdf-lite dibuja el texto ~7.1% más alto que el navegador porque usa las
 * métricas de sus fuentes base en lugar de las del sistema. Este factor acerca
 * el conteo de hojas y las guías de corte al PDF real.
 */
const PDF_TEXT_TALLER = 1.071;

/** Estructura que se conserva al pegar; el resto se descarta con sus estilos. */
const PASTE_KEEP_TAGS = [
  "p",
  "div",
  "br",
  "strong",
  "b",
  "em",
  "i",
  "u",
  "s",
  "strike",
  "ul",
  "ol",
  "li",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "td",
  "th",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "pre",
  "code",
  "span",
  "font",
  "a",
  "img",
  "hr",
  "sup",
  "sub",
];
const PASTE_KEEP_ATTRS = ["href", "src", "alt", "colspan", "rowspan"];

const BLOCK_TAGS = new Set([
  "P",
  "DIV",
  "LI",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "TABLE",
  "TR",
  "TD",
  "TH",
  "UL",
  "OL",
  "BLOCKQUOTE",
]);

/** Límite de tamaño del HTML aceptado por el backend (`MAX_OFICIO_HTML_LENGTH`). */
const MAX_HTML_BYTES = 500_000;
const SIZE_WARN_RATIO = 0.8;

function nearestList(root: HTMLElement, node: HTMLElement): HTMLElement | null {
  let n: HTMLElement | null = node;
  while (n && n !== root && root.contains(n)) {
    if (n.tagName === "UL" || n.tagName === "OL") return n;
    n = n.parentElement;
  }
  return null;
}

function blockOf(root: HTMLElement, node: Node): HTMLElement | null {
  let n: HTMLElement | null =
    node instanceof HTMLElement ? node : node.parentElement;
  while (n && n !== root && root.contains(n)) {
    if (BLOCK_TAGS.has(n.tagName)) return n;
    n = n.parentElement;
  }
  return null;
}

function commonAncestor(
  root: HTMLElement,
  a: HTMLElement,
  b: HTMLElement,
): Node | null {
  const seen = new Set<Node>();
  let n: Node | null = a;
  while (n && n !== root) {
    seen.add(n);
    n = n.parentNode;
  }
  n = b;
  while (n && n !== root) {
    if (seen.has(n)) return n;
    n = n.parentNode;
  }
  return null;
}

function extractBodyStyles(css?: string): CSSProperties {
  if (!css) return {};
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const match = clean.match(/body\s*\{([\s\S]*?)\}/);
  if (!match) return {};
  const out: CSSProperties = {};
  const reg = /([a-zA-Z-]+)\s*:\s*([^;]+);?/g;
  let m: RegExpExecArray | null;
  while ((m = reg.exec(match[1])) !== null) {
    const key = m[1].trim();
    const value = m[2].trim();
    switch (key) {
      case "font-family":
        out.fontFamily = value;
        break;
      case "font-size":
        out.fontSize = value;
        break;
      case "line-height":
        out.lineHeight = value;
        break;
      case "color":
        out.color = value;
        break;
      case "font-weight":
        out.fontWeight = value;
        break;
      case "font-style":
        out.fontStyle = value;
        break;
      case "text-align":
        out.textAlign = value as CSSProperties["textAlign"];
        break;
    }
  }
  return out;
}

/** Acota el CSS de la plantilla a `.oficio-sheet` para no contaminar el dashboard. */
function scopePreviewCss(css: string, scopeClass: string): string {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  if (/(^|\})\s*@/.test(withoutComments)) return css;

  const out: string[] = [];
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  let lastIndex = 0;
  while ((m = ruleRe.exec(withoutComments)) !== null) {
    out.push(withoutComments.slice(lastIndex, m.index));
    lastIndex = ruleRe.lastIndex;

    const selectors = m[1]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const scoped = selectors
      .map((sel) => {
        if (/^body$/i.test(sel) || /^html$/i.test(sel)) return `.${scopeClass}`;
        if (sel === "*") return `.${scopeClass} *`;
        return `.${scopeClass} ${sel}`;
      })
      .join(", ");
    out.push(`${scoped} {${m[2]}}`);
  }
  out.push(withoutComments.slice(lastIndex));
  return out.join("");
}

function ToolbarButton({
  active,
  onClick,
  label,
  children,
}: {
  active?: boolean;
  onClick: () => void;
  label: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active}
      // Evita perder el foco y la selección del área editable al pulsar el botón.
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      className={`p-1.5 rounded-none transition-colors ${
        active ? "bg-gold text-white" : "text-gray-600 hover:bg-gray-100"
      }`}
    >
      {children}
    </button>
  );
}

/**
 * Editor visual de libre edición sobre la hoja A4 del oficio.
 * Conserva exacto el HTML y CSS de la plantilla (membrete, tablas, logos y
 * firma) para que la vista previa coincida con el PDF generado por html-pdf-lite.
 */
export default function OficioEditor({ initialHtml, css, onChange }: Props) {
  const contentRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const initializedRef = useRef(false);
  const emitTimer = useRef<number | null>(null);

  const [fmt, setFmt] = useState({
    bold: false,
    italic: false,
    underline: false,
    bullet: false,
    ordered: false,
    alignLeft: false,
    alignCenter: false,
    alignRight: false,
    alignJustify: false,
    h2: false,
    h3: false,
  });
  const [pages, setPages] = useState(1);
  const [pageBreaks, setPageBreaks] = useState<number[]>([]);
  const [paperPx, setPaperPx] = useState(PAGE_PX);
  const [tailPx, setTailPx] = useState(0);
  const [scale, setScale] = useState(1);
  const [htmlSize, setHtmlSize] = useState(() => initialHtml.length);

  const bodyStyles = useMemo(() => extractBodyStyles(css), [css]);
  const scopedCss = useMemo(
    () => (css ? scopePreviewCss(css, "oficio-sheet") : ""),
    [css],
  );

  const scaleRef = useRef(scale);
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    scaleRef.current = scale;
    onChangeRef.current = onChange;
  });

  const keepCaretVisible = useCallback(() => {
    const box = contentRef.current;
    const scroller = scrollRef.current;
    const sel = window.getSelection();
    if (!box || !scroller || !sel || sel.rangeCount === 0) return;
    const anchor = sel.anchorNode;
    if (!anchor || !box.contains(anchor)) return;
    const caret = sel.getRangeAt(0).getBoundingClientRect();
    if (caret.height === 0 && caret.width === 0 && caret.top === 0) return;
    const area = scroller.getBoundingClientRect();
    const s = scaleRef.current || 1;
    if (caret.bottom > area.bottom) {
      scroller.scrollTop += (caret.bottom - area.bottom) / s;
    } else if (caret.top < area.top) {
      scroller.scrollTop -= (area.top - caret.top) / s;
    }
  }, []);

  const updateMetrics = useCallback(() => {
    const box = contentRef.current;
    if (!box) return;

    const base = box.offsetTop;
    const breaks: number[] = [];
    let cursor = 0;
    for (const child of Array.from(box.children) as HTMLElement[]) {
      const top = child.offsetTop - base;
      const hasText = Boolean(child.textContent?.trim());
      const bottom = top + child.offsetHeight * (hasText ? PDF_TEXT_TALLER : 1);
      if (bottom <= cursor + 0.5) continue;
      const cs = window.getComputedStyle(child);
      const avoid =
        cs.breakInside === "avoid" ||
        cs.getPropertyValue("page-break-inside") === "avoid";
      let pageEnd =
        (Math.floor(cursor / PAGE_CONTENT_PX) + 1) * PAGE_CONTENT_PX;
      if (avoid && bottom > pageEnd + 0.5) {
        breaks.push(pageEnd);
        cursor = pageEnd;
        pageEnd += PAGE_CONTENT_PX;
      }
      while (bottom > pageEnd + 0.5) {
        breaks.push(pageEnd);
        cursor = pageEnd;
        pageEnd += PAGE_CONTENT_PX;
      }
      cursor = Math.max(cursor, bottom);
    }

    const contentPx = Math.max(box.scrollHeight, box.offsetHeight);
    const totalPages = breaks.length + 1;
    setPageBreaks(breaks);
    setPages(totalPages);
    setPaperPx(PAD_TOP_PX + totalPages * PAGE_CONTENT_PX + PAD_BOTTOM_PX);
    setTailPx(Math.max(0, totalPages * PAGE_CONTENT_PX - contentPx));
    setHtmlSize(box.innerHTML.length);
  }, []);

  const emit = useCallback(() => {
    const box = contentRef.current;
    if (!box) return;
    onChangeRef.current(box.innerHTML);
    updateMetrics();
  }, [updateMetrics]);

  const readHtml = useCallback(() => {
    if (emitTimer.current !== null) {
      window.clearTimeout(emitTimer.current);
      emitTimer.current = null;
    }
    emit();
    keepCaretVisible();
  }, [emit, keepCaretVisible]);

  const scheduleEmit = useCallback(() => {
    keepCaretVisible();
    if (emitTimer.current !== null) window.clearTimeout(emitTimer.current);
    emitTimer.current = window.setTimeout(() => {
      emitTimer.current = null;
      emit();
    }, 180);
  }, [emit, keepCaretVisible]);

  // Al desmontar (por ejemplo, cerrar el modal antes de 180ms), vacía el cambio
  // pendiente para que nunca se pierda la última edición.
  useEffect(() => {
    const box = contentRef.current;
    return () => {
      if (emitTimer.current !== null) {
        window.clearTimeout(emitTimer.current);
        emitTimer.current = null;
        if (box) {
          onChangeRef.current(box.innerHTML);
        }
      }
    };
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const fit = () => {
      const cs = window.getComputedStyle(el);
      const available =
        el.clientWidth -
        parseFloat(cs.paddingLeft) -
        parseFloat(cs.paddingRight);
      const next = Math.min(1, available / PAGE_WIDTH_PX);
      if (Number.isFinite(next) && next > 0) {
        setScale((prev) => (Math.abs(prev - next) < 0.01 ? prev : next));
      }
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const refreshState = useCallback(() => {
    const block = String(
      queryDocCommandValue(document, "formatBlock") || "",
    ).toLowerCase();
    const sel = window.getSelection();
    let bullet = false;
    let ordered = false;
    const root = contentRef.current;
    if (root && sel && sel.anchorNode && root.contains(sel.anchorNode)) {
      let n =
        sel.anchorNode instanceof HTMLElement
          ? sel.anchorNode
          : sel.anchorNode.parentElement;
      while (n && n !== root) {
        if (n.tagName === "UL") {
          bullet = true;
          break;
        }
        if (n.tagName === "OL") {
          ordered = true;
          break;
        }
        n = n.parentElement;
      }
    }
    setFmt({
      bold: queryDocCommandState(document, "bold"),
      italic: queryDocCommandState(document, "italic"),
      underline: queryDocCommandState(document, "underline"),
      bullet,
      ordered,
      alignLeft: queryDocCommandState(document, "justifyLeft"),
      alignCenter: queryDocCommandState(document, "justifyCenter"),
      alignRight: queryDocCommandState(document, "justifyRight"),
      alignJustify: queryDocCommandState(document, "justifyFull"),
      h2: block === "h2",
      h3: block === "h3",
    });
  }, []);

  const exec = useCallback(
    (command: string, value?: string) => {
      contentRef.current?.focus();
      execDocCommand(document, command, value);
      readHtml();
      refreshState();
    },
    [readHtml, refreshState],
  );

  const handlePaste = useCallback(
    (e: ClipboardEvent<HTMLDivElement>) => {
      const html = e.clipboardData.getData("text/html");
      if (!html) return;

      e.preventDefault();
      const safe = DOMPurify.sanitize(html, {
        ALLOWED_TAGS: PASTE_KEEP_TAGS,
        ALLOWED_ATTR: PASTE_KEEP_ATTRS,
      });
      if (!safe.trim()) return;

      contentRef.current?.focus();
      if (!execDocCommand(document, "insertHTML", safe)) {
        const sel = window.getSelection();
        if (sel && sel.rangeCount > 0) {
          const range = sel.getRangeAt(0);
          range.deleteContents();
          const frag = range.createContextualFragment(safe);
          const last = frag.lastChild;
          range.insertNode(frag);
          if (last) {
            range.setStartAfter(last);
            range.collapse(true);
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }
      }
      readHtml();
    },
    [readHtml],
  );

  const toggleList = useCallback(
    (listType: "ul" | "ol") => {
      try {
        const root = contentRef.current;
        if (!root) return;
        const doc = root.ownerDocument;
        root.focus();
        const sel = window.getSelection();
        if (!sel || sel.rangeCount === 0) return;
        const range = sel.getRangeAt(0);
        const tag = listType === "ul" ? "UL" : "OL";

        const anchor = blockOf(root, range.startContainer);
        if (!anchor) return;

        const list = nearestList(root, anchor);
        if (list) {
          if (list.tagName === tag) {
            const frag = doc.createDocumentFragment();
            Array.from(list.querySelectorAll(":scope > li")).forEach((item) => {
              const p = doc.createElement("p");
              p.innerHTML = item.innerHTML;
              frag.appendChild(p);
            });
            list.replaceWith(frag);
          } else {
            const newList = doc.createElement(tag);
            newList.innerHTML = list.innerHTML;
            list.replaceWith(newList);
          }
          readHtml();
          refreshState();
          return;
        }

        const startBlock = blockOf(root, range.startContainer);
        const endBlock = blockOf(root, range.endContainer);
        const blocks: HTMLElement[] = [];
        if (startBlock && endBlock) {
          const scope = commonAncestor(root, startBlock, endBlock);
          const sameSection = Boolean(scope) && scope !== root;
          let cursor: HTMLElement | null = startBlock;
          while (cursor) {
            blocks.push(cursor);
            if (cursor === endBlock) break;
            const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
            walker.currentNode = cursor;
            let next = walker.nextNode() as HTMLElement | null;
            while (
              next &&
              (cursor.contains(next) || !BLOCK_TAGS.has(next.tagName))
            ) {
              next = walker.nextNode() as HTMLElement | null;
            }
            if (
              !sameSection ||
              !next ||
              next === root ||
              !root.contains(next) ||
              !scope ||
              !scope.contains(next)
            ) {
              blocks.pop();
              break;
            }
            cursor = next;
          }
        }
        const targets = blocks.length > 0 ? blocks : [anchor];

        const listHtml =
          `<${listType}>` +
          targets.map((b) => `<li>${b.innerHTML}</li>`).join("") +
          `</${listType}>`;
        const insertRange = doc.createRange();
        insertRange.setStart(targets[0], 0);
        const lastBlock = targets[targets.length - 1];
        insertRange.setEnd(lastBlock, lastBlock.childNodes.length);
        sel.removeAllRanges();
        sel.addRange(insertRange);
        const inserted = execDocCommand(doc, "insertHTML", listHtml);
        const applied = inserted && !root.contains(targets[0]);

        if (!applied) {
          const newList = doc.createElement(tag);
          targets.forEach((b) => {
            const li = doc.createElement("li");
            li.innerHTML = b.innerHTML;
            newList.appendChild(li);
          });
          targets[0].replaceWith(newList);
          targets.slice(1).forEach((b) => b.remove());

          const firstLi = newList.querySelector(":scope > li");
          if (firstLi) {
            const r = doc.createRange();
            r.selectNodeContents(firstLi);
            r.collapse(false);
            sel.removeAllRanges();
            sel.addRange(r);
          }
        }

        readHtml();
        refreshState();
      } catch {
        readHtml();
        refreshState();
      }
    },
    [readHtml, refreshState],
  );

  useEffect(() => {
    const el = contentRef.current;
    if (!el || initializedRef.current) return;
    initializedRef.current = true;
    // Sanitiza el HTML de la plantilla antes de inyectarlo en el editor.
    // Se prohíbe `contenteditable` para asegurar que toda la hoja sea de
    // libre edición incluso si llegara algún bloque legacy bloqueado.
    el.innerHTML = DOMPurify.sanitize(initialHtml, {
      FORBID_TAGS: ["script", "iframe", "object", "embed"],
      FORBID_ATTR: ["contenteditable"],
    });
    updateMetrics();
  }, [initialHtml, updateMetrics]);

  useEffect(() => {
    execDocCommand(document, "defaultParagraphSeparator", "p");
  }, []);

  useEffect(() => {
    document.addEventListener("selectionchange", refreshState);
    return () => document.removeEventListener("selectionchange", refreshState);
  }, [refreshState]);

  const blockStyle = fmt.h2 ? "h2" : fmt.h3 ? "h3" : "p";
  const overSize = htmlSize >= MAX_HTML_BYTES;
  const warnSize = htmlSize >= MAX_HTML_BYTES * SIZE_WARN_RATIO;
  const sizeLabel = `${Math.round(htmlSize / 1024)} KB / ${Math.round(
    MAX_HTML_BYTES / 1024,
  )} KB`;

  return (
    <div className="border border-gray-300 bg-white flex flex-col h-full">
      <div className="flex items-center gap-1 border-b border-gray-200 px-2 py-1.5 flex-wrap bg-white shrink-0">
        <ToolbarButton label="Deshacer" onClick={() => exec("undo")}>
          <Undo className="h-4 w-4" />
        </ToolbarButton>
        <ToolbarButton label="Rehacer" onClick={() => exec("redo")}>
          <Redo className="h-4 w-4" />
        </ToolbarButton>
        <span className="w-px h-5 bg-gray-200 mx-1" />
        <ToolbarButton
          label="Negrita"
          active={fmt.bold}
          onClick={() => exec("bold")}
        >
          <Bold className="h-4 w-4" />
        </ToolbarButton>
        <ToolbarButton
          label="Cursiva"
          active={fmt.italic}
          onClick={() => exec("italic")}
        >
          <Italic className="h-4 w-4" />
        </ToolbarButton>
        <ToolbarButton
          label="Subrayado"
          active={fmt.underline}
          onClick={() => exec("underline")}
        >
          <Underline className="h-4 w-4" />
        </ToolbarButton>
        <span className="w-px h-5 bg-gray-200 mx-1" />
        <ToolbarButton
          label="Alinear a la izquierda"
          active={fmt.alignLeft}
          onClick={() => exec("justifyLeft")}
        >
          <AlignLeft className="h-4 w-4" />
        </ToolbarButton>
        <ToolbarButton
          label="Centrar"
          active={fmt.alignCenter}
          onClick={() => exec("justifyCenter")}
        >
          <AlignCenter className="h-4 w-4" />
        </ToolbarButton>
        <ToolbarButton
          label="Alinear a la derecha"
          active={fmt.alignRight}
          onClick={() => exec("justifyRight")}
        >
          <AlignRight className="h-4 w-4" />
        </ToolbarButton>
        <ToolbarButton
          label="Justificar"
          active={fmt.alignJustify}
          onClick={() => exec("justifyFull")}
        >
          <AlignJustify className="h-4 w-4" />
        </ToolbarButton>
        <span className="w-px h-5 bg-gray-200 mx-1" />
        <ToolbarButton
          label="Lista con viñetas"
          active={fmt.bullet}
          onClick={() => toggleList("ul")}
        >
          <List className="h-4 w-4" />
        </ToolbarButton>
        <ToolbarButton
          label="Lista numerada"
          active={fmt.ordered}
          onClick={() => toggleList("ol")}
        >
          <ListOrdered className="h-4 w-4" />
        </ToolbarButton>
        <ToolbarButton
          label="Quitar formato"
          onClick={() => exec("removeFormat")}
        >
          <RemoveFormatting className="h-4 w-4" />
        </ToolbarButton>
        <span className="flex-1" />
        <span
          className={`px-2 py-1 text-xs border rounded-none ${
            pages > 1
              ? "text-amber-700 bg-amber-50 border-amber-300"
              : "text-gray-500 bg-gray-50 border-gray-200"
          }`}
          title={
            pages > 1
              ? "Hojas A4 que ocupará el PDF. El texto fluye de forma continua y la banda gris marca el final de cada hoja"
              : "Hojas A4 que ocupará el PDF. El texto se escribe dentro de los márgenes, igual que en Word"
          }
        >
          {pages === 1 ? "1 hoja" : `${pages} hojas`}
        </span>
        <span
          className={`px-2 py-1 text-xs border rounded-none ${
            overSize
              ? "text-white bg-red-600 border-red-600"
              : warnSize
                ? "text-amber-700 bg-amber-50 border-amber-300"
                : "text-gray-500 bg-gray-50 border-gray-200"
          }`}
          title={`Tamaño del HTML del documento. El servidor rechaza la generación por encima de ${Math.round(
            MAX_HTML_BYTES / 1024,
          )} KB (las imágenes de la plantilla ya ocupan la mayor parte)`}
        >
          {sizeLabel}
        </span>
        <select
          value={blockStyle}
          onChange={(e) => exec("formatBlock", e.target.value)}
          title="Estilo de párrafo"
          className="border border-gray-300 text-xs text-gray-700 focus:outline-none focus:border-gold px-1.5 py-1 bg-white"
        >
          <option value="p">Párrafo</option>
          <option value="h2">Título</option>
          <option value="h3">Subtítulo</option>
        </select>
      </div>

      <div className="flex-1 min-h-0">
        <div ref={scrollRef} className="h-full overflow-auto bg-gray-100 p-2 sm:p-4">
          <div
            className="mx-auto"
            style={{ width: PAGE_WIDTH_PX * scale, height: paperPx * scale }}
          >
            <div
              className="oficio-sheet relative max-w-none bg-white shadow-md"
              style={{
                boxSizing: "border-box",
                width: `${PAGE_MM_WIDTH}mm`,
                minHeight: `${paperPx}px`,
                overflow: "hidden",
                transform: `scale(${scale})`,
                transformOrigin: "top left",
                paddingTop: `${PAGE_MARGIN_TOP_MM}mm`,
                paddingRight: "25mm",
                paddingBottom: `${PAD_BOTTOM_PX + tailPx}px`,
                paddingLeft: "30mm",
              }}
            >
              {scopedCss && <style>{scopedCss}</style>}
              <div
                ref={contentRef}
                contentEditable
                suppressContentEditableWarning
                onInput={scheduleEmit}
                onBlur={readHtml}
                onPaste={handlePaste}
                className="document outline-none"
                style={{
                  minHeight: `${PAGE_CONTENT_MM}mm`,
                  overflowX: "hidden",
                  overflowWrap: "anywhere",
                  ...bodyStyles,
                }}
              />
              <div className="absolute inset-0 pointer-events-none" aria-hidden>
                {pageBreaks.map((top, i) => (
                  <div
                    key={top}
                    className="absolute left-0 right-0"
                    style={{ top: `${PAD_TOP_PX + top}px` }}
                  >
                    <div className="h-[6px] bg-gray-100 border-y border-gray-300" />
                    <span className="absolute right-1 top-[7px] text-[10px] text-gray-500 bg-white px-1">
                      Hoja {i + 2}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
