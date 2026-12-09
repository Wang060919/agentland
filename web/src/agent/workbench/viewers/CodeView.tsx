// A file of the workspace as code: the editor VS Code is built on (Monaco, open source), bundled with the site so it
// loads from here and not from a CDN. Two faces: the editor (the owner may change the file and save it) and the
// comparison of what the agent changed with what the file was before.
import { useEffect, useRef } from "react";
import Editor, { loader, type OnMount } from "@monaco-editor/react";
import * as monaco from "monaco-editor";
import EditorWorker from "monaco-editor/editor/editor.worker.js?worker";
import JsonWorker from "monaco-editor/language/json/json.worker.js?worker";
import CssWorker from "monaco-editor/language/css/css.worker.js?worker";
import HtmlWorker from "monaco-editor/language/html/html.worker.js?worker";
import TsWorker from "monaco-editor/language/typescript/ts.worker.js?worker";
import { tr } from "../../../shell/lib/i18n";
import { fileName } from "../api";

(self as any).MonacoEnvironment = {
  getWorker(_: unknown, label: string) {
    if (label === "json") return new JsonWorker();
    if (label === "css" || label === "scss" || label === "less") return new CssWorker();
    if (label === "html" || label === "handlebars" || label === "razor") return new HtmlWorker();
    if (label === "typescript" || label === "javascript") return new TsWorker();
    return new EditorWorker();
  },
};
loader.config({ monaco });
// The workspace is somebody's project without its dependencies installed here: checking types would underline
// every import. Syntax is still checked.
for (const d of [monaco.typescript.typescriptDefaults, monaco.typescript.javascriptDefaults]) d.setDiagnosticsOptions({ noSemanticValidation: true, noSuggestionDiagnostics: true });
monaco.editor.defineTheme("agentland", {
  base: "vs", inherit: true, rules: [],
  colors: {
    "editor.background": "#fdfaf4", "editorGutter.background": "#fdfaf4", "editor.lineHighlightBackground": "#f3ede1", "editorLineNumber.foreground": "#b8b0a0", "editorLineNumber.activeForeground": "#4a453b",
    "editor.selectionBackground": "#e8634a33", "editorCursor.foreground": "#e8634a", "editorIndentGuide.background1": "#ece6da", "diffEditor.insertedTextBackground": "#4f8a5b2e", "diffEditor.removedTextBackground": "#c2412d26",
    "diffEditor.insertedLineBackground": "#4f8a5b1a", "diffEditor.removedLineBackground": "#c2412d14", "scrollbarSlider.background": "#1c191122", "scrollbarSlider.hoverBackground": "#1c191140",
  },
});

export function languageOf(path: string) {
  const name = fileName(path).toLowerCase(), ext = name.includes(".") ? `.${name.split(".").pop()}` : "";
  const hit = monaco.languages.getLanguages().find(l => l.filenames?.some(f => f.toLowerCase() === name) || (!!ext && l.extensions?.includes(ext)));
  return hit?.id ?? ({ ".mjs": "javascript", ".cjs": "javascript", ".jsonl": "json", ".toml": "ini", ".env": "ini", ".svg": "xml", ".mmd": "markdown" } as Record<string, string>)[ext] ?? "plaintext";
}
const OPTIONS: monaco.editor.IStandaloneEditorConstructionOptions = {
  fontSize: 12.5, lineHeight: 19, fontFamily: '"JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace', minimap: { enabled: false }, scrollBeyondLastLine: false, automaticLayout: true,
  renderLineHighlight: "line", smoothScrolling: true, padding: { top: 8, bottom: 8 }, tabSize: 2, wordWrap: "off", stickyScroll: { enabled: false }, overviewRulerBorder: false, guides: { indentation: true },
  scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10 }, unicodeHighlight: { ambiguousCharacters: false },
};
const Loading = () => <div className="grid h-full place-items-center text-[12.5px] text-mute">{tr("编辑器加载中…", "Loading the editor…")}</div>;

/**
 * What the agent changed, next to what the file was. Built on Monaco itself and not on the wrapper's own diff
 * component, which throws away the two documents before the editor that shows them and has Monaco complain.
 */
function Diff({ language, original, value }: { language: string; original: string; value: string }) {
  const host = useRef<HTMLDivElement>(null);
  const docs = useRef<{ before: monaco.editor.ITextModel; after: monaco.editor.ITextModel } | null>(null);
  const latest = useRef({ original, value }); latest.current = { original, value };
  useEffect(() => {
    if (!host.current) return;
    monaco.editor.setTheme("agentland");
    const before = monaco.editor.createModel(latest.current.original, language), after = monaco.editor.createModel(latest.current.value, language);
    const ed = monaco.editor.createDiffEditor(host.current, { ...OPTIONS, readOnly: true, originalEditable: false, renderSideBySide: true, useInlineViewWhenSpaceIsLimited: true, renderOverviewRuler: false, hideUnchangedRegions: { enabled: true } });
    ed.setModel({ original: before, modified: after });
    docs.current = { before, after };
    // the editor goes first, its two documents after it
    return () => { docs.current = null; ed.dispose(); before.dispose(); after.dispose(); };
  }, [language]);
  useEffect(() => { const d = docs.current; if (d && d.before.getValue() !== original) d.before.setValue(original); }, [original]);
  useEffect(() => { const d = docs.current; if (d && d.after.getValue() !== value) d.after.setValue(value); }, [value]);
  return <div ref={host} className="h-full w-full" />;
}

type Props = {
  /** the conversation and the file: together they name the editor's document */
  session: string; path: string; value: string;
  readOnly?: boolean; line?: number | null;
  onChange?: (value: string) => void; onSave?: () => void;
  /** compare with this instead of editing */
  original?: string | null;
};
export default function CodeView({ session, path, value, readOnly = false, line = null, onChange, onSave, original = null }: Props) {
  const save = useRef(onSave); save.current = onSave;
  const editor = useRef<Parameters<OnMount>[0] | null>(null);
  useEffect(() => { if (line && editor.current) { editor.current.revealLineInCenter(line); editor.current.setPosition({ lineNumber: line, column: 1 }); } }, [line, path]);
  const language = languageOf(path), doc = `inmemory://${session}/${path}`;
  if (original !== null) return <Diff key={doc} language={language} original={original} value={value} />;
  return (
    <Editor theme="agentland" path={doc} language={language} value={value} loading={<Loading />} options={{ ...OPTIONS, readOnly, domReadOnly: readOnly }}
      onChange={v => onChange?.(v ?? "")}
      onMount={(ed, m) => {
        editor.current = ed;
        ed.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyS, () => save.current?.());
        if (line) { ed.revealLineInCenter(line); ed.setPosition({ lineNumber: line, column: 1 }); }
      }} />
  );
}
